from datetime import datetime

import pytest

from app.dates.evidence import DateSource
from app.dates.filename import date_from_filename


@pytest.mark.parametrize(
    ("name", "expected"),
    [
        ("IMG_20230415_101500.jpg", datetime(2023, 4, 15, 10, 15, 0)),
        # The time runs into milliseconds, so only the date is taken.
        ("PXL_20221231_235959123.jpg", datetime(2022, 12, 31)),
        ("PXL_20221231_235959.MP.jpg", datetime(2022, 12, 31, 23, 59, 59)),
        ("20190704-083000.heic", datetime(2019, 7, 4, 8, 30, 0)),
        ("Screenshot 2024-02-29 at 14.05.09.png", datetime(2024, 2, 29, 14, 5, 9)),
        ("WhatsApp Image 2021-11-03 at 09.10.11.jpeg", datetime(2021, 11, 3, 9, 10, 11)),
        ("holiday_2020-08-01.jpg", datetime(2020, 8, 1)),
        ("2023.01.05.jpg", datetime(2023, 1, 5)),
    ],
)
def test_parses_common_names(name: str, expected: datetime) -> None:
    found = date_from_filename(name, max_year=2027)
    assert found is not None
    assert found.source is DateSource.FILENAME
    assert found.wall_time == expected
    assert found.tz is None


@pytest.mark.parametrize(
    "name",
    [
        "IMG_1234.jpg",  # no date
        "DSC_20230230.jpg",  # 30 February
        "2023-13-01.jpg",  # month 13
        "1985-06-01.jpg",  # before MIN_YEAR
        "2099-01-01.jpg",  # after max_year
        "photo_123420230415.jpg",  # digits run on before the date
        "2023-02-29.jpg",  # not a leap year
    ],
)
def test_rejects_non_dates(name: str) -> None:
    assert date_from_filename(name, max_year=2027) is None


def test_bad_time_falls_back_to_next_candidate() -> None:
    found = date_from_filename("2023-04-15_256199 2022-01-02.jpg", max_year=2027)
    assert found is not None
    assert found.wall_time == datetime(2022, 1, 2)
