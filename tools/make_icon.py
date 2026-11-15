"""Draw the LocalStudio application icon.

An original, deliberately simple mark: a document sheet with a folded
corner on a rounded blue tile, with a small shield badge.  Writes
``app/build/icon.png`` (512 px, used by the packager) and
``app/src/renderer/icon.png`` (256 px, used for the window).

Run with ``uv run python tools/make_icon.py``.
"""

from __future__ import annotations

from pathlib import Path

from PIL import Image, ImageDraw

APP = Path(__file__).resolve().parent.parent / "app"
SCALE = 4  # draw large, then downsample for smooth edges
SIZE = 512 * SCALE

BLUE = (31, 95, 191, 255)
DEEP = (20, 62, 130, 255)
PAPER = (255, 255, 255, 255)
FOLD = (201, 216, 240, 255)
LINE = (169, 190, 226, 255)
GREEN = (36, 138, 84, 255)


def _p(value: float) -> int:
    """Convert a coordinate on a 512-unit canvas to pixels."""
    return round(value * SCALE)


def draw_icon() -> Image.Image:
    """Return the icon as a 512x512 RGBA image."""
    image = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
    draw = ImageDraw.Draw(image)
    draw.rounded_rectangle(
        (_p(24), _p(24), _p(488), _p(488)), radius=_p(104), fill=BLUE
    )
    draw.rounded_rectangle(
        (_p(24), _p(300), _p(488), _p(488)), radius=_p(104), fill=DEEP
    )
    draw.rectangle((_p(24), _p(300), _p(488), _p(384)), fill=BLUE)

    # Sheet with a folded top-right corner.
    left, top, right, bottom, fold = 150, 96, 362, 400, 70
    draw.polygon(
        [
            (_p(left), _p(top)),
            (_p(right - fold), _p(top)),
            (_p(right), _p(top + fold)),
            (_p(right), _p(bottom)),
            (_p(left), _p(bottom)),
        ],
        fill=PAPER,
    )
    draw.polygon(
        [
            (_p(right - fold), _p(top)),
            (_p(right), _p(top + fold)),
            (_p(right - fold), _p(top + fold)),
        ],
        fill=FOLD,
    )
    for row, width in enumerate((150, 150, 110, 150, 84)):
        y = 196 + row * 38
        draw.rounded_rectangle(
            (_p(left + 30), _p(y), _p(left + 30 + width), _p(y + 14)),
            radius=_p(7),
            fill=LINE,
        )

    # Shield badge: the document is contained.
    cx, cy, half = 356, 372, 62
    draw.polygon(
        [
            (_p(cx - half), _p(cy - half * 0.8)),
            (_p(cx), _p(cy - half * 1.05)),
            (_p(cx + half), _p(cy - half * 0.8)),
            (_p(cx + half * 0.92), _p(cy + half * 0.25)),
            (_p(cx), _p(cy + half * 1.1)),
            (_p(cx - half * 0.92), _p(cy + half * 0.25)),
        ],
        fill=PAPER,
    )
    inner = half - 12
    draw.polygon(
        [
            (_p(cx - inner), _p(cy - inner * 0.8)),
            (_p(cx), _p(cy - inner * 1.05)),
            (_p(cx + inner), _p(cy - inner * 0.8)),
            (_p(cx + inner * 0.92), _p(cy + inner * 0.25)),
            (_p(cx), _p(cy + inner * 1.1)),
            (_p(cx - inner * 0.92), _p(cy + inner * 0.25)),
        ],
        fill=GREEN,
    )
    draw.line(
        [
            (_p(cx - 24), _p(cy - 2)),
            (_p(cx - 6), _p(cy + 18)),
            (_p(cx + 26), _p(cy - 22)),
        ],
        fill=PAPER,
        width=_p(12),
        joint="curve",
    )
    return image.resize((512, 512), Image.LANCZOS)


def main() -> None:
    """Write the icon files."""
    icon = draw_icon()
    (APP / "build").mkdir(exist_ok=True)
    icon.save(APP / "build" / "icon.png")
    icon.resize((256, 256), Image.LANCZOS).save(
        APP / "src" / "renderer" / "icon.png"
    )
    print("wrote app/build/icon.png and app/src/renderer/icon.png")


if __name__ == "__main__":
    main()
