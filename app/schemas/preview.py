from datetime import datetime

from pydantic import BaseModel


class EvidenceOut(BaseModel):
    source: str
    local_time: datetime  # wall clock at capture, no zone
    utc_offset: str | None
    detail: str


class ImagePreviewOut(BaseModel):
    filename: str
    size_bytes: int
    taken_at: datetime | None
    folder: str | None
    source: str | None
    confidence: str | None
    zone_assumed: bool
    has_conflict: bool
    has_exif_date: bool  # any EXIF date was found, whether or not it won
    evidence: list[EvidenceOut]
    error: str | None = None


class PreviewResponse(BaseModel):
    timezone: str
    images: list[ImagePreviewOut]
    folders: dict[str, int]  # folder -> number of images, in calendar order
