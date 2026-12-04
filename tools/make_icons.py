"""Draw the Buckle Down app icon (a belt buckle with a $) at the sizes iPhone and the manifest need."""
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

OUT = Path(__file__).resolve().parent.parent / "icons"
GREEN = (31, 122, 77)
STRAP = (20, 84, 52)
WHITE = (255, 255, 255)
S = 1024


def draw() -> Image.Image:
    im = Image.new("RGB", (S, S), GREEN)
    d = ImageDraw.Draw(im)
    # belt strap running through the buckle
    d.rectangle([0, int(S * 0.39), S, int(S * 0.61)], fill=STRAP)
    # buckle frame (kept inside the maskable safe zone)
    w, h, stroke = S * 0.56, S * 0.50, int(S * 0.065)
    box = [S / 2 - w / 2, S / 2 - h / 2, S / 2 + w / 2, S / 2 + h / 2]
    d.rounded_rectangle(box, radius=int(S * 0.09), outline=WHITE, width=stroke)
    # dollar sign in the middle
    font = ImageFont.truetype("C:/Windows/Fonts/arialbd.ttf", int(S * 0.36))
    d.text((S / 2, S / 2), "$", font=font, fill=WHITE, anchor="mm")
    return im


def main() -> None:
    OUT.mkdir(exist_ok=True)
    big = draw()
    for name, size in [("apple-touch-icon.png", 180), ("icon-192.png", 192), ("icon-512.png", 512)]:
        big.resize((size, size), Image.LANCZOS).save(OUT / name)
        print("wrote", OUT / name)


if __name__ == "__main__":
    main()
