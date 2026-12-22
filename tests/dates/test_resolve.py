from datetime import UTC, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import pytest

from app.dates.evidence import Confidence, DateEvidence, DateSource
from app.dates.resolve import (
    MONTHS,
    evidence_from_timestamp,
    folder_sort_key,
    month_folder,
    resolve,
)

CHICAGO = ZoneInfo("America/Chicago")


def ev(source: DateSource, wall: datetime, tz: timezone | ZoneInfo | None = None) -> DateEvidence:
    return DateEvidence(source=source, wall_time=wall, tz=tz, detail="test")


def test_no_evidence() -> None:
    assert resolve([], CHICAGO) is None


def test_naive_only_for_wall_time() -> None:
    with pytest.raises(ValueError, match="naive"):
        ev(DateSource.FILENAME, datetime(2023, 1, 1, tzinfo=UTC))


@pytest.mark.parametrize(
    ("evidence", "source", "confidence"),
    [
        (
            [ev(DateSource.EXIF_ORIGINAL, datetime(2023, 4, 15, 10), UTC)],
            DateSource.EXIF_ORIGINAL,
            Confidence.HIGH,
        ),
        (
            [ev(DateSource.EXIF_ORIGINAL, datetime(2023, 4, 15, 10))],
            DateSource.EXIF_ORIGINAL,
            Confidence.MEDIUM,
        ),
        (
            [
                ev(DateSource.FILE_MODIFIED, datetime(2024, 1, 1), CHICAGO),
                ev(DateSource.FILENAME, datetime(2023, 4, 15)),
                ev(DateSource.EXIF_OTHER, datetime(2023, 4, 15, 9)),
            ],
            DateSource.EXIF_OTHER,
            Confidence.MEDIUM,
        ),
        (
            [
                ev(DateSource.FILE_MODIFIED, datetime(2024, 1, 1), CHICAGO),
                ev(DateSource.FILENAME, datetime(2023, 4, 15)),
            ],
            DateSource.FILENAME,
            Confidence.MEDIUM,
        ),
        (
            [ev(DateSource.FILE_MODIFIED, datetime(2024, 1, 1), CHICAGO)],
            DateSource.FILE_MODIFIED,
            Confidence.LOW,
        ),
    ],
)
def test_most_trusted_evidence_wins(
    evidence: list[DateEvidence], source: DateSource, confidence: Confidence
) -> None:
    resolved = resolve(evidence, CHICAGO)
    assert resolved is not None
    assert resolved.source is source
    assert resolved.confidence is confidence
    assert resolved.taken_at.tzinfo is not None


def test_folder_uses_local_date_at_capture() -> None:
    # 23:30 at UTC-05:00 is already next year in UTC; the folder keeps the local month.
    tz = timezone(timedelta(hours=-5))
    resolved = resolve([ev(DateSource.EXIF_ORIGINAL, datetime(2023, 12, 31, 23, 30), tz)], CHICAGO)
    assert resolved is not None
    assert resolved.folder == "2023/Dec"
    assert resolved.taken_at.astimezone(UTC).date().isoformat() == "2024-01-01"
    assert resolved.zone_assumed is False


def test_missing_offset_assumes_default_zone() -> None:
    resolved = resolve([ev(DateSource.EXIF_ORIGINAL, datetime(2024, 2, 29, 12))], CHICAGO)
    assert resolved is not None
    assert resolved.zone_assumed is True
    assert resolved.taken_at.tzinfo is CHICAGO
    assert resolved.folder == "2024/Feb"


def test_conflicts_ignore_file_modified_time() -> None:
    resolved = resolve(
        [
            ev(DateSource.EXIF_ORIGINAL, datetime(2023, 4, 15, 10)),
            ev(DateSource.FILENAME, datetime(2023, 4, 15)),
            ev(DateSource.FILE_MODIFIED, datetime(2025, 6, 1), CHICAGO),
        ],
        CHICAGO,
    )
    assert resolved is not None
    assert resolved.conflicts == ()


def test_conflicting_filename_is_reported() -> None:
    other = ev(DateSource.FILENAME, datetime(2022, 1, 1))
    resolved = resolve([ev(DateSource.EXIF_ORIGINAL, datetime(2023, 4, 15, 10)), other], CHICAGO)
    assert resolved is not None
    assert resolved.conflicts == (other,)


def test_timestamp_drops_milliseconds() -> None:
    utc = datetime(2024, 5, 1, 12, 0, 0, tzinfo=UTC)
    evidence = evidence_from_timestamp(
        DateSource.FILE_MODIFIED, int(utc.timestamp() * 1000) + 852, CHICAGO, "test"
    )
    assert evidence.wall_time == datetime(2024, 5, 1, 7, 0, 0)


@pytest.mark.parametrize(
    ("utc", "local"),
    [
        # Spring forward 2024-03-10: 07:59Z is 01:59 CST, 08:00Z is 03:00 CDT.
        (datetime(2024, 3, 10, 7, 59, tzinfo=UTC), datetime(2024, 3, 10, 1, 59)),
        (datetime(2024, 3, 10, 8, 0, tzinfo=UTC), datetime(2024, 3, 10, 3, 0)),
        # Fall back 2024-11-03 at 07:00Z; 05:30Z is still the previous local day.
        (datetime(2024, 11, 3, 6, 59, tzinfo=UTC), datetime(2024, 11, 3, 1, 59)),
        (datetime(2024, 11, 3, 7, 0, tzinfo=UTC), datetime(2024, 11, 3, 1, 0)),
        (datetime(2024, 11, 3, 5, 30, tzinfo=UTC), datetime(2024, 11, 3, 0, 30)),
        (datetime(2024, 11, 3, 4, 30, tzinfo=UTC), datetime(2024, 11, 2, 23, 30)),
    ],
)
def test_timestamp_to_local_wall_time_across_dst(utc: datetime, local: datetime) -> None:
    evidence = evidence_from_timestamp(
        DateSource.FILE_MODIFIED, int(utc.timestamp() * 1000), CHICAGO, "test"
    )
    assert evidence.wall_time == local
    resolved = resolve([evidence], CHICAGO)
    assert resolved is not None
    assert resolved.folder == f"{local.year}/{MONTHS[local.month - 1]}"
    assert resolved.zone_assumed is False


@pytest.mark.parametrize(
    ("month", "name"),
    [
        (1, "Jan"),
        (2, "Feb"),
        (3, "Mar"),
        (4, "Apr"),
        (5, "May"),
        (6, "Jun"),
        (7, "Jul"),
        (8, "Aug"),
        (9, "Sep"),
        (10, "Oct"),
        (11, "Nov"),
        (12, "Dec"),
    ],
)
def test_month_folder_names(month: int, name: str) -> None:
    assert month_folder(datetime(2023, month, 15)) == f"2023/{name}"


def test_folders_sort_by_calendar() -> None:
    folders = ["2023/Jan", "Unsorted", "2022/Dec", "2023/Apr", "2023/Feb", "2023/Dec"]
    assert sorted(folders, key=folder_sort_key) == [
        "2022/Dec",
        "2023/Jan",
        "2023/Feb",
        "2023/Apr",
        "2023/Dec",
        "Unsorted",
    ]
