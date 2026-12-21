"""Dates embedded in file names, e.g. IMG_20230415_101500.jpg."""

import re
from datetime import datetime

from app.dates.evidence import DateEvidence, DateSource

MIN_YEAR = 1990

# Year, month, day, then optionally hour, minute, second. Separators between
# date parts may be "-", "_", "." or nothing; between date and time, a space,
# "_", "-", "T" or " at ". Digits must not run on either side.
_PATTERN = re.compile(
    r"(?<!\d)"
    r"(?P<y>(?:19|20)\d{2})[-_.]?(?P<mo>\d{2})[-_.]?(?P<d>\d{2})"
    r"(?:(?:[ _T-]|\sat\s)"
    r"(?P<h>\d{2})[-_.:]?(?P<mi>\d{2})[-_.:]?(?P<s>\d{2}))?"
    r"(?!\d)"
)


def date_from_filename(filename: str, *, max_year: int) -> DateEvidence | None:
    """Return the first valid date in ``filename``, or ``None``.

    Candidates that are not real calendar dates, or fall outside
    ``MIN_YEAR``..``max_year``, are skipped.
    """
    for match in _PATTERN.finditer(filename):
        parts = match.groupdict()
        year = int(parts["y"])
        if not MIN_YEAR <= year <= max_year:
            continue
        try:
            wall_time = datetime(
                year,
                int(parts["mo"]),
                int(parts["d"]),
                int(parts["h"] or 0),
                int(parts["mi"] or 0),
                int(parts["s"] or 0),
            )
        except ValueError:
            continue
        return DateEvidence(
            source=DateSource.FILENAME,
            wall_time=wall_time,
            tz=None,
            detail=match.group(0),
        )
    return None
