"""Render the distribution icon from the shared SVG."""

from pathlib import Path
from struct import pack

from PySide6.QtCore import QByteArray, QBuffer, QIODevice, QRectF
from PySide6.QtGui import QImage, QPainter
from PySide6.QtSvg import QSvgRenderer


SIZES = (16, 32, 48, 64, 128, 256)


def render(renderer, size):
    image = QImage(size, size, QImage.Format.Format_ARGB32)
    image.fill(0)
    painter = QPainter(image)
    renderer.render(painter, QRectF(0, 0, size, size))
    painter.end()
    return image


def png(image):
    encoded = QByteArray()
    buffer = QBuffer(encoded)
    if not buffer.open(QIODevice.OpenModeFlag.WriteOnly) or not image.save(buffer, "PNG"):
        raise RuntimeError("Could not encode the application icon as PNG")
    buffer.close()
    return bytes(encoded)


def bitmap(image):
    size = image.width()
    pixels = image.constBits()
    stride = image.bytesPerLine()
    rows = b"".join(pixels[y * stride:(y + 1) * stride] for y in reversed(range(size)))
    mask = bytes(((size + 31) // 32) * 4 * size)
    header = pack("<IiiHHIIiiII", 40, size, size * 2, 1, 32, 0, len(rows), 0, 0, 0, 0)
    return header + rows + mask


def build_icon(source: Path, output: Path, windows: bool) -> Path:
    renderer = QSvgRenderer(str(source))
    if not renderer.isValid():
        raise RuntimeError(f"Invalid application icon SVG: {source}")

    output.mkdir(parents=True, exist_ok=True)
    if not windows:
        icon = output / "nrclipbuilder.png"
        icon.write_bytes(png(render(renderer, 256)))
        return icon

    entries = []
    frames = []
    offset = 6 + 16 * len(SIZES)
    for size in SIZES:
        image = render(renderer, size)
        frame = png(image) if size == 256 else bitmap(image)
        entries.append(pack("<BBBBHHII", size % 256, size % 256, 0, 0, 1, 32, len(frame), offset))
        frames.append(frame)
        offset += len(frame)

    icon = output / "nrclipbuilder.ico"
    icon.write_bytes(pack("<HHH", 0, 1, len(SIZES)) + b"".join(entries) + b"".join(frames))
    return icon
