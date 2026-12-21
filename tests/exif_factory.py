"""Build tiny JPEG files carrying EXIF date tags, for tests."""

import struct

_ASCII = 2
_LONG = 4


def _ifd(entries: list[tuple[int, int, bytes]], start: int) -> bytes:
    """Encode one big-endian IFD at offset ``start``; values over 4 bytes follow it."""
    entries = sorted(entries)
    data_offset = start + 2 + 12 * len(entries) + 4
    head = struct.pack(">H", len(entries))
    tail = b""
    for tag, typ, value in entries:
        count = len(value) if typ == _ASCII else 1
        if len(value) <= 4:
            field = value.ljust(4, b"\x00")
        else:
            field = struct.pack(">I", data_offset + len(tail))
            tail += value + (b"\x00" if len(value) % 2 else b"")
        head += struct.pack(">HHI", tag, typ, count) + field
    return head + struct.pack(">I", 0) + tail


def jpeg_with_exif(
    *,
    original: str | None = None,
    original_offset: str | None = None,
    digitized: str | None = None,
    image_datetime: str | None = None,
) -> bytes:
    """A minimal JPEG whose EXIF holds the given ``YYYY:MM:DD HH:MM:SS`` values."""

    def ascii_value(text: str) -> bytes:
        return text.encode() + b"\x00"

    exif_entries: list[tuple[int, int, bytes]] = []
    if original is not None:
        exif_entries.append((0x9003, _ASCII, ascii_value(original)))
    if original_offset is not None:
        exif_entries.append((0x9011, _ASCII, ascii_value(original_offset)))
    if digitized is not None:
        exif_entries.append((0x9004, _ASCII, ascii_value(digitized)))

    ifd0_entries: list[tuple[int, int, bytes]] = []
    if image_datetime is not None:
        ifd0_entries.append((0x0132, _ASCII, ascii_value(image_datetime)))
    # ExifOffset placeholder; patched once IFD0's size is known.
    ifd0_entries.append((0x8769, _LONG, struct.pack(">I", 0)))

    ifd0 = _ifd(ifd0_entries, 8)
    exif_start = 8 + len(ifd0)
    ifd0_entries[-1] = (0x8769, _LONG, struct.pack(">I", exif_start))
    ifd0 = _ifd(ifd0_entries, 8)
    tiff = b"MM\x00\x2a" + struct.pack(">I", 8) + ifd0 + _ifd(exif_entries, exif_start)

    app1 = b"Exif\x00\x00" + tiff
    return b"\xff\xd8" + b"\xff\xe1" + struct.pack(">H", len(app1) + 2) + app1 + b"\xff\xd9"
