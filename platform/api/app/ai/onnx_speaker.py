"""Voice prints and "who spoke when" without torch, for a small server (`ASK_AI_PROVIDER=google`).

A speaker model (WeSpeaker CAM++, trained on VoxCeleb, 29 MB as an ONNX file) is run with onnxruntime. Its
input features (80 filter-bank values every 10 ms) come from kaldi-native-fbank. Nothing else is needed: no
torch, no SciPy, no token, no network at run time. The model file is put on the server by the operator
(`ASK_SPEAKER_ONNX_MODEL`, or `platform/data/models/speaker/` by default); without it, or without the two
libraries, this module reports itself unavailable and the server behaves as before.

Two things are built on it:

* `OnnxEmbedder`: one voice print (512 numbers) for a stretch of speech. Used to enroll a person from a few
  spoken samples, and to name a separated speaker by comparing their print with the enrolled ones.
* `OnnxClusteringDiarizer`: who spoke when, by sound alone. Find the speech (loudness), take a print of each
  1.5 second window, group windows that sound alike. EXPERIMENTAL like the other token-free separator: it
  does not handle two people talking at once, and its grouping distance was tried on synthetic voices only.
"""

from __future__ import annotations

import importlib.util
import logging
import threading
from collections.abc import Sequence
from pathlib import Path
from typing import Any

from app.ai.types import Diarization, Embedding, PermanentError, ProviderUnavailableError
from app.config import DATA_DIR, Settings

logger = logging.getLogger("ask.onnx_speaker")

# The name stored with every voice print made by this model: prints of another model cannot be compared.
MODEL_NAME = "wespeaker-campplus-voxceleb"
MODEL_FILE = "wespeaker_en_voxceleb_CAM++.onnx"
SAMPLE_RATE = 16_000
FEATURE_BINS = 80
MIN_SAMPLES = SAMPLE_RATE // 2  # less than half a second is too little to hear a voice in
MAX_BATCH = 4  # windows run through the model together; fewer at once keeps the memory peak low

WINDOW_MS = 1500  # how much speech one voice print is taken from
HOP_MS = 750
MIN_WINDOW_MS = 600
MIN_TURN_MS = 700


def memory_in_use() -> str:
    """This process's memory now and at its peak, for the log (Linux only; empty elsewhere)."""
    try:
        values = {}
        for line in Path("/proc/self/status").read_text(encoding="ascii").splitlines():
            if line.startswith(("VmRSS:", "VmHWM:")):
                values[line.split(":")[0]] = int(line.split()[1]) // 1024
        return f", memory {values['VmRSS']} MB (peak {values['VmHWM']} MB)"
    except (OSError, KeyError, ValueError):
        return ""


def model_path(settings: Settings) -> Path:
    return settings.speaker_onnx_model or (DATA_DIR / "models" / "speaker" / MODEL_FILE)


def unavailable_reason(settings: Settings) -> str | None:
    """Why the model cannot run here, or None when it can. Cheap: nothing is loaded."""
    for module in ("onnxruntime", "kaldi_native_fbank", "numpy"):
        if importlib.util.find_spec(module) is None:
            return f'Speaker matching needs the `{module}` package (pip install -e ".[voice]").'
    if not model_path(settings).is_file():
        return "Speaker matching needs the speaker model file (see ASK_SPEAKER_ONNX_MODEL)."
    return None


def available(settings: Settings) -> bool:
    return unavailable_reason(settings) is None


# --- audio ------------------------------------------------------------------------------------------------


def read_signal(path: Path, spans: Sequence[tuple[int, int]] | None = None) -> Any:
    """The audio of a WAV as mono float32 numbers on the 16-bit scale (what the model was trained on), at
    16 kHz.
    `spans` (milliseconds) picks stretches; they are joined."""
    import numpy

    from app.ai.local import read_pcm16_mono, slice_spans

    samples, rate = read_pcm16_mono(path)
    chosen = slice_spans(samples, rate, spans)
    signal = numpy.asarray(chosen, dtype=numpy.float32)
    if rate != SAMPLE_RATE and len(signal):
        target = round(len(signal) * SAMPLE_RATE / rate)
        positions = numpy.linspace(0.0, len(signal) - 1, num=target)
        signal = numpy.interp(positions, numpy.arange(len(signal)), signal).astype(numpy.float32)
    return signal


