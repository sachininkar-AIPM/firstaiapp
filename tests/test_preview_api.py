from datetime import UTC, datetime
from typing import Any

import httpx
import pytest

from app.config import Settings, get_settings
from app.main import create_app
from tests.exif_factory import jpeg_with_exif


def _client(settings: Settings | None = None) -> httpx.AsyncClient:
    app = create_app()
    if settings is not None:
        app.dependency_overrides[get_settings] = lambda: settings
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test")


def _ms(dt: datetime) -> str:
    return str(int(dt.timestamp() * 1000))


async def _post(client: httpx.AsyncClient, **kwargs: Any) -> httpx.Response:
    return await client.post("/api/preview", **kwargs)


async def test_index_page_is_served() -> None:
    async with _client() as client:
        response = await client.get("/")
    assert response.status_code == 200
    assert "Photo date sorter" in response.text


@pytest.mark.parametrize(
    ("path", "content_type"),
    [
        ("/static/app.css", "text/css"),
        ("/static/common.js", "javascript"),
        ("/static/save-to-pictures.js", "javascript"),
    ],
)
async def test_static_assets_are_served(path: str, content_type: str) -> None:
    async with _client() as client:
        response = await client.get(path)
    assert response.status_code == 200
    assert content_type in response.headers["content-type"]


async def test_preview_resolves_each_file() -> None:
    copied = datetime(2025, 6, 1, 12, tzinfo=UTC)
    files = [
        (
            "files",
            (
                "camera.jpg",
                jpeg_with_exif(original="2023:04:15 10:15:00", original_offset="+05:30"),
                "image/jpeg",
            ),
        ),
        ("files", ("IMG_20220102_030405.jpg", b"no exif here", "image/jpeg")),
        ("files", ("IMG_1234.jpg", b"no exif here", "image/jpeg")),
    ]
    data = {"last_modified": [_ms(copied)] * 3, "timezone": "America/Chicago"}
    async with _client() as client:
        response = await _post(client, files=files, data=data)

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["timezone"] == "America/Chicago"
    camera, named, plain = body["images"]

    assert camera["folder"] == "2023/Apr"
    assert camera["has_exif_date"] is True
    assert camera["confidence"] == "high"
    assert camera["taken_at"] == "2023-04-15T10:15:00+05:30"
    assert camera["zone_assumed"] is False
    assert len(camera["evidence"]) == 2

    assert named["folder"] == "2022/Jan"
    assert named["has_exif_date"] is False
    assert named["source"] == "Date in filename"
    assert named["zone_assumed"] is True

    assert plain["folder"] == "2025/Jun"
    assert plain["confidence"] == "low"

    assert body["folders"] == {"2022/Jan": 1, "2023/Apr": 1, "2025/Jun": 1}
    assert list(body["folders"]) == ["2022/Jan", "2023/Apr", "2025/Jun"]


async def test_file_without_any_date_is_unsorted() -> None:
    files = [("files", ("IMG_1234.jpg", b"x", "image/jpeg"))]
    async with _client() as client:
        response = await _post(client, files=files)
    image = response.json()["images"][0]
    assert image["folder"] is None
    assert image["confidence"] is None


async def test_rejects_unknown_time_zone() -> None:
    files = [("files", ("a.jpg", b"x", "image/jpeg"))]
    async with _client() as client:
        response = await _post(client, files=files, data={"timezone": "Mars/Olympus"})
    assert response.status_code == 422


async def test_rejects_mismatched_last_modified() -> None:
    files = [("files", ("a.jpg", b"x", "image/jpeg")), ("files", ("b.jpg", b"x", "image/jpeg"))]
    async with _client() as client:
        response = await _post(client, files=files, data={"last_modified": ["1"]})
    assert response.status_code == 422


async def test_too_many_files() -> None:
    files = [("files", (f"{i}.jpg", b"x", "image/jpeg")) for i in range(3)]
    async with _client(Settings(max_upload_files=2)) as client:
        response = await _post(client, files=files)
    assert response.status_code == 413


async def test_oversized_file_is_skipped_not_fatal() -> None:
    files = [
        ("files", ("big.jpg", b"x" * 20, "image/jpeg")),
        ("files", ("2023-01-05.jpg", b"x", "image/jpeg")),
    ]
    async with _client(Settings(max_upload_bytes=10)) as client:
        response = await _post(client, files=files)
    big, small = response.json()["images"]
    assert big["error"] is not None
    assert big["folder"] is None
    assert small["folder"] == "2023/Jan"


def test_settings_reject_unknown_zone() -> None:
    with pytest.raises(ValueError, match="Unknown time zone"):
        Settings(default_timezone="Not/AZone")
