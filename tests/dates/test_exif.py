from datetime import datetime, timedelta, timezone

import pytest

from app.dates.evidence import DateSource
from app.dates.exif import ExifreadExtractor, parse_exif_datetime, parse_exif_offset
from tests.exif_factory import jpeg_with_exif


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("2023:04:15 10:15:00", datetime(2023, 4, 15, 10, 15)),
        ("2023-04-15 10:15:00", datetime(2023, 4, 15, 10, 15)),
        ("2024:02:29 23:59:59\x00", datetime(2024, 2, 29, 23, 59, 59)),
        ("2023:04:15 10:15:00.123", datetime(2023, 4, 15, 10, 15)),
        ("0000:00:00 00:00:00", None),
        ("    :  :     :  :  ", None),
        ("", None),
        ("2023:02:29 10:00:00", None),
        ("garbage", None),
    ],
)
def test_parse_exif_datetime(raw: str, expected: datetime | None) -> None:
    assert parse_exif_datetime(raw) == expected


@pytest.mark.parametrize(
    ("raw", "minutes"),
    [("+05:30", 330), ("-06:00", -360), ("+00:00", 0), ("+14:00", 840)],
)
def test_parse_exif_offset(raw: str, minutes: int) -> None:
    assert parse_exif_offset(raw) == timezone(timedelta(minutes=minutes))


@pytest.mark.parametrize("raw", ["", "0530", "+5:30", "+15:00", "   :  "])
def test_parse_exif_offset_rejects(raw: str) -> None:
    assert parse_exif_offset(raw) is None


def test_extracts_original_with_offset() -> None:
    data = jpeg_with_exif(original="2023:04:15 10:15:00", original_offset="-05:00")
    [found] = ExifreadExtractor().extract(data)
    assert found.source is DateSource.EXIF_ORIGINAL
    assert found.wall_time == datetime(2023, 4, 15, 10, 15)
    assert found.tz == timezone(timedelta(hours=-5))


def test_extracts_all_dates_most_trusted_first() -> None:
    data = jpeg_with_exif(
        original="2023:04:15 10:15:00",
        digitized="2023:04:16 11:00:00",
        image_datetime="2024:01:01 00:00:00",
    )
    found = ExifreadExtractor().extract(data)
    assert [e.source for e in found] == [
        DateSource.EXIF_ORIGINAL,
        DateSource.EXIF_OTHER,
        DateSource.EXIF_OTHER,
    ]
    assert found[0].tz is None


def test_skips_blank_exif_dates() -> None:
    data = jpeg_with_exif(original="0000:00:00 00:00:00", digitized="2023:04:16 11:00:00")
    [found] = ExifreadExtractor().extract(data)
    assert found.source is DateSource.EXIF_OTHER


@pytest.mark.parametrize("data", [b"", b"not an image", b"\xff\xd8\xff\xe1\x00\x02\xff\xd9"])
def test_unreadable_files_give_no_dates(data: bytes) -> None:
    assert ExifreadExtractor().extract(data) == []


def test_reads_exif_from_the_first_megabyte_only() -> None:
    # The page sends only the start of large files; EXIF sits at the front of a JPEG.
    data = jpeg_with_exif(original="2023:04:15 10:15:00") + b"\x00" * (3 * 1024 * 1024)
    [found] = ExifreadExtractor().extract(data[: 1024 * 1024])
    assert found.wall_time == datetime(2023, 4, 15, 10, 15)
