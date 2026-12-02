"""生成菜品分类占位图（可爱简约风格），仅需 Python 标准库。

正式上线时，店铺方可在管理台把菜品图片换成自己的实拍图；
想重新生成占位图时运行: python3 tools/gen_placeholders.py
"""
import math
import os
import struct
import zlib

W = H = 240
OUT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'miniprogram', 'images')

# 粉白奶油主题：背景与锅体走奶油粉，食材保留本色，避免整张图只剩一种颜色。
THEMES = {
    'cat-pot': ((255, 241, 246), (255, 214, 230), [(206, 45, 102), (246, 190, 85), (127, 181, 138)]),
    'cat-meat': ((255, 235, 242), (250, 194, 214), [(216, 74, 120), (240, 156, 186), (255, 246, 250)]),
    'cat-veg': ((240, 248, 242), (206, 232, 216), [(110, 176, 128), (176, 210, 120), (246, 202, 108)]),
    'cat-staple': ((255, 246, 238), (250, 224, 206), [(255, 250, 244), (238, 194, 138), (255, 255, 252)]),
    'cat-drink': ((246, 240, 252), (220, 208, 244), [(240, 140, 174), (250, 214, 120), (255, 250, 244)]),
}

FOOD_POS = [(84, 104, 13), (116, 94, 11), (146, 108, 14), (102, 128, 12), (134, 132, 10)]


def blend(a, b, t):
    return tuple(int(a[i] * (1 - t) + b[i] * t) for i in range(3))


def make_pixel(theme):
    top, bottom, foods = theme

    def pixel(x, y):
        t = min(1.0, max(0.0, (x + y) / float(W + H)))
        base = blend(top, bottom, t)

        # 蒸汽：三条轻轻上飘的曲线
        for i, cx in enumerate((84, 120, 156)):
            wave = cx + 7 * math.sin((y - 24) / 11.0 + i)
            if 22 < y < 72 and abs(x - wave) < 2.2:
                return blend(base, (255, 255, 255), 0.55)

        # 火焰
        for cx in (96, 144):
            dy = y - 178
            dx = x - cx
            if -18 < dy < 26 and abs(dx) < (16 - 0.45 * abs(dy)):
                return (244, 138, 168) if dy > 0 else (250, 186, 206)

        # 锅把手
        if 100 < y < 116 and (20 < x < 44 or 196 < x < 220):
            return (238, 206, 222)

        # 锅沿与锅身
        outer = ((x - 120) / 76.0) ** 2 + ((y - 122) / 48.0) ** 2
        inner = ((x - 120) / 68.0) ** 2 + ((y - 122) / 40.0) ** 2
        if outer <= 1:
            if inner > 1:
                return (255, 250, 252)
            soup = blend((255, 246, 250), (255, 224, 238), min(1.0, (y - 90) / 70.0))
            for i, (fx, fy, r) in enumerate(FOOD_POS):
                if (x - fx) ** 2 + (y - fy) ** 2 <= r * r:
                    return foods[i % len(foods)]
            return soup

        return base

    return pixel


def write_png(path, paint):
    raw = bytearray()
    for y in range(H):
        raw.append(0)
        for x in range(W):
            raw.extend(bytes(paint(x, y)))

    def chunk(tag, data):
        body = tag + data
        return struct.pack('>I', len(data)) + body + struct.pack('>I', zlib.crc32(body) & 0xffffffff)

    ihdr = struct.pack('>IIBBBBB', W, H, 8, 2, 0, 0, 0)
    png = (b'\x89PNG\r\n\x1a\n'
           + chunk(b'IHDR', ihdr)
           + chunk(b'IDAT', zlib.compress(bytes(raw), 9))
           + chunk(b'IEND', b''))
    with open(path, 'wb') as f:
        f.write(png)


def main():
    os.makedirs(OUT, exist_ok=True)
    for name, theme in THEMES.items():
        path = os.path.join(OUT, name + '.png')
        write_png(path, make_pixel(theme))
        print('generated', path)


if __name__ == '__main__':
    main()
