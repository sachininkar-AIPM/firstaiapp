"""Work out where each uploaded photo would be filed, without storing it."""

from dataclasses import dataclass
from zoneinfo import ZoneInfo

from app.dates.evidence import DateEvidence, DateSource
from app.dates.exif import DateExtractor
from app.dates.filename import date_from_filename
from app.dates.resolve import ResolvedDate, evidence_from_timestamp, resolve


@dataclass(frozen=True, slots=True)
class ImagePreview:
    filename: str
    size_bytes: int
    resolved: ResolvedDate | None
    evidence: tuple[DateEvidence, ...]


def preview_image(
    *,
    data: bytes,
    filename: str,
    last_modified_ms: int | None,
    tz: ZoneInfo,
    extractor: DateExtractor,
    max_year: int,
) -> ImagePreview:
    """Collect every date for one file and resolve it. CPU-bound: run in a thread."""
    evidence = list(extractor.extract(data))
    from_name = date_from_filename(filename, max_year=max_year)
    if from_name is not None:
        evidence.append(from_name)
    if last_modified_ms is not None and last_modified_ms > 0:
        evidence.append(
            evidence_from_timestamp(
                DateSource.FILE_MODIFIED, last_modified_ms, tz, "lastModified from the browser"
            )
        )
    return ImagePreview(
        filename=filename,
        size_bytes=len(data),
        resolved=resolve(evidence, tz),
        evidence=tuple(evidence),
    )
