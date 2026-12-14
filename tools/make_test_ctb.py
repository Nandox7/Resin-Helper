"""
Writes the same synthetic test print as make_test_goo.py, but as an unencrypted
Chitubox .ctb (version 3), so both readers can be checked against each other.

Usage: python make_test_ctb.py out.ctb
"""
import struct
import sys
import numpy as np
import make_test_goo as g

CTB_MAGIC = 0x12FD0086


def rle7(img):
    flat = img.reshape(-1)
    d = np.diff(np.concatenate(([0], flat.astype(np.int8), [0])))
    starts, ends = np.flatnonzero(d == 1), np.flatnonzero(d == -1)
    runs = []

    def add(c, n):
        if n <= 0:
            return
        if runs and runs[-1][0] == c and c in (0, 255):
            runs[-1] = (c, runs[-1][1] + n)
        else:
            runs.append((c, n))

    p = 0
    for s, e in zip(starts, ends):
        gap = s - p
        if gap >= 4:  # same sub-threshold anti-aliasing pixels as the .goo test file
            add(0, gap - 2); add(100, 1); add(103, 1)
        else:
            add(0, gap)
        add(255, e - s)
        p = e
    add(0, g.W * g.H - p)

    out = bytearray()
    for c, n in runs:
        v7 = c >> 1
        while n > 0:
            k = min(n, (1 << 28) - 1)
            if k == 1:
                out.append(v7)
            else:
                out.append(v7 | 0x80)
                if k < 0x80:
                    out.append(k)
                elif k < 0x4000:
                    out += bytes([0x80 | (k >> 8), k & 0xFF])
                elif k < 0x200000:
                    out += bytes([0xC0 | (k >> 16), (k >> 8) & 0xFF, k & 0xFF])
                else:
                    out += bytes([0xE0 | (k >> 24), (k >> 16) & 0xFF, (k >> 8) & 0xFF, k & 0xFF])
            n -= k
    return bytes(out)


def main(path):
    W, H, N, PX, LH = g.W, g.H, g.N, g.PX, g.LH
    name = b'Synthetic CTB Printer'
    hdr_size, pp_size, si_size = 112, 60, 76
    pp_off = hdr_size
    si_off = pp_off + pp_size
    name_off = si_off + si_size
    table_off = name_off + len(name)
    data_start = table_off + N * 36

    layers = [rle7(g.layer_image(L)) for L in range(N)]
    table = bytearray()
    blobs = bytearray()
    pos = data_start
    for L, data in enumerate(layers):
        z, exp = (L + 1) * LH, (30.0 if L < 5 else 2.5)
        addr = pos + 84
        ld = struct.pack('<fffIIIIII', z, exp, 0.0, addr, len(data), 0, 84, 0, 0)
        ex = ld + struct.pack('<I', 84 + len(data)) + struct.pack('<11f', 5.0, 120.0, 0, 0, 150.0, 0, 0, 0, 0, 0, 255.0)
        assert len(ex) == 84
        table += ld
        blobs += ex + data
        pos += 84 + len(data)

    hdr = struct.pack('<II3fIIfffffI', CTB_MAGIC, 3, W * PX, H * PX, 200.0, 0, 0, N * LH, LH, 2.5, 30.0, 0.0, 5)
    hdr += struct.pack('<II', W, H)
    hdr += struct.pack('<IIII', 0, table_off, N, 0)          # previews (none), layer table, count, small preview
    hdr += struct.pack('<III', 3600, 0, pp_off)               # print time, projector, print params offset
    hdr += struct.pack('<II', pp_size, 1)                     # print params size, AA level
    hdr += struct.pack('<HH', 255, 255)                       # PWM, bottom PWM
    hdr += struct.pack('<III', 0, si_off, si_size)            # encryption key 0 = plain layers
    assert len(hdr) == hdr_size, len(hdr)
    pp = struct.pack('<10fI4I', 5.0, 60.0, 5.0, 120.0, 150.0, 12.0, 14.0, 0.5, 0.0, 0.0, 5, 0, 0, 0, 0)
    assert len(pp) == pp_size, len(pp)
    si = struct.pack('<7f', 0, 0, 0, 0, 0, 0, 0)
    si += struct.pack('<II', name_off, len(name))
    si += struct.pack('<BHB', 7, 0, 0)
    si += struct.pack('<III', 0, 4, 0x01090000)
    si += struct.pack('<ff', 0, 0)
    si += struct.pack('<IIII', 0, 0, 0, 0)
    assert len(si) == si_size, len(si)
    out = hdr + pp + si + name + table + blobs
    with open(path, 'wb') as f:
        f.write(out)
    print('wrote', path, len(out), 'bytes')


if __name__ == '__main__':
    main(sys.argv[1] if len(sys.argv) > 1 else 'test.ctb')
