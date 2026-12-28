"""Draw the Meridian 24 window icon.

The shell sets this on the native window, so the taskbar and title bar show the
app rather than a Python script. Written by hand because the project has no
imaging dependency: a 64x64 icon is small enough to rasterise with plain maths
and pack as a BMP-in-ICO.

The mark is the navigation display at a glance: a scope ring, and the
four-point star that means "filed waypoint" on the ND. The colours are the
wordmark's dusk palette (app/ui/static/brand/), so the taskbar icon, the tab
favicon and the bar plate read as one brand.
"""

from __future__ import annotations

import math
import struct
from pathlib import Path

SIZE = 64
OUT = Path(__file__).resolve().parents[2] / "ui" / "static" / "meridian24.ico"

# Dusk sky, corner to corner: lavender at the top left, navy at the bottom
# right, exactly the gradient behind the wordmark.
SKY_TOP = (169, 162, 181)
SKY_MID = (63, 111, 155)
SKY_BOTTOM = (1, 57, 95)
RING = (241, 205, 34)
STAR = (248, 248, 248)
CORE = (255, 255, 255)

# A four-pointed star: long spikes up/down/left/right, short diagonals between.
STAR_SPIKES = [
    (0.0, -1.0),
    (0.22, -0.22),
    (1.0, 0.0),
    (0.22, 0.22),
    (0.0, 1.0),
    (-0.22, 0.22),
    (-1.0, 0.0),
    (-0.22, -0.22),
]


def _inside_polygon(x: float, y: float, points: list[tuple[float, float]]) -> bool:
    inside = False
    j = len(points) - 1
    for i in range(len(points)):
        xi, yi = points[i]
        xj, yj = points[j]
        if (yi > y) != (yj > y):
            if x < (xj - xi) * (y - yi) / (yj - yi) + xi:
                inside = not inside
        j = i
    return inside


def _sky(x: float, y: float) -> tuple[int, int, int]:
    """The three-stop dusk gradient, sampled by distance along the diagonal."""
    t = (x / SIZE + y / SIZE) / 2
    if t < 0.5:
        a, b, k = SKY_TOP, SKY_MID, t / 0.5
    else:
        a, b, k = SKY_MID, SKY_BOTTOM, (t - 0.5) / 0.5
    return tuple(round(a[i] + (b[i] - a[i]) * k) for i in range(3))


def _pixel(x: float, y: float) -> tuple[int, int, int, int]:
    """Colour and coverage for one pixel, sampled at the pixel centre."""
    cx = cy = (SIZE - 1) / 2
    dx, dy = x - cx, y - cy
    radius = math.hypot(dx, dy)

    # Scope ring: a 2px circle just inside the edge.
    if abs(radius - (SIZE / 2 - 4)) <= 1.1:
        return (*RING, 255)

    star = [(sx * 22, sy * 22) for sx, sy in STAR_SPIKES]
    if radius <= 4.2:
        return (*CORE, 255)
    if _inside_polygon(dx, dy, star):
        return (*STAR, 255)
    return (*_sky(x, y), 255)


def build() -> bytes:
    pixels = bytearray()
    for row in range(SIZE):  # ICO rows are bottom-up
        y = SIZE - 1 - row
        for col in range(SIZE):
            r, g, b, a = _pixel(col + 0.5, y + 0.5)
            pixels += bytes((b, g, r, a))

    # 1bpp AND mask: fully transparent pixels only. Ours are all opaque.
    mask_row = (SIZE + 31) // 32 * 4
    mask = bytes(mask_row * SIZE)

    header = struct.pack(
        "<IiiHHIIiiII",
        40,  # BITMAPINFOHEADER
        SIZE,
        SIZE * 2,  # height covers XOR + AND
        1,
        32,
        0,
        len(pixels) + len(mask),
        0,
        0,
        0,
        0,
    )
    image = header + bytes(pixels) + mask
    directory = struct.pack("<HHH", 0, 1, 1)
    entry = struct.pack(
        "<BBBBHHII",
        SIZE if SIZE < 256 else 0,
        SIZE if SIZE < 256 else 0,
        0,
        0,
        1,
        32,
        len(image),
        len(directory) + 16,
    )
    return directory + entry + image


if __name__ == "__main__":
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_bytes(build())
    print(f"{OUT} ({OUT.stat().st_size} bytes)")
