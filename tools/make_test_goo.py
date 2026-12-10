"""
Builds a small synthetic Elegoo .goo file with known print problems, so the
checker can be tested without a real slice.

Scene (1600 x 1000 px screen, 0.05 mm pixels, 0.05 mm layers, 200 layers):
  * Part A on a raft: block held up by a dense grid of supports (fine),
    then a 5 mm shelf sticking out at layers 140-149        -> overhang
  * Plate held up by just two thin supports, layers 70-100  -> weak support (+ overhang)
  * Block A's flat underside appears in one layer at 60     -> sudden area increase
  * Floating blob, layers 120-150, nothing under it         -> island
  * Cup (closed bottom, open top) on raft B, layers 21-100  -> suction cup
  * Closed box (floor, walls, lid) on raft B                 -> resin trap
  * Plain cylinder on raft B                                 -> should stay clean

Usage: python make_test_goo.py out.goo
"""
import struct
import sys
import numpy as np

W, H, N = 1600, 1000, 200
PX = 0.05
LH = 0.05


def layer_image(L):
    img = np.zeros((H, W), dtype=bool)
    yy, xx = np.ogrid[:H, :W]

    def rect(x0, y0, x1, y1):
        img[y0:y1, x0:x1] = True

    def disk(cx, cy, r):
        img[(xx - cx) ** 2 + (yy - cy) ** 2 <= r * r] = True

    def ring(cx, cy, r, w):
        d = (xx - cx) ** 2 + (yy - cy) ** 2
        img[(d <= r * r) & (d >= (r - w) ** 2)] = True

    # ---- raft A + dense supports + block A + shelf
    if L <= 7:
        rect(100, 100, 700, 500)
    if 8 <= L <= 59:
        tip = L >= 56
        for gx in range(150, 451, 30):
            for gy in range(150, 451, 30):
                s = 2 if tip else 3
                rect(gx - s, gy - s, gx + s, gy + s)
    if 60 <= L <= 149:
        rect(140, 140, 460, 460)
    if 140 <= L <= 149:
        rect(460, 140, 560, 300)            # 5 mm shelf with nothing under it

    # ---- weakly supported plate
    if 8 <= L <= 69:
        rect(578, 198, 582, 202)
        rect(638, 198, 642, 202)
    if 70 <= L <= 100:
        rect(520, 120, 690, 300)

    # ---- floating island
    if 120 <= L <= 150:
        s = 5 + (L - 120)
        rect(930 - s, 230 - s, 930 + s, 230 + s)

    # ---- raft B
    if L <= 7:
        rect(800, 500, 1500, 950)
    # cup: solid disk then open ring
    if 8 <= L <= 20:
        disk(950, 730, 80)
    if 21 <= L <= 100:
        ring(950, 730, 80, 8)
    # trap: floor, walls, lid
    if 8 <= L <= 20 or 81 <= L <= 95:
        rect(1150, 600, 1400, 850)
    if 21 <= L <= 80:
        rect(1150, 600, 1400, 610); rect(1150, 840, 1400, 850)
        rect(1150, 600, 1160, 850); rect(1390, 600, 1400, 850)
    # clean cylinder
    if 8 <= L <= 199:
        disk(960, 880, 50)
    return img


def enc_len(t, color, n):
    """Chunk types 00 / 01 / 11 with run length n."""
    out = bytearray()
    nib = n & 15
    if n < 16:
        lt, extra = 0, []
    elif n < (1 << 12):
        lt, extra = 1, [(n >> 4) & 0xFF]
    elif n < (1 << 20):
        lt, extra = 2, [(n >> 12) & 0xFF, (n >> 4) & 0xFF]
    else:
        lt, extra = 3, [(n >> 20) & 0xFF, (n >> 12) & 0xFF, (n >> 4) & 0xFF]
    out.append((t << 6) | (lt << 4) | nib)
    if t == 1:
        out.append(color)
    out += bytes(extra)
    return out


