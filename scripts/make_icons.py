"""Rasterize the Big Dog favicon geometry (public/favicon.svg) to touch-icon
PNGs, stdlib only. The glyph is three flat polygons (crown, crown band, bone),
so exact coverage comes from 4x4 subpixel sampling — no SVG renderer needed.

Apple touch icons must be opaque (iOS floods transparency with black and
rounds corners itself), so these carry the board field the SVG favicon
deliberately dropped.
"""
import struct, sys, zlib

BG = (0x0C, 0x0F, 0x13)
ACC = (0xF5, 0xC5, 0x18)
# The favicon fills its 24-unit box because a tab draws it at 16px. A
# home-screen icon gets its corners rounded by the OS, so the glyph is drawn
# smaller about the centre to keep clear of them.
SCALE = 0.86

# THE CROWN AND BONE (Max, 2026-12-29) — the same three polygons as
# public/favicon.svg, already centred in the box. Change both together.
CROWN = [(3.5, 10.1), (3.5, 4), (7.8, 8.4), (12, 2.8), (16.2, 8.4),
         (20.5, 4), (20.5, 10.1)]
BAND = [(3.5, 11.1), (20.5, 11.1), (20.5, 12.8), (3.5, 12.8)]
BONE = [(4, 15), (7.2, 15), (7.2, 16.9), (16.8, 16.9), (16.8, 15), (20, 15),
        (20, 17.5), (18.8, 17.5), (18.8, 18.7), (20, 18.7), (20, 21.2),
        (16.8, 21.2), (16.8, 19.3), (7.2, 19.3), (7.2, 21.2), (4, 21.2),
        (4, 18.7), (5.2, 18.7), (5.2, 17.5), (4, 17.5)]
SHAPES = (CROWN, BAND, BONE)


def in_poly(pts, x, y):
    inside = False
    for i in range(len(pts)):
        (x1, y1), (x2, y2) = pts[i], pts[(i + 1) % len(pts)]
        if (y1 > y) != (y2 > y) and x < (x2 - x1) * (y - y1) / (y2 - y1) + x1:
            inside = not inside
    return inside


def mark_coverage(x, y):
    """Subpixel test in 24-unit icon space: yellow iff inside the crown, its
    band or the bone, after undoing the icon's shrink about the centre."""
    x, y = 12 + (x - 12) / SCALE, 12 + (y - 12) / SCALE
    return any(in_poly(p, x, y) for p in SHAPES)


def render(size):
    rows, s = [], 24 / size
    sub = [(i + 0.5) / 4 for i in range(4)]
    for py in range(size):
        row = bytearray([0])  # filter byte: None
        for px in range(size):
            hits = sum(mark_coverage((px + sx) * s, (py + sy) * s)
                       for sx in sub for sy in sub)
            a = hits / 16
            row += bytes(round(b * (1 - a) + f * a) for b, f in zip(BG, ACC))
        rows.append(bytes(row))
    return b"".join(rows)


def chunk(typ, data):
    return (struct.pack(">I", len(data)) + typ + data
            + struct.pack(">I", zlib.crc32(typ + data) & 0xFFFFFFFF))


def png(size):
    ihdr = struct.pack(">IIBBBBB", size, size, 8, 2, 0, 0, 0)  # 8-bit RGB
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr)
            + chunk(b"IDAT", zlib.compress(render(size), 9))
            + chunk(b"IEND", b""))


if __name__ == "__main__":
    out = sys.argv[1]
    for name, size in (("apple-touch-icon.png", 180), ("icon-192.png", 192),
                       ("icon-512.png", 512)):
        data = png(size)
        with open(f"{out}/{name}", "wb") as f:
            f.write(data)
        print(name, size, f"{len(data)} bytes")