def speech_regions(signal: Any) -> list[tuple[int, int]]:
    """(start sample, end sample) of each stretch of speech, found by loudness.

    Frames of 20 ms are called speech when they are clearly louder than the quiet of this recording; short
    gaps inside a stretch are bridged, stretches shorter than a quarter of a second are dropped, and each is
    padded by a tenth of a second. Crude on purpose: it only has to keep the model from listening to
    silence."""
    import numpy

    frame = SAMPLE_RATE // 50
    count = len(signal) // frame
    if count == 0:
        return []
    frames = numpy.asarray(signal[: count * frame], dtype=numpy.float64).reshape(count, frame)
    # A small microphone often sits on a constant offset (the locket's is about 1,400 on the 16-bit scale,
    # louder than its quiet speech), so measure each frame around its own average or it hides every voice.
    frames = frames - frames.mean(axis=1, keepdims=True)
    level = 20.0 * numpy.log10(numpy.sqrt((frames**2).mean(axis=1)) / 32768.0 + 1e-9)
    floor, ceiling = float(numpy.percentile(level, 10)), float(numpy.percentile(level, 95))
    # -62 dBFS, not louder: the locket's microphone is quiet (its speech peaks near -40 dBFS in a room).
    threshold = max(floor + 10.0, ceiling - 25.0, -62.0)
    active = level > threshold

    runs: list[list[int]] = []
    for index in numpy.flatnonzero(active):
        if runs and index - runs[-1][1] <= 15:  # gaps up to 300 ms are inside the stretch
            runs[-1][1] = int(index)
        else:
            runs.append([int(index), int(index)])
    pad = 5
    regions: list[tuple[int, int]] = []
    for first, last in runs:
        if last - first + 1 < 12:
            continue
        regions.append((max(first - pad, 0) * frame, min(last + 1 + pad, count) * frame))
    return regions


# --- the voice print ---------------------------------------------------------------------------------------


class OnnxEmbedder:
    def __init__(self, settings: Settings) -> None:
        self._settings = settings
        self._session: Any = None
        self._lock = threading.Lock()

    @property
    def model(self) -> str:
        return MODEL_NAME

    def load(self) -> Any:
        with self._lock:
            if self._session is None:
                reason = unavailable_reason(self._settings)
                if reason is not None:
                    raise ProviderUnavailableError(reason)
                import onnxruntime  # type: ignore[import-untyped,unused-ignore]

                options = onnxruntime.SessionOptions()
                options.intra_op_num_threads = self._settings.ai_cpu_threads or 1
                options.inter_op_num_threads = 1
                # A small server has 512 MB for everything: no memory arena (it keeps what the largest batch
                # needed) and no pre-planned memory pattern.
                options.enable_cpu_mem_arena = False
                options.enable_mem_pattern = False
                try:
                    self._session = onnxruntime.InferenceSession(
                        str(model_path(self._settings)), options, providers=["CPUExecutionProvider"]
                    )
                except Exception as error:
                    raise ProviderUnavailableError(
                        f"The speaker model could not be loaded ({type(error).__name__}). "
                        "Check that ASK_SPEAKER_ONNX_MODEL is the CAM++ ONNX file."
                    ) from error
            return self._session

    @staticmethod
    def features(signal: Any) -> Any:
        """80 log filter-bank values every 10 ms (25 ms Hamming windows), with each value's average over the
        stretch taken off: how the model was trained."""
        import kaldi_native_fbank as knf  # type: ignore[import-untyped,unused-ignore]
        import numpy

        options = knf.FbankOptions()
        options.frame_opts.dither = 0.0
        options.frame_opts.snip_edges = True
        options.frame_opts.samp_freq = float(SAMPLE_RATE)
        options.frame_opts.window_type = "hamming"
        options.mel_opts.num_bins = FEATURE_BINS
        extractor = knf.OnlineFbank(options)
        extractor.accept_waveform(float(SAMPLE_RATE), numpy.asarray(signal, dtype=numpy.float32).tolist())
        extractor.input_finished()
        frames = extractor.num_frames_ready
        if frames < 20:
            raise PermanentError("There is too little speech to measure a voice.")
        matrix = numpy.stack([extractor.get_frame(i) for i in range(frames)]).astype(numpy.float32)
        return matrix - matrix.mean(axis=0, keepdims=True)

    def encode_many(self, signals: Sequence[Any]) -> list[tuple[float, ...]]:
        """Voice prints of many stretches, in order. Stretches with equal numbers of frames run together."""
        import numpy

        session = self.load()
        matrices = [self.features(signal) for signal in signals]
        by_length: dict[int, list[int]] = {}
        for index, matrix in enumerate(matrices):
            by_length.setdefault(int(matrix.shape[0]), []).append(index)
        vectors: dict[int, tuple[float, ...]] = {}
        try:
            for indices in by_length.values():
                for first in range(0, len(indices), MAX_BATCH):
                    chosen = indices[first : first + MAX_BATCH]
                    batch = numpy.stack([matrices[i] for i in chosen])
                    out = session.run(None, {"feats": batch})[0]
                    for i, vector in zip(chosen, out, strict=True):
                        if not numpy.isfinite(vector).all():
                            raise PermanentError(
                                "The speaker model could not make a voice print from this audio."
                            )
                        vectors[i] = tuple(float(x) for x in vector)
        except PermanentError:
            raise
        except Exception as error:
            logger.exception("the speaker model failed")
            raise ProviderUnavailableError(f"The speaker model failed ({type(error).__name__}).") from error
        return [vectors[i] for i in range(len(signals))]

    def embed(self, audio: Path, spans: Sequence[tuple[int, int]] | None = None) -> Embedding:
        signal = read_signal(audio, spans)
        if len(signal) < MIN_SAMPLES:
            raise PermanentError("There is no audio in the requested stretch.")
        [vector] = self.encode_many([signal])
        return Embedding(vector=vector, model=MODEL_NAME, model_version="1")


