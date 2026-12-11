from PIL import Image, ImageDraw
import os

S = 512
img = Image.new('RGBA', (S, S), (0, 0, 0, 0))
d = ImageDraw.Draw(img)

# 圆角背景
d.rounded_rectangle([8, 8, S - 8, S - 8], radius=110, fill=(250, 247, 242, 255))
d.rounded_rectangle([24, 24, S - 24, S - 24], radius=96, outline=(232, 84, 47, 255), width=6)

# 番茄本体
cx, cy, r = S // 2, int(S * 0.56), int(S * 0.24)
d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=(232, 84, 47, 255))
d.ellipse([cx - r + 26, cy - r + 22, cx + r - 60, cy + 30], fill=(255, 132, 96, 255))

# 叶子
leaf = [(cx, cy - r - 6), (cx - 90, cy - r - 70), (cx - 10, cy - r - 40),
        (cx + 80, cy - r - 78), (cx + 30, cy - r - 10)]
d.polygon(leaf, fill=(74, 152, 80, 255))

# 高光
d.ellipse([cx - 60, cy - 54, cx - 18, cy - 12], fill=(255, 255, 255, 120))

os.makedirs('build', exist_ok=True)
img.save('build/icon.png')
img.save('build/icon.ico', sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
print('icon ok')
