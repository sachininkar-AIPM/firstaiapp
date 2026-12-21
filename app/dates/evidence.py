"""Date evidence: a candidate capture time and where it came from."""

from dataclasses import dataclass
from datetime import datetime, tzinfo
from enum import IntEnum, StrEnum


class DateSource(IntEnum):
    """Where a candidate date came from. Lower value means more trusted."""

    EXIF_ORIGINAL = 1
    EXIF_OTHER = 2
    FILENAME = 3
    SOURCE_CREATED = 4
    FILE_MODIFIED = 5

    @property
    def label(self) -> str:
        return _LABELS[self]


_LABELS = {
    DateSource.EXIF_ORIGINAL: "EXIF DateTimeOriginal",
    DateSource.EXIF_OTHER: "Other EXIF date",
    DateSource.FILENAME: "Date in filename",
    DateSource.SOURCE_CREATED: "Source created time",
    DateSource.FILE_MODIFIED: "File modified time",
}


class Confidence(StrEnum):
    HIGH = "high"
    MEDIUM = "medium"
    LOW = "low"


@dataclass(frozen=True, slots=True)
class DateEvidence:
    """One candidate capture time.

    ``wall_time`` is the local clock reading at capture and is naive by design:
    EXIF and filenames record a wall clock, not an instant. ``tz`` is the zone
    that clock was in, when the evidence says so (an EXIF offset, or a UTC
    timestamp converted to a zone); ``None`` means the zone is unknown.
    """

    source: DateSource
    wall_time: datetime
    tz: tzinfo | None
    detail: str

    def __post_init__(self) -> None:
        if self.wall_time.tzinfo is not None:
            raise ValueError("wall_time must be naive; put the zone in tz")
