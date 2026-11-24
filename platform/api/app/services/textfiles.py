"""transcription.txt and summary.txt, the two plain-text files the phone saves as its local backup."""

from __future__ import annotations

import uuid
from collections.abc import Iterable, Mapping, Sequence

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.errors import ApiError
from app.models import Person, Recording, Transcript, TranscriptSegment
from app.services import meeting

PLACEHOLDER_LINE = "PLACEHOLDER: not a real transcript"


def _clock(ms: int) -> str:
    seconds = max(ms, 0) // 1000
    return f"{seconds // 3600:02d}:{seconds % 3600 // 60:02d}:{seconds % 60:02d}"


def _unknown_numbers(
    rows: Iterable[tuple[str, uuid.UUID | None]], names: Mapping[uuid.UUID, str]
) -> dict[str, int]:
    """A number for each voice nobody could put a name to, by first appearance."""
    numbers: dict[str, int] = {}
    for label, person_id in rows:
        if (person_id is None or person_id not in names) and label not in numbers:
            numbers[label] = len(numbers) + 1
    return numbers


def _who(
    label: str, person_id: uuid.UUID | None, names: Mapping[uuid.UUID, str], unknown: dict[str, int]
) -> str:
    """The person's name when the voice was matched to someone still known; otherwise "Unknown speaker" (with
    a number when there are several unnamed voices, so one voice keeps one number)."""
    name = names.get(person_id) if person_id is not None else None
    if name is not None:
        return name
    return "Unknown speaker" if len(unknown) <= 1 else f"Unknown speaker {unknown[label]}"


def transcription_txt(segments: Sequence[TranscriptSegment], names: Mapping[uuid.UUID, str]) -> str:
    """One line per segment, `[HH:MM:SS] who: text`, where `who` is the person's name when the segment was
    matched to someone still known, otherwise "Unknown speaker"."""
    ordered = sorted(segments, key=lambda s: s.idx)
    unknown = _unknown_numbers(((s.speaker_label, s.person_id) for s in ordered), names)
    return "".join(
        f"[{_clock(s.start_ms)}] {_who(s.speaker_label, s.person_id, names, unknown)}: {s.text.strip()}\n"
        for s in ordered
    )


def meeting_transcription_txt(lines: Sequence[meeting.MeetingLine], names: Mapping[uuid.UUID, str]) -> str:
    """The same layout as `transcription_txt`, for a meeting made of several parts: the times run from the
    start of the whole meeting."""
    unknown = _unknown_numbers(((line.speaker_label, line.person_id) for line in lines), names)
    return "".join(
        f"[{_clock(line.start_ms)}] {_who(line.speaker_label, line.person_id, names, unknown)}: "
        f"{line.text.strip()}\n"
        for line in lines
    )


def _transcript(db: Session, recording: Recording) -> Transcript:
    transcript = db.scalar(select(Transcript).where(Transcript.recording_id == recording.id))
    if transcript is None:
        raise ApiError(404, "transcript_not_ready", "This recording has no transcript yet.")
    return transcript


def _meeting_transcription(db: Session, parts: Sequence[Recording]) -> str:
    lines = meeting.processed_lines(db, parts)
    wanted = {line.person_id for line in lines if line.person_id is not None}
    names = (
        {p.id: p.display_name for p in db.scalars(select(Person).where(Person.id.in_(wanted)))}
        if wanted
        else {}
    )
    text = meeting_transcription_txt(lines, names)
    placeholders = db.scalar(
        select(func.count()).where(
            Transcript.recording_id.in_([p.id for p in parts]), Transcript.is_placeholder
        )
    )
    return f"{PLACEHOLDER_LINE}\n{text}" if placeholders else text


def transcription_file(db: Session, recording: Recording) -> str:
    transcript = _transcript(db, recording)  # still a 404 until this part itself has been processed
    parts = meeting.session_parts(db, recording)
    if len(parts) > 1:
        return _meeting_transcription(db, parts)
    segments = list(
        db.scalars(select(TranscriptSegment).where(TranscriptSegment.transcript_id == transcript.id))
    )
    wanted = {s.person_id for s in segments if s.person_id is not None}
    names = (
        {p.id: p.display_name for p in db.scalars(select(Person).where(Person.id.in_(wanted)))}
        if wanted
        else {}
    )
    text = transcription_txt(segments, names)
    return f"{PLACEHOLDER_LINE}\n{text}" if transcript.is_placeholder else text


def summary_file(db: Session, recording: Recording) -> str:
    transcript = _transcript(db, recording)
    parts = meeting.session_parts(db, recording)
    # One of several parts: the meeting's summary is the newest one written (it covers every part so far).
    summary = meeting.newest_summary(db, parts) if len(parts) > 1 else transcript.summary_text
    if not summary:
        raise ApiError(404, "summary_not_ready", "This recording has no summary yet.")
    text = summary.strip()
    return f"{text}\n"
