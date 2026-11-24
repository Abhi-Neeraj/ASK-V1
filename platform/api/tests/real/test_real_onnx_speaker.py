"""The small on-server speaker model (WeSpeaker CAM++ run with onnxruntime) on the synthetic voices.

Two text-to-speech voices are an easy case: these tests prove the machinery and the "Unknown speaker" rule,
not accuracy on real people. Needs the model file in platform/data/models/speaker/ (see
app/ai/onnx_speaker.py) and the sample audio (tools/make_sample_audio.py). See tests/real/conftest.py to run
them.
"""

from __future__ import annotations

import json
from pathlib import Path

import numpy
import pytest
from pydantic import SecretStr

from app.ai import onnx_speaker as o
from app.config import Settings
from app.services.matching import Candidate, merge_sample, normalize
from app.services.pipeline import identify_speakers


@pytest.fixture(scope="module")
def engine() -> tuple[Settings, o.OnnxEmbedder, o.OnnxClusteringDiarizer]:
    settings = Settings(
        _env_file=None,  # type: ignore[call-arg]
        secret_key=SecretStr("test-secret-key-0123456789-abcdefghijklmnop"),
    )
    reason = o.unavailable_reason(settings)
    if reason:
        pytest.skip(reason)
    embedder = o.OnnxEmbedder(settings)
    return settings, embedder, o.OnnxClusteringDiarizer(settings, embedder)


def profile(embedder: o.OnnxEmbedder, samples: Path, voice: str) -> tuple[float, ...]:
    vector = None
    for count, i in enumerate((1, 2, 3)):
        print_ = normalize(embedder.embed(samples / "voices" / voice / f"enroll-{i}.wav").vector)
        vector = print_ if vector is None else merge_sample(vector, count, print_)
    assert vector is not None
    return vector


def test_the_same_voice_is_close_and_another_voice_is_far(engine, samples: Path) -> None:  # type: ignore[no-untyped-def]
    _, embedder, _ = engine
    prints = {
        (voice, i): numpy.array(embedder.embed(samples / "voices" / voice / f"enroll-{i}.wav").vector)
        for voice in ("hazel", "zira")
        for i in (1, 2, 3)
    }

    def cosine(a: numpy.ndarray, b: numpy.ndarray) -> float:  # type: ignore[type-arg]
        return float(a @ b / numpy.linalg.norm(a) / numpy.linalg.norm(b))

    keys = sorted(prints)
    same = [cosine(prints[a], prints[b]) for a in keys for b in keys if a < b and a[0] == b[0]]
    different = [cosine(prints[a], prints[b]) for a in keys for b in keys if a < b and a[0] != b[0]]
    assert min(same) > 0.7
    assert max(different) < 0.6
    assert min(same) > max(different) + 0.2


def test_the_conversation_is_separated_into_the_right_turns(engine, samples: Path) -> None:  # type: ignore[no-untyped-def]
    _, _, diarizer = engine
    truth = json.loads((samples / "manifest.json").read_text())["conversation"]["turns"]
    turns = diarizer.diarize(samples / "conversation.wav").turns
    assert len({t.speaker for t in turns}) == 2
    for (
        spoken
    ) in truth:  # in the middle of each known turn, the separator's label is the same one all through
        inside = {
            t.speaker
            for t in turns
            if t.start_ms >= spoken["startMs"] - 300 and t.end_ms <= spoken["endMs"] + 300
        }
        assert len(inside) == 1


def test_enrolled_voices_are_named_and_a_stranger_stays_unknown(engine, samples: Path) -> None:  # type: ignore[no-untyped-def]
    settings, embedder, diarizer = engine
    hazel, zira = profile(embedder, samples, "hazel"), profile(embedder, samples, "zira")
    audio = samples / "conversation.wav"
    turns = diarizer.diarize(audio).turns

    both = identify_speakers(
        settings, embedder, audio, turns, [Candidate("HAZEL", hazel), Candidate("ZIRA", zira)]
    )  # type: ignore[arg-type]
    assert sorted(i.person_id for i in both.values()) == ["HAZEL", "ZIRA"]  # type: ignore[type-var]

    only_hazel = identify_speakers(settings, embedder, audio, turns, [Candidate("HAZEL", hazel)])  # type: ignore[arg-type]
    assert [i.person_id for i in only_hazel.values()] == ["HAZEL"]  # the other voice is left unnamed