def encode_layer(img):
    """Encode as (color, length) runs. Each solid run is preceded by two
    sub-threshold anti-aliasing pixels (100, then +3 via a diff chunk) so the
    grey (01) and difference (10) chunk types get exercised too."""
    runs = []  # (color, length)

    def add(c, n):
        if n <= 0:
            return
        if runs and runs[-1][0] == c and c in (0, 255):
            runs[-1] = (c, runs[-1][1] + n)
        else:
            runs.append((c, n))

    flat = img.reshape(-1)
    d = np.diff(np.concatenate(([0], flat.astype(np.int8), [0])))
    starts = np.flatnonzero(d == 1)
    ends = np.flatnonzero(d == -1)
    p = 0
    for s, e in zip(starts, ends):
        gap = s - p
        if gap >= 4:
            add(0, gap - 2)
            add(100, 1)
            add(103, 1)
        else:
            add(0, gap)
        add(255, e - s)
        p = e
    add(0, W * H - p)

    body = bytearray()
    prev = 0
    for c, n in runs:
        if c == 0:
            body += enc_len(0, 0, n)
        elif c == 255:
            body += enc_len(3, 255, n)
        elif prev not in (0, 255) and 0 < c - prev <= 15 and n == 1:
            body.append((0b10 << 6) | (0b00 << 4) | (c - prev))
        else:
            body += enc_len(1, c, n)
        prev = c
    chk = (~sum(body)) & 0xFF
    return bytes([0x55]) + bytes(body) + bytes([chk])


def fixed(s, n):
    b = s.encode('ascii')[: n - 1]
    return b + bytes(n - len(b))


def main(path):
    magic = bytes([0x07, 0, 0, 0, 0x44, 0x4C, 0x50, 0])
    hdr = bytearray()
    hdr += b'V3.0' + magic
    hdr += fixed('ResinHelperTest', 32) + fixed('1.0', 24) + fixed('2026-12-09 16:30:00', 24)
    hdr += fixed('Synthetic Printer', 32) + fixed('MSLA', 32) + fixed('Test profile', 32)
    hdr += struct.pack('>HHH', 4, 0, 0)
    hdr += bytes(116 * 116 * 2) + b'\r\n' + bytes(290 * 290 * 2) + b'\r\n'
    hdr += struct.pack('>IHH??', N, W, H, False, False)
    hdr += struct.pack('>5f', W * PX, H * PX, 200.0, LH, 2.5)
    hdr += struct.pack('>B', 0)
    hdr += struct.pack('>7f', 0, 0, 0, 0, 0, 0, 0)
    hdr += struct.pack('>fI', 30.0, 5)
    hdr += struct.pack('>8f', 5, 60, 5, 120, 5, 150, 5, 150)
    hdr += struct.pack('>8f', 0, 0, 0, 0, 0, 0, 0, 0)
    hdr += struct.pack('>HH?', 255, 255, False)
    hdr += struct.pack('>I3f', 3600, 12.0, 14.0, 0.5)
    hdr += fixed('$', 8)
    layer_def_addr_pos = len(hdr)
    hdr += struct.pack('>I', 0)
    hdr += struct.pack('>BH', 1, 0)
    struct.pack_into('>I', hdr, layer_def_addr_pos, len(hdr))

    out = bytearray(hdr)
    for L in range(N):
        data = encode_layer(layer_image(L))
        ld = struct.pack('>Hff', 0, 0.0, (L + 1) * LH)
        ld += struct.pack('>5f', 30.0 if L < 5 else 2.5, 0, 0, 0, 0)
        ld += struct.pack('>8f', 5, 120, 0, 0, 5, 150, 0, 0)
        ld += struct.pack('>H', 255) + b'\r\n' + struct.pack('>I', len(data))
        assert len(ld) == 70
        out += ld + data + b'\r\n'
    out += bytes(3) + magic
    with open(path, 'wb') as f:
        f.write(out)
    print('wrote', path, len(out), 'bytes; header', len(hdr))


if __name__ == '__main__':
    main(sys.argv[1] if len(sys.argv) > 1 else 'test.goo')
