"""Render the published aggregate snapshot. No database or external assets needed."""

import json
from pathlib import Path

HERE = Path(__file__).resolve().parent
ASSETS = HERE.parent / "docs/assets"
INK, GRAY, GRID = "#162a40", "#52667b", "#d8e1eb"
TEAL, BLUE, ORANGE = "#007465", "#4363b5", "#b44b20"


def text(x, y, label, size=17, color=GRAY, anchor="start", weight=400):
    return (
        f'<text x="{x:g}" y="{y:g}" font-size="{size}" fill="{color}" '
        f'text-anchor="{anchor}" font-weight="{weight}">{label}</text>'
    )


def line(x1, y1, x2, y2, color=GRID, width=1):
    return f'<path d="M{x1:g} {y1:g} L{x2:g} {y2:g}" stroke="{color}" stroke-width="{width}"/>'


def point(x, y, color, radius=4):
    return f'<circle cx="{x:g}" cy="{y:g}" r="{radius}" fill="{color}"/>'


def curve(points, color, width=3):
    coords = " ".join(f"{x:.1f},{y:.1f}" for x, y in points)
    return (
        f'<polyline points="{coords}" fill="none" stroke="{color}" '
        f'stroke-linejoin="round" stroke-width="{width}"/>'
    )


def card(title, subtitle, height, marks):
    return "\n".join(
        [
            f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 900 {height}" role="img">',
            f"<title>{title}</title><desc>{subtitle}</desc>",
            f'<rect width="900" height="{height}" rx="16" fill="#f7f9fc"/>',
            '<g font-family="Arial, Liberation Sans, sans-serif">',
            text(32, 41, title, 25, INK, weight=700),
            text(32, 70, subtitle),
            *marks,
            "</g>",
            "</svg>",
            "",
        ]
    )


def horizon(data):
    bins = data["horizon_100"]
    marks = []
    for value in range(0, 501, 100):
        y = 357 - value / 2
        marks += [line(82, y, 857, y), text(70, y + 6, f"{value}k" if value else "0", 16, anchor="end")]
    for j, (field, name, color) in enumerate([(2, "P95", BLUE), (1, "Median", TEAL)]):
        points = [(82 + (v[0] - 50) * 0.31, 357 - v[field] / 2000) for v in bins]
        marks += [
            line(635 + 100 * j, 34, 660 + 100 * j, 34, color, 4),
            text(668 + 100 * j, 40, name, 17, color, weight=700),
            curve(points, color),
        ]
        marks.extend(point(x, y, color, 3.8) for x, y in points)
    marks += [text(82, 392, "Archive events per bin", 16, INK, weight=700), line(82, 457, 857, 457)]
    peak = max(v[3] for v in bins)
    for end, _, _, edits in bins:
        x = 82 + (end - 50) * 0.31
        marks.append(line(x, 457, x, 457 - 48 * edits / peak, "#657d99", 19))
    marks += [text(70, 415, peak, 16, anchor="end"), text(70, 462, 0, 16, anchor="end")]
    for step in range(0, 2501, 500):
        marks.append(text(82 + step * 0.31, 485, f"{step:,}", 16, anchor="middle"))
    marks.append(text(465, 515, "Successful model steps per session", 17, INK, "middle"))
    return card(
        "Input tokens over 2,500 steps",
        f"GPT-6.3 Astra   /   {data['horizon_sessions']} sessions   /   100 steps per session in each bin",
        535,
        marks,
    )


def reduction(sample):
    marks = []
    for j in range(7):
        x = 145 + j * 116
        marks += [line(x, 100, x, 235), text(x, 260, f"{j * 20}k" if j else "0", 16, anchor="middle")]
    for j, (label, color) in enumerate([("Before", BLUE), ("After", TEAL)]):
        y = 135 + j * 85
        lo, mid, hi = sample[label.lower() + "_quartiles"]
        left, center, right = [145 + v * 116 / 20000 for v in (lo, mid, hi)]
        marks += [
            text(32, y + 6, label, 18, color, weight=700),
            line(left, y, right, y, color, 10),
            point(center, y, "#f7f9fc", 10),
            point(center, y, color, 7),
            text(center, y - 17, f"{mid:,.0f}", 18, INK, "middle", 700),
        ]
    return card(
        "Input tokens before and after a context edit",
        f"{sample['events']} matched pairs   /   Bars show the middle 50% of requests. Dots mark the medians.",
        285,
        marks,
    )


def recovery(data):
    marks = []
    for pct in range(0, 101, 25):
        y = 310 - 2 * pct
        marks += [line(90, y, 850, y), text(76, y + 6, f"{pct}%", 16, anchor="end")]
    points = [(90 + (i + 1) * 38, 310 - 2 * v) for i, v in data["cache_pct"]]
    marks.append(curve(points, TEAL))
    for (i, v), (x, y) in zip(data["cache_pct"], points):
        marks.append(point(x, y, ORANGE if i == 0 else TEAL, 5 if i == 0 else 3.5))
        if i in (-1, 0, 1, 5, 10, 15, 19):
            marks.append(text(x, 336, f"{i:+}" if i else "0", 16, anchor="middle"))
        if i in (0, 1, 19):
            marks.append(
                text(
                    x + 13 if i != 19 else x,
                    y + 24,
                    f"{v:.1f}%",
                    17,
                    ORANGE if i == 0 else TEAL,
                    "end" if i == 19 else "start",
                    700,
                )
            )
    marks.append(
        text(470, 370, "Steps relative to the first request with the edited context (0)", 17, INK, "middle")
    )
    return card(
        "Cache reads after a context edit",
        f"Median share of input tokens   /   {data['windows']} events in {data['sessions']} sessions",
        390,
        marks,
    )


def charts():
    data = json.loads((HERE / "observations.json").read_text())
    return {
        "context-horizon.svg": horizon(data),
        "context-reduction.svg": reduction(data["sample"]),
        "cache-recovery.svg": recovery(data["recovery"]),
    }


if __name__ == "__main__":
    for filename, svg in charts().items():
        (ASSETS / filename).write_text(svg, encoding="utf-8")