# --- who spoke when ------------------------------------------------------------------------------------


def group_windows(vectors: Sequence[Sequence[float]], distance: float) -> list[int]:
    """A group number for each window, in order of first appearance: windows are joined (average linkage on
    the cosine distance) until the next two groups are further apart than `distance`."""
    import numpy

    count = len(vectors)
    if count < 2:
        return [0] * count
    unit = numpy.asarray(vectors, dtype=numpy.float64)
    unit /= numpy.maximum(numpy.linalg.norm(unit, axis=1, keepdims=True), 1e-12)
    apart = 1.0 - unit @ unit.T
    numpy.fill_diagonal(apart, numpy.inf)
    size = [1] * count
    members: dict[int, list[int]] = {i: [i] for i in range(count)}
    active = list(range(count))
    while len(active) > 1:
        sub = apart[numpy.ix_(active, active)]
        i, j = divmod(int(numpy.argmin(sub)), len(active))
        if sub[i, j] > distance:
            break
        a, b = active[i], active[j]
        for other in active:
            if other not in (a, b):
                merged = (size[a] * apart[a, other] + size[b] * apart[b, other]) / (size[a] + size[b])
                apart[a, other] = apart[other, a] = merged
        size[a] += size[b]
        members[a] += members.pop(b)
        active.remove(b)
    labels = [0] * count
    for number, root in enumerate(sorted(members, key=lambda r: min(members[r]))):
        for window in members[root]:
            labels[window] = number
    return labels


class OnnxClusteringDiarizer:
    """Who spoke when, by sound alone. EXPERIMENTAL: see the module note."""

    # Needs only the audio, so the pipeline may run it while the transcript is being fetched.
    independent = True

    def __init__(self, settings: Settings, embedder: OnnxEmbedder) -> None:
        self._settings = settings
        self._embedder = embedder

    @property
    def model(self) -> str:
        return "wespeaker campplus clustering (experimental)"

    def load(self) -> None:
        self._embedder.load()

    @staticmethod
    def windows(signal: Any) -> list[tuple[int, int, int]]:
        """(start sample, end sample, speech region) of each stretch to take a voice print from."""
        per_ms = SAMPLE_RATE // 1000
        windows: list[tuple[int, int, int]] = []
        for index, (start, end) in enumerate(speech_regions(signal)):
            if end - start < MIN_WINDOW_MS * per_ms:
                continue
            if end - start <= WINDOW_MS * per_ms:
                windows.append((start, end, index))
                continue
            position = start
            while position + WINDOW_MS * per_ms < end:
                windows.append((position, position + WINDOW_MS * per_ms, index))
                position += HOP_MS * per_ms
            windows.append(
                (end - WINDOW_MS * per_ms, end, index)
            )  # the last window ends where the speech does
        return windows

    def diarize(self, audio: Path) -> Diarization:
        import time

        from app.ai.local import _turns_from_windows

        began = time.monotonic()
        signal = read_signal(audio)
        windows = self.windows(signal)
        turns: list[Any] = []
        if windows:
            try:
                vectors = self._embedder.encode_many([signal[a:b] for a, b, _ in windows])
            except (ProviderUnavailableError, PermanentError):
                # The words are the product: a speaker model that cannot run must not cost a recording its
                # transcript.
                logger.exception("speakers could not be separated; this recording is kept as one speaker")
                return Diarization(turns=(), model=self.model, model_version="1")
            labels = group_windows(vectors, self._settings.speaker_onnx_cluster_distance)
            turns = _turns_from_windows(windows, labels)
        logger.info(
            "separated speakers: %.1f s of audio, %d windows, %d turns, %.1f s%s",
            len(signal) / SAMPLE_RATE,
            len(windows),
            len(turns),
            time.monotonic() - began,
            memory_in_use(),
        )
        return Diarization(turns=tuple(turns), model=self.model, model_version="1")


def build(settings: Settings) -> tuple[OnnxEmbedder, OnnxClusteringDiarizer] | None:
    """The voice-print model and the separator that shares it, or None when the model cannot run here."""
    if not available(settings):
        return None
    embedder = OnnxEmbedder(settings)
    return embedder, OnnxClusteringDiarizer(settings, embedder)
