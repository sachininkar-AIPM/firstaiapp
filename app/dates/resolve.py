"""Pick a capture date from the evidence and work out its sort folder."""

from dataclasses import dataclass
from datetime import UTC, datetime, tzinfo

from app.dates.evidence import Confidence, DateEvidence, DateSource


@dataclass(frozen=True, slots=True)
class ResolvedDate:
    taken_at: datetime  # timezone-aware
    source: DateSource
    confidence: Confidence
    folder: str  # YYYY/MM of the local date at capture
    zone_assumed: bool  # True when the evidence had no zone and default_tz was used
    conflicts: tuple[DateEvidence, ...]  # EXIF/filename evidence on another local date


def evidence_from_timestamp(
    source: DateSource, epoch_ms: int, tz: tzinfo, detail: str
) -> DateEvidence:
    """Evidence from a UTC epoch timestamp, read as a wall clock in ``tz``."""
    # Whole seconds: EXIF and filenames have no finer precision either.
    local = datetime.fromtimestamp(epoch_ms // 1000, tz=UTC).astimezone(tz)
    return DateEvidence(source=source, wall_time=local.replace(tzinfo=None), tz=tz, detail=detail)


def _confidence(winner: DateEvidence) -> Confidence:
    if winner.source is DateSource.EXIF_ORIGINAL:
        return Confidence.HIGH if winner.tz is not None else Confidence.MEDIUM
    if winner.source in (DateSource.EXIF_OTHER, DateSource.FILENAME):
        return Confidence.MEDIUM
    return Confidence.LOW


def resolve(evidence: list[DateEvidence], default_tz: tzinfo) -> ResolvedDate | None:
    """Return the most trusted evidence as a resolved date, or ``None`` if there is none.

    The folder is the wall-clock year and month at capture: a photo taken at
    23:30 on 31 December in Chicago is filed under that December, wherever the
    server is. When the winning
    evidence has no zone, ``default_tz`` (the user's zone) is assumed and the
    confidence is never higher than medium.
    """
    if not evidence:
        return None
    winner = min(evidence, key=lambda e: e.source)
    zone_assumed = winner.tz is None
    taken_at = winner.wall_time.replace(tzinfo=winner.tz or default_tz)
    # File modified time is often the copy date, so it never counts as a conflict.
    conflicts = tuple(
        e
        for e in evidence
        if e is not winner
        and e.source < DateSource.FILE_MODIFIED
        and e.wall_time.date() != winner.wall_time.date()
    )
    return ResolvedDate(
        taken_at=taken_at,
        source=winner.source,
        confidence=_confidence(winner),
        folder=winner.wall_time.strftime("%Y/%m"),
        zone_assumed=zone_assumed,
        conflicts=conflicts,
    )
