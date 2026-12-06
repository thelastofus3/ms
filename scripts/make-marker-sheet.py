"""Print sheets of AprilTag/ArUco tags for marker localization (method apriltag_pnp, room_worker/markers.py).

Writes A4 pages (PNG per page + one PDF at the exact physical size): each tag is the black square of --size-mm with a white
quiet zone, its id/family under it and a 100 mm scale bar per page. Print at 100 % ("actual size"), check the scale bar,
then measure the four outer corners of each black square (TL, TR, BR, BL as read) in the room frame and write them into
the marker map (contracts/space/marker-map.schema.json).
Needs opencv-contrib (cv2.aruco), numpy and Pillow, e.g. inside the room-worker image.
Usage: python scripts/make-marker-sheet.py --family apriltag_36h11 --ids 0-7 --size-mm 160 --out markers/
"""
import argparse
from pathlib import Path

import cv2
import numpy as np
from PIL import Image

FAMILIES = {"apriltag_36h11": cv2.aruco.DICT_APRILTAG_36h11, "aruco_4x4_50": cv2.aruco.DICT_4X4_50}
PAGE_MM, MARGIN_MM, LABEL_MM = (210., 297.), 12., 9.


def ids(text):
    result = []
    for part in text.split(","):
        low, _, high = part.partition("-")
        result += list(range(int(low), int(high or low) + 1))
    return sorted(set(result))


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--family", choices=FAMILIES, default="apriltag_36h11")
    parser.add_argument("--ids", type=ids, default=ids("0-3"), help="e.g. 0-7 or 0,3,9-12")
    parser.add_argument("--size-mm", type=float, default=160., help="edge of the black square")
    parser.add_argument("--dpi", type=int, default=300)
    parser.add_argument("--out", type=Path, default=Path("marker-sheets"))
    args = parser.parse_args(argv)
    dictionary = cv2.aruco.getPredefinedDictionary(FAMILIES[args.family])
    count = dictionary.bytesList.shape[0]
    if any(not 0 <= tag < count for tag in args.ids):
        parser.error(f"{args.family} has ids 0-{count - 1}")
    px = lambda mm: int(round(mm / 25.4 * args.dpi))
    quiet = args.size_mm / (dictionary.markerSize + 2)  # one white module on each side
    cell = (args.size_mm + 2 * quiet, args.size_mm + 2 * quiet + LABEL_MM)
    columns = max(1, int((PAGE_MM[0] - 2 * MARGIN_MM) // cell[0]))
    rows = max(1, int((PAGE_MM[1] - 2 * MARGIN_MM - 15) // cell[1]))
    if cell[0] > PAGE_MM[0] - 2 * MARGIN_MM or cell[1] > PAGE_MM[1] - 2 * MARGIN_MM - 15:
        parser.error("the tag does not fit on an A4 page; use a smaller --size-mm")
    args.out.mkdir(parents=True, exist_ok=True)
    pages = []
    for start in range(0, len(args.ids), columns * rows):
        page = np.full((px(PAGE_MM[1]), px(PAGE_MM[0])), 255, np.uint8)
        for index, tag in enumerate(args.ids[start:start + columns * rows]):
            x = MARGIN_MM + (index % columns) * cell[0] + quiet
            y = MARGIN_MM + (index // columns) * cell[1] + quiet
            side = px(args.size_mm)
            page[px(y):px(y) + side, px(x):px(x) + side] = cv2.aruco.generateImageMarker(dictionary, tag, side, borderBits=1)
            cv2.putText(page, f"{args.family} id {tag}  {args.size_mm:g} mm", (px(x), px(y + args.size_mm + quiet + 4)), cv2.FONT_HERSHEY_SIMPLEX,
                        args.dpi / 300 * .9, 0, max(1, args.dpi // 150), cv2.LINE_AA)
        bar_y = px(PAGE_MM[1] - MARGIN_MM)
        cv2.rectangle(page, (px(MARGIN_MM), bar_y - px(2)), (px(MARGIN_MM + 100), bar_y), 0, -1)
        cv2.putText(page, "100 mm - print at 100 %; measure TL, TR, BR, BL of each black square", (px(MARGIN_MM + 104), bar_y),
                    cv2.FONT_HERSHEY_SIMPLEX, args.dpi / 300 * .7, 0, max(1, args.dpi // 150), cv2.LINE_AA)
        name = args.out / f"{args.family}-{args.size_mm:g}mm-page{len(pages) + 1}.png"
        Image.fromarray(page).save(name, dpi=(args.dpi, args.dpi))
        pages.append(Image.fromarray(page).convert("RGB"))
        print(name)
    pdf = args.out / f"{args.family}-{args.size_mm:g}mm.pdf"
    pages[0].save(pdf, save_all=True, append_images=pages[1:], resolution=args.dpi)
    print(pdf)


if __name__ == "__main__":
    main()
