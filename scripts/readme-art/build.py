# /// script
# requires-python = ">=3.11"
# dependencies = ["uharfbuzz==0.50.0", "fonttools==4.60.0"]
# ///
"""Draw the README figures in docs/assets/.

    uv run scripts/readme-art/build.py

Green marks a worker.
Each figure has its own dark background, so it reads the same on every GitHub theme.
Text is drawn as outlines, because GitHub does not load fonts inside an SVG image.
"""

from html import escape
from pathlib import Path

import uharfbuzz as hb
from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen

HERE = Path(__file__).resolve().parent
OUT = HERE.parents[1] / "docs" / "assets"

COLORS = dict(ground="#151b23", ink="#f0f6fc", soft="#9198a1", rim="#3d444d", fill="#212830", green="#4cc38a", sent="#3d444d", link="#4493f8")
PAD = 32

FACE = hb.Face(hb.Blob.from_file_path(str(HERE / "Figtree.ttf")))
FONTS = {}


def num(value):
    return f"{value:.1f}".rstrip("0").rstrip(".")


def font(weight):
    if weight not in FONTS:
        FONTS[weight] = hb.Font(FACE)
        FONTS[weight].set_variations({"wght": weight})
    return FONTS[weight]


def shape(words, weight):
    buffer = hb.Buffer()
    buffer.add_str(words)
    buffer.guess_segment_properties()
    hb.shape(font(weight), buffer)
    return list(zip(buffer.glyph_infos, buffer.glyph_positions))


def width(words, size, weight=500):
    return sum(p.x_advance for _, p in shape(words, weight)) * size / FACE.upem


def text(x, y, words, size, fill, weight=500, anchor="start"):
    x -= {"start": 0, "middle": 0.5, "end": 1}[anchor] * width(words, size, weight)
    scale = size / FACE.upem
    pen = SVGPathPen(None, ntos=num)
    for info, place in shape(words, weight):
        move = (scale, 0, 0, -scale, x + place.x_offset * scale, y - place.y_offset * scale)
        font(weight).draw_glyph_with_pen(info.codepoint, TransformPen(pen, move))
        x += place.x_advance * scale
    return f'<path fill="{fill}" d="{pen.getCommands()}"/>'


def sheet(name, w, h, label, body):
    full_w, full_h = w + 2 * PAD, h + 2 * PAD
    ground = box(0.5 - PAD, 0.5 - PAD, full_w - 1, full_h - 1, COLORS["ground"], COLORS["rim"], 12)
    (OUT / name).write_text(
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{-PAD} {-PAD} {full_w} {full_h}" width="{full_w}" height="{full_h}" role="img" '
        f'aria-label="{escape(label, quote=True)}"><style>@media (prefers-reduced-motion:no-preference)'
        "{.go{animation:go 1.6s linear infinite}}@keyframes go{to{stroke-dashoffset:var(--p)}}</style>"
        f"{ground}{body}</svg>\n"
    )


def line(d, color, thick=2, extra=""):
    return f'<path d="{d}" fill="none" stroke="{color}" stroke-width="{thick}" stroke-linecap="round" stroke-linejoin="round"{extra}/>'


def running(d, color, thick, dash, gap):
    return line(d, color, thick, f' stroke-dasharray="{dash} {gap}" class="go" style="--p:-{dash + gap}px"')


def box(x, y, w, h, fill, rim, radius=10):
    return f'<rect x="{num(x)}" y="{num(y)}" width="{num(w)}" height="{num(h)}" rx="{radius}" fill="{fill}" stroke="{rim}"/>'


def arrow(x1, y1, x2, y2, color, both=False):
    """A straight arrow, horizontal or vertical."""

    def tip(x, y, toward):
        back = 8 * toward
        if y1 == y2:
            return f"M{x - back},{y - 6}L{x},{y}L{x - back},{y + 6}"
        return f"M{x - 6},{y - back}L{x},{y}L{x + 6},{y - back}"

    way = 1 if (x2 - x1) + (y2 - y1) > 0 else -1
    return line(f"M{x1},{y1}L{x2},{y2}" + tip(x2, y2, way) + (tip(x1, y1, -way) if both else ""), color)


# The wordmark. One pen, round ends, 120 units from baseline to x-height.
LETTERS = (
    "M0,-60a60,60 0 1 0 120,0a60,60 0 1 0 -120,0M120,-214V0"
    "M172,-60a60,60 0 1 0 120,0a60,60 0 1 0 -120,0M292,-120V0"
    "M430,-98C420,-113 404,-120 387,-120C363,-120 346,-108 346,-90C346,-70 364,-65 387,-60"
    "C412,-55 430,-49 430,-31C430,-12 412,0 387,0C366,0 350,-8 342,-24"
    "M482,-214V0M482,-66a54,54 0 0 1 108,0V0"
    "M640,-60H758A60,60 0 1 0 738,-15"
)
LAST_S = (
    "M888,-98C878,-113 862,-120 845,-120C821,-120 804,-108 804,-90C804,-70 822,-65 845,-60"
    "C872,-55 892,-44 892,-16C892,42 780,60 600,64C420,68 180,58 40,74C-36,83 -36,148 40,148"
    "C200,148 540,132 730,132"
)
DASHES = "M832,130H1662"


