# Makes the JPEG test fixtures in this folder (Pillow 12.2). Run from this folder: python make-fixtures.py
# The image content is a generated pattern; nothing here comes from another source.
from PIL import Image


def rgb(w, h):
    im = Image.new('RGB', (w, h))
    px = im.load()
    for y in range(h):
        for x in range(w):
            px[x, y] = ((x * 255) // max(1, w - 1), (y * 255) // max(1, h - 1), 255 if (x // 4 + y // 4) % 2 else 40)
    return im


def noise(w, h, seed):
    # Deterministic noise over a gradient: many non-zero AC coefficients, so refinement scans carry many
    # correction bits; flat areas give long end-of-band runs.
    im = Image.new('RGB', (w, h))
    px = im.load()
    s = seed
    for y in range(h):
        for x in range(w):
            s = (s * 1103515245 + 12345) & 0x7FFFFFFF
            n = (s >> 16) & 63
            flat = x < w // 3
            px[x, y] = (128 if flat else (x * 4 + n) & 255, 128 if flat else (y * 5 + n) & 255, 128 if flat else (n * 3) & 255)
    return im


rgb(13, 11).save('baseline444.jpg', quality=90, subsampling=0)
rgb(17, 9).save('baseline420.jpg', quality=85, subsampling=2)
rgb(23, 18).save('baseline422.jpg', quality=85, subsampling=1)
rgb(16, 16).save('progressive420.jpg', quality=80, subsampling=2, progressive=True)
rgb(21, 13).save('progressive444.jpg', quality=95, subsampling=0, progressive=True)
rgb(9, 7).convert('L').save('gray.jpg', quality=90)
rgb(33, 20).convert('L').save('grayprogressive.jpg', quality=90, progressive=True)
rgb(12, 10).convert('CMYK').save('cmyk.jpg', quality=90)
rgb(40, 24).save('restart.jpg', quality=85, subsampling=2, restart_marker_blocks=2)
# Refinement edge cases: high quality noise (many correction bits, runs of 15 zeros), low quality on a large flat
# area (long end-of-band runs across blocks), and restart markers inside progressive scans.
noise(96, 64, 1).save('refine-q98.jpg', quality=98, subsampling=0, progressive=True)
noise(128, 72, 2).save('refine-q20.jpg', quality=20, subsampling=2, progressive=True)
noise(80, 48, 3).save('refine-restart.jpg', quality=75, subsampling=1, progressive=True, restart_marker_blocks=3)
noise(70, 45, 4).convert('L').save('refine-gray.jpg', quality=92, progressive=True)
