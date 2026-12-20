#!/usr/bin/env python3
"""Sync ~/ChromePlugins/x-translator/theme.css and icons from the active Omarchy theme."""

from __future__ import annotations

import math
import re
import struct
import subprocess
import zlib
from pathlib import Path

EXT_DIR = Path(__file__).resolve().parent
THEME_DIR = Path.home() / ".local" / "state" / "omarchy" / "current" / "theme"
COLORS_TOML = THEME_DIR / "colors.toml"


def parse_hex(value: str, fallback: str) -> str:
    s = str(value or "").strip().strip('"').strip("'")
    if re.fullmatch(r"#[0-9a-fA-F]{6}", s):
        return s.lower()
    return fallback


def hex_to_rgb(h: str) -> tuple[int, int, int]:
    h = h.lstrip("#")
    return int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16)


def rgba(h: str, alpha: float) -> str:
    r, g, b = hex_to_rgb(h)
    return f"rgba({r}, {g}, {b}, {alpha:.2f})"


def read_colors() -> dict[str, str]:
    colors = {
        "mode": "dark",
        "background": "#101315",
        "lighter_background": "#1a1f24",
        "dark_background": "#0c0f11",
        "foreground": "#cacccc",
        "dark_foreground": "#707880",
        "accent": "#56949f",
        "red": "#b4637a",
        "green": "#286983",
        "yellow": "#ea9d34",
    }
    if not COLORS_TOML.is_file():
        return colors
    for raw in COLORS_TOML.read_text(encoding="utf-8", errors="replace").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        k = k.strip()
        v = v.strip().strip('"').strip("'")
        if k == "mode" and v in ("light", "dark"):
            colors["mode"] = v
        elif k in colors:
            colors[k] = parse_hex(v, colors[k])
    return colors


def read_rounding() -> int:
    try:
        out = subprocess.run(
            ["hyprctl", "getoption", "decoration:rounding"],
            capture_output=True,
            text=True,
            timeout=2,
            check=False,
        ).stdout
        m = re.search(r"int:\s*(\d+)", out)
        if m:
            return max(0, min(16, int(m.group(1))))
    except Exception:
        pass
    return 0


def read_mono_font() -> str:
    try:
        out = subprocess.run(
            ["fc-match", "-f", "%{family}", "monospace"],
            capture_output=True,
            text=True,
            timeout=2,
            check=False,
        ).stdout.strip()
        if out:
            return out.split(",")[0].strip()
    except Exception:
        pass
    return "monospace"


def write_icon_png(path: Path, size: int, bg_hex: str, accent_hex: str, fg_hex: str, radius_px: int) -> None:
    bg_rgb = hex_to_rgb(bg_hex)
    ac_rgb = hex_to_rgb(accent_hex)
    fg_rgb = hex_to_rgb(fg_hex)
    radius = (size * 0.18) if radius_px > 0 else 0.0
    border = max(1, round(size * 0.08))

    rows = []
    for y in range(size):
        row = bytearray([0])
        for x in range(size):
            if radius > 0:
                dx = max(abs(x + 0.5 - size / 2) - (size / 2 - radius), 0.0)
                dy = max(abs(y + 0.5 - size / 2) - (size / 2 - radius), 0.0)
                dist = math.hypot(dx, dy) - radius
                alpha = max(0.0, min(1.0, 0.5 - dist))
            else:
                alpha = 1.0
            if alpha <= 0.0:
                row.extend((0, 0, 0, 0))
                continue

            on_border = (
                x < border or x >= size - border or y < border or y >= size - border
            )
            r, g, b = ac_rgb if on_border else bg_rgb

            # Crisp geometric X mark in foreground/accent
            nx = (x + 0.5 - size / 2) / (size * 0.27)
            ny = (y + 0.5 - size / 2) / (size * 0.27)
            in_bounds = abs(nx) <= 1.02 and abs(ny) <= 1.02
            d1 = abs(nx - ny) / math.sqrt(2)
            d2 = abs(nx + ny) / math.sqrt(2)
            if in_bounds and (d1 < 0.23 or d2 < 0.23):
                r, g, b = fg_rgb

            row.extend((r, g, b, int(round(alpha * 255))))
        rows.append(bytes(row))

    def chunk(ctype: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(ctype + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + ctype + data + struct.pack(">I", crc)

    ihdr = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)
    idat = zlib.compress(b"".join(rows), 9)
    png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", idat) + chunk(b"IEND", b"")
    path.write_bytes(png)


def main() -> int:
    c = read_colors()
    rounding = read_rounding()
    font = read_mono_font()
    fg = c["foreground"]
    accent = c["accent"]

    css = f"""/* Auto-generated from active Omarchy theme ({c['mode']}) by sync-omarchy-theme.py */
:root {{
  --om-mode: {c['mode']};
  --om-bg: {c['background']};
  --om-bg-alt: {c['lighter_background']};
  --om-bg-subtle: {c['dark_background']};
  --om-fg: {fg};
  --om-fg-muted: {c['dark_foreground']};
  --om-accent: {accent};
  --om-urgent: {c['red']};
  --om-green: {c['green']};
  --om-yellow: {c['yellow']};

  --om-fill-normal: {rgba(fg, 0.04)};
  --om-fill-hover: {rgba(fg, 0.08)};
  --om-fill-selected: {rgba(fg, 0.18)};
  --om-fill-pressed: {rgba(fg, 0.22)};
  --om-fill-accent-soft: {rgba(accent, 0.14)};
  --om-fill-urgent-soft: {rgba(c['red'], 0.10)};

  --om-border-normal: {rgba(fg, 0.40)};
  --om-border-hover: {rgba(fg, 0.25)};
  --om-border-subtle: {rgba(fg, 0.18)};
  --om-border-popup: {accent};

  --om-radius: {rounding}px;
  --om-font-mono: "{font}", "JetBrainsMono Nerd Font", monospace;
}}
"""
    (EXT_DIR / "theme.css").write_text(css, encoding="utf-8")

    icons_dir = EXT_DIR / "icons"
    icons_dir.mkdir(parents=True, exist_ok=True)
    for sz in (16, 48, 128):
        write_icon_png(icons_dir / f"icon{sz}.png", sz, c["background"], accent, fg, rounding)

    print(f"Synced Omarchy theme: mode={c['mode']} bg={c['background']} fg={fg} accent={accent} radius={rounding}px font={font}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
