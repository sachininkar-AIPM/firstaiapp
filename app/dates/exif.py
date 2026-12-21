"""Capture dates from EXIF metadata.

Metadata parsing sits behind ``DateExtractor`` so the parser can be swapped.
"""

import io
import logging
import re
from datetime import datetime, timedelta, timezone
from typing import Protocol

import exifread

from app.dates.evidence import DateEvidence, DateSource

logger = logging.getLogger(__name__)

# (date tag, offset tag, source), most trusted first.
_EXIF_DATE_TAGS = (
    ("EXIF DateTimeOriginal", "EXIF OffsetTimeOriginal", DateSource.EXIF_ORIGINAL),
    ("EXIF DateTimeDigitized", "EXIF OffsetTimeDigitized", DateSource.EXIF_OTHER),
    ("Image DateTime", "EXIF OffsetTime", DateSource.EXIF_OTHER),
)

_OFFSET = re.compile(r"^(?P<sign>[+-])(?P<h>\d{2}):(?P<m>\d{2})$")


class DateExtractor(Protocol):
    def extract(self, data: bytes) -> list[DateEvidence]:
        """Return every date the file's metadata holds, most trusted first."""
        ...


def parse_exif_datetime(value: str) -> datetime | None:
    """Parse an EXIF ``YYYY:MM:DD HH:MM:SS`` value; ``None`` if blank or invalid."""
    value = value.strip().rstrip("\x00").strip()
    if not value or value.startswith("0000"):
        return None
    # Some cameras write "-" or "/" in the date part.
    for fmt in ("%Y:%m:%d %H:%M:%S", "%Y-%m-%d %H:%M:%S", "%Y/%m/%d %H:%M:%S"):
        try:
            return datetime.strptime(value[:19], fmt)
        except ValueError:
            continue
    return None


def parse_exif_offset(value: str) -> timezone | None:
    """Parse an EXIF ``±HH:MM`` offset; ``None`` if blank or invalid."""
    match = _OFFSET.match(value.strip().rstrip("\x00").strip())
    if match is None:
        return None
    minutes = int(match["h"]) * 60 + int(match["m"])
    if minutes > 14 * 60:
        return None
    sign = -1 if match["sign"] == "-" else 1
    return timezone(sign * timedelta(minutes=minutes))


class ExifreadExtractor:
    """``DateExtractor`` backed by the ``exifread`` library."""

    def extract(self, data: bytes) -> list[DateEvidence]:
        try:
            tags = exifread.process_file(
                io.BytesIO(data), details=False, extract_thumbnail=False, builtin_types=True
            )
        except Exception:  # exifread raises many types on malformed files
            logger.info("Could not read EXIF metadata", exc_info=True)
            return []

        found: list[DateEvidence] = []
        for date_tag, offset_tag, source in _EXIF_DATE_TAGS:
            raw = tags.get(date_tag)
            if not isinstance(raw, str):
                continue
            wall_time = parse_exif_datetime(raw)
            if wall_time is None:
                continue
            raw_offset = tags.get(offset_tag)
            tz = parse_exif_offset(raw_offset) if isinstance(raw_offset, str) else None
            detail = f"{date_tag.split()[-1]} {raw.strip()}"
            if tz is not None:
                detail += f" {raw_offset}"
            found.append(DateEvidence(source=source, wall_time=wall_time, tz=tz, detail=detail))
        return found
