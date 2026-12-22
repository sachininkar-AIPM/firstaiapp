import asyncio
from collections import Counter
from datetime import UTC, datetime
from typing import Annotated
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile

from app.config import Settings, get_settings
from app.dates.evidence import DateSource
from app.dates.exif import DateExtractor, ExifreadExtractor
from app.dates.resolve import folder_sort_key
from app.schemas.preview import EvidenceOut, ImagePreviewOut, PreviewResponse
from app.services.sort_preview import ImagePreview, preview_image

router = APIRouter(prefix="/api")


def get_extractor() -> DateExtractor:
    return ExifreadExtractor()


def _to_out(p: ImagePreview) -> ImagePreviewOut:
    r = p.resolved
    return ImagePreviewOut(
        filename=p.filename,
        size_bytes=p.size_bytes,
        taken_at=r.taken_at if r else None,
        folder=r.folder if r else None,
        source=r.source.label if r else None,
        confidence=r.confidence.value if r else None,
        zone_assumed=r.zone_assumed if r else False,
        has_conflict=bool(r and r.conflicts),
        has_exif_date=any(
            e.source in (DateSource.EXIF_ORIGINAL, DateSource.EXIF_OTHER) for e in p.evidence
        ),
        evidence=[
            EvidenceOut(
                source=e.source.label,
                local_time=e.wall_time,
                utc_offset=(
                    e.wall_time.replace(tzinfo=e.tz).strftime("%z") if e.tz is not None else None
                ),
                detail=e.detail,
            )
            for e in p.evidence
        ],
    )


@router.post("/preview")
async def preview(
    settings: Annotated[Settings, Depends(get_settings)],
    extractor: Annotated[DateExtractor, Depends(get_extractor)],
    files: Annotated[list[UploadFile], File()],
    last_modified: Annotated[list[int] | None, Form()] = None,
    timezone: Annotated[str | None, Form()] = None,
) -> PreviewResponse:
    """Resolve each uploaded photo's capture date and sort folder. Nothing is stored.

    ``last_modified`` holds each file's modified time (ms since epoch), in the
    same order as ``files``. ``timezone`` is the uploader's IANA zone.
    """
    if len(files) > settings.max_upload_files:
        raise HTTPException(413, f"At most {settings.max_upload_files} files per upload")
    if last_modified is not None and len(last_modified) != len(files):
        raise HTTPException(422, "last_modified must have one entry per file")

    zone_name = timezone or settings.default_timezone
    try:
        tz = ZoneInfo(zone_name)
    except (ZoneInfoNotFoundError, ValueError) as exc:
        raise HTTPException(422, f"Unknown time zone: {zone_name}") from exc

    max_year = datetime.now(UTC).year + 1
    images: list[ImagePreviewOut] = []
    for index, upload in enumerate(files):
        name = upload.filename or f"file-{index + 1}"
        data = await upload.read(settings.max_upload_bytes + 1)
        await upload.close()
        if len(data) > settings.max_upload_bytes:
            limit_mb = settings.max_upload_bytes // (1024 * 1024)
            images.append(
                ImagePreviewOut(
                    filename=name,
                    size_bytes=len(data),
                    taken_at=None,
                    folder=None,
                    source=None,
                    confidence=None,
                    zone_assumed=False,
                    has_conflict=False,
                    has_exif_date=False,
                    evidence=[],
                    error=f"Larger than {limit_mb} MB; skipped",
                )
            )
            continue
        result = await asyncio.to_thread(
            preview_image,
            data=data,
            filename=name,
            last_modified_ms=last_modified[index] if last_modified else None,
            tz=tz,
            extractor=extractor,
            max_year=max_year,
        )
        images.append(_to_out(result))

    folders = Counter(i.folder for i in images if i.folder)
    return PreviewResponse(
        timezone=zone_name,
        images=images,
        folders={f: folders[f] for f in sorted(folders, key=folder_sort_key)},
    )
