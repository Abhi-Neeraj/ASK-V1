"""The small on-server speaker model: finding speech, grouping voices, and how it joins the Google provider.

Nothing here loads the real model (that is tests/real/test_real_onnx_speaker.py): the voice prints are
stand-ins whose numbers say which "person" a stretch came from."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import numpy
import pytest
from pydantic import SecretStr

from app.ai import onnx_speaker
from app.ai.google import GoogleDiarizer, build_google
from app.ai.onnx_speaker import (
    MODEL_NAME,
    OnnxClusteringDiarizer,
    group_windows,
    speech_regions,
    unavailable_reason,
)
from app.ai.registry import capabilities
from app.ai.types import ProviderUnavailableError
from app.config import Settings
from app.services import voice
from tests.helpers import make_wav

RATE = 16_000


@pytest.fixture
def settings(tmp_path: Path) -> Settings:
    return Settings(
        _env_file=None,  # type: ignore[call-arg]
        secret_key=SecretStr("test-secret-key-0123456789-abcdefghijklmnop"),
        ai_provider="google",
        google_application_credentials=tmp_path / "sa.json",
        gemini_api_key=SecretStr("gemini-test-key-0123456789"),
        speaker_onnx_model=tmp_path / "missing.onnx",
    )


def speech(seconds: float, level: float = 8000.0, hz: float = 180.0) -> Any:
    t = numpy.arange(int(seconds * RATE)) / RATE
    return (level * numpy.sin(2 * numpy.pi * hz * t)).astype(numpy.float32)


def quiet(seconds: float) -> Any:
    return numpy.zeros(int(seconds * RATE), dtype=numpy.float32)


def write(path: Path, signal: Any) -> Path:
    import wave

    with wave.open(str(path), "wb") as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(RATE)
        out.writeframes(numpy.asarray(signal, dtype="<i2").tobytes())
    return path


def test_speech_is_found_between_pauses() -> None:
    signal = numpy.concatenate([quiet(1.0), speech(2.0), quiet(1.0), speech(1.5), quiet(0.5)])
    regions = speech_regions(signal)
    assert len(regions) == 2
    (a0, a1), (b0, b1) = regions
    assert 0.8 <= a0 / RATE <= 1.1 and 2.9 <= a1 / RATE <= 3.2
    assert 3.8 <= b0 / RATE <= 4.1 and 5.3 <= b1 / RATE <= 5.6


def test_a_short_gap_does_not_split_speech_and_a_blip_is_not_speech() -> None:
    signal = numpy.concatenate(
        [quiet(0.5), speech(1.0), quiet(0.2), speech(1.0), quiet(1.0), speech(0.1), quiet(0.5)]
    )
    regions = speech_regions(signal)
    assert len(regions) == 1  # the 0.2 s gap is bridged; the tenth of a second is dropped
    assert (regions[0][1] - regions[0][0]) / RATE > 2.0


def test_silence_has_no_speech() -> None:
    assert speech_regions(quiet(3.0)) == []
    assert speech_regions(numpy.zeros(10, dtype=numpy.float32)) == []


def test_quiet_speech_on_a_constant_offset_is_still_speech() -> None:
    # What the locket's microphone gives: an offset (about 1,400) much louder than the voice on top of it.
    voice = numpy.concatenate([quiet(1.0), speech(2.0, level=150.0), quiet(1.0), speech(1.0, level=150.0)])
    background = numpy.random.default_rng(3).normal(0.0, 4.0, len(voice)).astype(numpy.float32)
    signal = voice + background + 1400.0
    regions = speech_regions(signal)
    assert len(regions) == 2
    assert 0.8 <= regions[0][0] / RATE <= 1.1 and 2.9 <= regions[0][1] / RATE <= 3.2


def test_a_constant_hum_with_no_voice_is_not_speech() -> None:
    hum = numpy.random.default_rng(4).normal(0.0, 30.0, 4 * RATE).astype(numpy.float32) + 1400.0
    assert speech_regions(hum) == []


def test_windows_with_the_same_voice_are_one_group_and_far_apart_voices_are_two() -> None:
    rng = numpy.random.default_rng(1)
    a, b = numpy.array([1.0, 0.0, 0.0, 0.0]), numpy.array([0.0, 1.0, 0.0, 0.0])
    vectors = [
        a + rng.normal(0, 0.05, 4),
        a + rng.normal(0, 0.05, 4),
        b + rng.normal(0, 0.05, 4),
        a + rng.normal(0, 0.05, 4),
    ]
    assert group_windows(vectors, 0.55) == [0, 0, 1, 0]
    assert group_windows(vectors, 0.0001) == [0, 1, 2, 3]  # nothing is close enough to join
    assert group_windows([a], 0.55) == [0]
    assert group_windows([], 0.55) == []


class TwoPeople:
    """Voice prints: "first person" for the first half of the windows, "second person" for the rest."""

    def encode_many(self, signals: list[Any]) -> list[tuple[float, ...]]:
        return [(1.0, 0.0) if i < len(signals) // 2 else (0.0, 1.0) for i in range(len(signals))]


def test_the_separator_turns_two_voices_into_two_labelled_turns(settings: Settings, tmp_path: Path) -> None:
    # Two people one after the other with a pause between them.
    signal = numpy.concatenate([quiet(0.5), speech(3.0), quiet(0.8), speech(3.0), quiet(0.5)])
    path = write(tmp_path / "talk.wav", signal)
    result = OnnxClusteringDiarizer(settings, TwoPeople()).diarize(path)  # type: ignore[arg-type]
    labels = [t.speaker for t in result.turns]
    assert len(result.turns) == 2 and labels[0] != labels[1]
    assert result.turns[0].end_ms < result.turns[1].start_ms
    assert result.labels_linked is True


def test_a_speaker_model_that_cannot_run_costs_the_recording_nothing(
    settings: Settings, tmp_path: Path
) -> None:
    path = write(tmp_path / "talk.wav", numpy.concatenate([quiet(0.5), speech(3.0), quiet(0.5)]))

    class Broken:
        def encode_many(self, signals: list[Any]) -> list[tuple[float, ...]]:
            raise ProviderUnavailableError("no model")

    result = OnnxClusteringDiarizer(settings, Broken()).diarize(path)  # type: ignore[arg-type]
    assert result.turns == ()  # one speaker; the transcript is still made


def test_without_the_model_file_the_server_says_so_and_keeps_googles_own_labels(settings: Settings) -> None:
    assert "speaker model file" in (unavailable_reason(settings) or "")
    assert onnx_speaker.build(settings) is None
    provider = build_google(settings)
    assert provider.embedder is None and isinstance(provider.diarizer, GoogleDiarizer)
    caps = capabilities(settings)
    assert caps.speaker_matching is False
    assert any("speaker model file" in note for note in caps.notes)
    assert voice.expected_model(settings) is None


def test_with_the_model_the_google_provider_separates_and_names_speakers(
    settings: Settings, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    model = tmp_path / "model.onnx"
    model.write_bytes(b"not a real model: it is never loaded here")
    settings = settings.model_copy(update={"speaker_onnx_model": model})
    assert unavailable_reason(settings) is None or "package" in (unavailable_reason(settings) or "")
    monkeypatch.setattr(onnx_speaker, "unavailable_reason", lambda s: None)
    provider = build_google(settings)
    assert isinstance(provider.embedder, onnx_speaker.OnnxEmbedder)
    assert isinstance(provider.diarizer, OnnxClusteringDiarizer)
    assert provider.embedder.model == MODEL_NAME
    assert capabilities(settings).speaker_matching is True
    assert voice.expected_model(settings) == MODEL_NAME  # a print is "current" only if this model made it


def test_a_voice_print_needs_half_a_second_of_audio(settings: Settings, tmp_path: Path) -> None:
    from app.ai.types import PermanentError

    path = tmp_path / "tiny.wav"
    path.write_bytes(make_wav(0.2))
    with pytest.raises(PermanentError):
        onnx_speaker.OnnxEmbedder(settings).embed(path)