def wordmark(ink, x, y, scale):
    return (
        f'<g transform="translate({x} {y}) scale({scale})">'
        + line(LETTERS + LAST_S, ink, 32)
        + running(DASHES, ink, 32, 40, 70)
        + "</g>"
    )


def hero(c):
    return wordmark(c["ink"], 28, 158, 0.68), 1200, 274, "Dashes"


LISTING = ["Raspberry Pi 4, 4 GB, with case and charger", "$30, local pickup", "facebook.com/marketplace/item/7302..."]
CHAT = [
    ("You", "9:02", ["can you set up a watcher and lmk if you find a really good deal", "on a raspi? 4 or 5, either is fine"], []),
    ("Dashes", "9:02", ["Yeah, I'll check Facebook, eBay and Craigslist every hour", "and text you when I find something."], []),
    ("You", "9:20", ["also does the new t3 update break anything for me"], []),
    ("Dashes", "9:22", ["Doesn't look like it. I read the release notes and it's mostly bug fixes."], []),
    ("Dashes", "10:03", ["First check is done. Dave posted this 20 minutes ago:"], LISTING),
    ("Dashes", "10:03", ["The other 4 GB ones I saw were $45 to $55, so this is a good price."], []),
    ("You", "10:06", ["oh nice, just messaged them. keep looking in case it's gone"], []),
    ("Dashes", "10:06", ["Will do."], []),
]


def chat(c):
    """Your texts are on the right. A listing is a card inside the text that found it."""
    y, body, spoken = 0, "", []
    for who, time, lines, card in CHAT:
        w = max([width(words, 18) for words in lines] + [width(words, 17) + 32 for words in card]) + 36
        h = 25 * len(lines) + 19 + (102 if card else 0)
        mine = who == "You"
        x = 960 - w if mine else 0
        body += box(x, y, w, h, c["sent"] if mine else c["fill"], c["sent"] if mine else c["rim"], 18)
        body += "".join(text(x + 18, y + 28 + i * 25, words, 18, c["ink"]) for i, words in enumerate(lines))
        if card:
            body += box(x + 18, y + 42, w - 36, 88, c["ground"], c["rim"], 10)
            for i, (size, ink, weight) in enumerate([(17, c["ink"], 600), (16, c["soft"], 500), (16, c["link"], 500)]):
                body += text(x + 34, y + 67 + i * 24, card[i], size, ink, weight)
        body += text(x - 12 if mine else w + 12, y + h / 2 + 5, f"{who}, {time}", 14.5, c["soft"], 500, "end" if mine else "start")
        spoken.append(f"{who}, {time}: {' '.join(lines + card)}")
        y += h + 14
    return body, 960, y - 14, "A text conversation. " + " ".join(spoken)


def parts(c):
    """What runs where. Everything inside the outer box is on your computer."""

    def part(x, y, w, h, name, about, mark=None):
        lines = "".join(text(x + 18, y + 54 + i * 22, item, 15, c["soft"]) for i, item in enumerate(about))
        return box(x, y, w, h, c["fill"], mark or c["rim"]) + text(x + 18, y + 30, name, 18, c["ink"], 600) + lines

    def label(x, y, words):
        return text(x, y, words, 14.5, c["soft"], 500, "middle")

    ink, green = c["soft"], c["green"]
    return (
        box(170, 1, 606, 398, "none", c["rim"], 14)
        + text(190, 32, "Your computer", 15, c["soft"], 600)
        + part(4, 62, 120, 88, "You", ["Telegram or", "a terminal"])
        + part(190, 62, 190, 316, "Dashes", [])
        + "".join(
            text(208, y + 5, words, 15, c["soft"])
            for y, words in [(112, "Saves and sends texts"), (206, "Runs queue and timers"), (334, "Starts containers")]
        )
        + text(520, 50, "T3 Code", 15, c["soft"], 600)
        + part(520, 62, 236, 88, "Main agent", ["Reads your texts and", "hands out tasks"])
        + part(520, 162, 236, 88, "Worker", ["Does one task and reports", "back. Two can run at once"], green)
        + text(520, 278, "Docker", 15, c["soft"], 600)
        + part(520, 290, 236, 88, "Container", ["Runs the worker's commands,", "new for each run"], green)
        + part(836, 290, 120, 88, "Public web", ["Ports 80", "and 443"])
        + arrow(128, 106, 186, 106, ink, True)
        + arrow(384, 106, 516, 106, ink, True)
        + label(450, 96, "messages")
        + arrow(384, 206, 516, 206, green, True)
        + label(450, 196, "task, report")
        + arrow(384, 334, 516, 334, green, True)
        + label(450, 324, "commands")
        + arrow(760, 334, 832, 334, green, True)
        + label(802, 324, "filter")
    ), 960, 400, "What runs where. You text Dashes from Telegram or a terminal. On your computer, Dashes saves messages, runs the timers, sends the texts and starts containers. It passes your messages to the main agent, which runs in T3 Code and hands out the tasks. Each task goes to a worker, a separate agent in T3 Code that does that task and sends back a report. It runs each worker's commands in a new Docker container, which can reach the public web on ports 80 and 443 through a filter."


if __name__ == "__main__":
    OUT.mkdir(parents=True, exist_ok=True)
    for draw in (hero, chat, parts):
        body, w, h, label = draw(COLORS)
        sheet(f"{draw.__name__}.svg", w, h, label, body)
