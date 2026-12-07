"""ChArUco intrinsics calibration for ONE camera video mode (resolution, crop, zoom, focus fixed).

1. Board:      python scripts/calibrate-intrinsics.py --print-board board.png [--squares-x 7 --squares-y 5 --square-mm 40 --marker-mm 30 --dpi 300]
               writes board.png and board.png.json (board spec). Print at 100 % scale, measure one square and pass the measured size.
2. Calibrate:  python scripts/calibrate-intrinsics.py --input frames_dir|clip.mp4 --board board.png.json --width 1280 --height 720
               [--geometry-revision g1] [--camera-id cam-3] --out intrinsics.json
               Frames must be captured in the live mode (same width/height); move the board over the whole image, near and far, tilted.
Output: contract intrinsics JSON (model opencv_pinhole, distortion k1,k2,p1,p2,k3) plus rms_px and capture metadata under "calibration".
Poor calibrations (too few views, high RMS, poor coverage of the image, implausible K) are rejected with exit code 2 and nothing is written.
"""
import argparse
import datetime
import hashlib
import json
import sys
from pathlib import Path

import cv2
import numpy as np

IMAGE_TYPES = {".jpg", ".jpeg", ".png", ".bmp", ".tif", ".tiff", ".webp"}
GRID = (8, 6)


def board_spec(args):
    if args.board:
        spec = json.loads(Path(args.board).read_text())
    else:
        spec = {"squares_x": args.squares_x, "squares_y": args.squares_y, "square_mm": args.square_mm, "marker_mm": args.marker_mm, "dictionary": args.dictionary}
    if args.square_mm_measured:
        spec["marker_mm"] = spec["marker_mm"] * args.square_mm_measured / spec["square_mm"]; spec["square_mm"] = args.square_mm_measured
    if not (spec["squares_x"] >= 3 and spec["squares_y"] >= 3 and 0 < spec["marker_mm"] < spec["square_mm"]):
        raise SystemExit(f"invalid board spec {spec}")
    return spec


def make_board(spec):
    dictionary = cv2.aruco.getPredefinedDictionary(getattr(cv2.aruco, spec["dictionary"]))
    return cv2.aruco.CharucoBoard((spec["squares_x"], spec["squares_y"]), spec["square_mm"] / 1000, spec["marker_mm"] / 1000, dictionary)


def print_board(spec, path, dpi):
    px_per_mm = dpi / 25.4
    margin = int(round(spec["square_mm"] / 2 * px_per_mm))
    size = (int(round(spec["squares_x"] * spec["square_mm"] * px_per_mm)) + 2 * margin, int(round(spec["squares_y"] * spec["square_mm"] * px_per_mm)) + 2 * margin)
    image = make_board(spec).generateImage(size, marginSize=margin, borderBits=1)
    cv2.imwrite(str(path), image)
    meta = {**spec, "dpi": dpi, "image_px": list(size), "printed_size_mm": [round(size[0] / px_per_mm, 1), round(size[1] / px_per_mm, 1)],
            "note": "print at 100 % (no fit-to-page), glue flat, measure one square and pass --square-mm-measured if it differs"}
    Path(str(path) + ".json").write_text(json.dumps(meta, indent=2))
    print(f"board {spec['squares_x']}x{spec['squares_y']} squares, square {spec['square_mm']} mm, marker {spec['marker_mm']} mm, {spec['dictionary']}: {path} ({meta['printed_size_mm'][0]}x{meta['printed_size_mm'][1]} mm at {dpi} dpi), spec {path}.json")


def read_views(source, every, max_views):
    """Yields (name, BGR image) and a digest of the input bytes."""
    source = Path(source); digest = hashlib.sha256()
    if source.is_dir():
        files = sorted(p for p in source.iterdir() if p.suffix.lower() in IMAGE_TYPES)
        files = files[::max(1, every)]
        if max_views and len(files) > max_views:
            files = [files[i] for i in np.linspace(0, len(files) - 1, max_views).round().astype(int)]
        views = []
        for p in files:
            data = p.read_bytes(); digest.update(p.name.encode()); digest.update(data)
            image = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR)
            if image is not None:
                views.append((p.name, image))
        if not views:
            raise SystemExit(f"no decodable images ({', '.join(sorted(IMAGE_TYPES))}) in {source}")
        return views, digest.hexdigest()
    if not source.is_file():
        raise SystemExit(f"input not found: {source}")
    with open(source, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            digest.update(chunk)
    capture = cv2.VideoCapture(str(source)); total = int(capture.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
    step = max(1, every, (total // max_views) if max_views and total > max_views else 1)
    views, index = [], 0
    while True:
        ok = capture.grab()
        if not ok:
            break
        if index % step == 0:
            ok, image = capture.retrieve()
            if ok:
                views.append((f"frame{index:06d}", image))
                # The frame count is unknown or wrong for some containers: keep every other view and halve the rate, so memory
                # stays bounded and the kept views still span the whole clip.
                if max_views and len(views) >= 2 * max_views:
                    views, step = views[::2], step * 2
        index += 1
    capture.release()
    if not views:
        raise SystemExit(f"no frames could be decoded from {source} (not a video, or a codec this OpenCV build cannot read)")
    if max_views and len(views) > max_views:
        views = [views[i] for i in np.linspace(0, len(views) - 1, max_views).round().astype(int)]
    return views, digest.hexdigest()


def detect(board, views, min_corners):
    detector = cv2.aruco.CharucoDetector(board)
    found, skipped, sizes = [], [], set()
    for name, image in views:
        gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY) if image.ndim == 3 else image
        sizes.add((gray.shape[1], gray.shape[0]))
        corners, ids, _, _ = detector.detectBoard(gray)
        count = 0 if ids is None else len(ids)
        if count < min_corners:
            skipped.append((name, f"{count} ChArUco corners")); continue
        obj, img = board.matchImagePoints(corners, ids)
        obj = obj.reshape(-1, 3).astype(np.float32); img = img.reshape(-1, 2).astype(np.float32)
        if np.linalg.matrix_rank(obj[:, :2] - obj[:, :2].mean(0), tol=1e-6) < 2:
            skipped.append((name, "corners on one line")); continue
        found.append({"name": name, "obj": obj, "img": img})
    return found, skipped, sizes


def coverage(views, width, height):
    points = np.vstack([v["img"] for v in views])
    cells = np.zeros(GRID[::-1], bool)
    cx = np.clip((points[:, 0] / width * GRID[0]).astype(int), 0, GRID[0] - 1); cy = np.clip((points[:, 1] / height * GRID[1]).astype(int), 0, GRID[1] - 1)
    cells[cy, cx] = True
    hull = cv2.contourArea(cv2.convexHull(points.astype(np.float32))) / (width * height)
    band = 0.1
    edges = {"left": bool((points[:, 0] < band * width).any()), "right": bool((points[:, 0] > (1 - band) * width).any()),
             "top": bool((points[:, 1] < band * height).any()), "bottom": bool((points[:, 1] > (1 - band) * height).any())}
    return float(cells.mean()), float(hull), edges


def calibrate_views(views, width, height, fix_k3):
    flags = cv2.CALIB_FIX_K3 if fix_k3 else 0
    rms, K, dist, rvecs, tvecs = cv2.calibrateCamera([v["obj"] for v in views], [v["img"] for v in views], (width, height), None, None, flags=flags,
                                                    criteria=(cv2.TERM_CRITERIA_COUNT + cv2.TERM_CRITERIA_EPS, 100, 1e-9))
    errors = []
    for v, r, t in zip(views, rvecs, tvecs):
        projected, _ = cv2.projectPoints(v["obj"], r, t, K, dist)
        errors.append(float(np.sqrt(np.mean(np.sum((projected.reshape(-1, 2) - v["img"]) ** 2, axis=1)))))
    return float(rms), K, dist.ravel(), errors


def calibrate(views, width, height, *, min_views=10, max_rms=1.0, min_coverage=0.45, fix_k3=False):
    """Returns (result dict, rejection reasons, warnings). The result is None when rejected before solving."""
    reasons, warnings = [], []
    if len(views) < min_views:
        return None, [f"only {len(views)} usable board views, need at least {min_views}"], warnings
    rms, K, dist, errors = calibrate_views(views, width, height, fix_k3)
    limit = max(1.0, 3 * float(np.median(errors)))
    dropped = [v["name"] for v, e in zip(views, errors) if e > limit]
    if dropped and len(views) - len(dropped) >= min_views:
        warnings.append(f"dropped {len(dropped)} outlier views (> {limit:.2f} px): {', '.join(dropped)}")
        views = [v for v, e in zip(views, errors) if e <= limit]
        rms, K, dist, errors = calibrate_views(views, width, height, fix_k3)
    else:
        dropped = []
    cells, hull, edges = coverage(views, width, height)
    fx, fy, cx, cy = float(K[0, 0]), float(K[1, 1]), float(K[0, 2]), float(K[1, 2])
    if rms > max_rms:
        reasons.append(f"RMS reprojection error {rms:.3f} px > {max_rms} px (blurred frames, a board that is not flat, or the wrong square size)")
    elif rms > 0.5:
        warnings.append(f"RMS {rms:.3f} px is acceptable but high; sharper frames give < 0.5 px")
    if cells < min_coverage:
        reasons.append(f"board corners cover {cells:.0%} of the image ({GRID[0]}x{GRID[1]} grid), need {min_coverage:.0%}: move the board into the corners and edges")
    missing = [k for k, ok in edges.items() if not ok]
    if missing:
        warnings.append(f"no corners near the {', '.join(missing)} edge(s): distortion there is extrapolated")
    if not (abs(cx / width - 0.5) < 0.2 and abs(cy / height - 0.5) < 0.2):
        reasons.append(f"principal point ({cx:.1f}, {cy:.1f}) is far from the image centre: add tilted views at several distances")
    if not 0.9 < fx / fy < 1.1:
        reasons.append(f"fx/fy = {fx / fy:.3f}: pixels should be square; the frames may be stretched or of a different mode")
    if not np.all(np.isfinite(dist)) or np.abs(dist).max() > 10:
        reasons.append(f"implausible distortion {np.round(dist, 3).tolist()}")
    result = {"fx": fx, "fy": fy, "cx": cx, "cy": cy, "distortion": [float(v) for v in dist[:5]] + [0.0] * (5 - len(dist[:5])), "rms_px": rms,
              "views": [{"name": v["name"], "corners": len(v["img"]), "rms_px": round(e, 4)} for v, e in zip(views, errors)], "dropped_views": dropped,
              "coverage": {"grid_cells": round(cells, 3), "grid": list(GRID), "hull_area": round(hull, 3), "edges": edges}}
    return result, reasons, warnings


def contract(result, width, height, calibration_id, args, spec, source, skipped):
    return {"model": "opencv_pinhole", "width": width, "height": height,
            **{k: round(result[k], 4) for k in ("fx", "fy", "cx", "cy")}, "distortion": [round(v, 6) for v in result["distortion"]],
            "distortion_order": "k1,k2,p1,p2,k3", "calibration_id": calibration_id, "geometry_revision": args.geometry_revision, "rms_px": round(result["rms_px"], 4),
            "calibration": {"method": "charuco", "camera_id": args.camera_id, "source": Path(source).name, "created_at": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds"),
                            "opencv": cv2.__version__, "board": spec, "fix_k3": args.fix_k3, "views_used": len(result["views"]), "views_without_board": len(skipped),
                            "per_view_rms_px": result["views"], "dropped_views": result["dropped_views"], "coverage": result["coverage"]}}


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--print-board", metavar="PNG", help="write a printable board image (+ PNG.json spec) and exit")
    p.add_argument("--dpi", type=int, default=300)
    p.add_argument("--board", help="board spec JSON written by --print-board (overrides the --squares/--*-mm options)")
    p.add_argument("--squares-x", type=int, default=7); p.add_argument("--squares-y", type=int, default=5)
    p.add_argument("--square-mm", type=float, default=40.0); p.add_argument("--marker-mm", type=float, default=30.0)
    p.add_argument("--square-mm-measured", type=float, help="square size measured on the printed board (marker scaled with it)")
    p.add_argument("--dictionary", default="DICT_5X5_100")
    p.add_argument("--input", help="folder of frames or a video file of the board")
    p.add_argument("--width", type=int, help="live mode width (frames must match)"); p.add_argument("--height", type=int, help="live mode height")
    p.add_argument("--every", type=int, default=1, help="use every Nth image/frame"); p.add_argument("--max-views", type=int, default=60)
    p.add_argument("--min-corners", type=int, default=8); p.add_argument("--min-views", type=int, default=10)
    p.add_argument("--max-rms", type=float, default=1.0); p.add_argument("--min-coverage", type=float, default=0.45)
    p.add_argument("--fix-k3", action="store_true", help="fix k3 = 0 (fewer views or a mild lens)")
    p.add_argument("--geometry-revision", help="video geometry_revision of the camera mode these intrinsics belong to")
    p.add_argument("--camera-id"); p.add_argument("--out", help="intrinsics JSON path (default: stdout)")
    args = p.parse_args(argv)
    spec = board_spec(args)
    if args.print_board:
        print_board(spec, args.print_board, args.dpi); return 0
    if not args.input:
        p.error("--input or --print-board is required")
    views, digest = read_views(args.input, args.every, args.max_views)
    board = make_board(spec)
    found, skipped, sizes = detect(board, views, args.min_corners)
    if len(sizes) != 1:
        print(f"REJECTED: frames have different sizes {sorted(sizes)}; calibrate one video mode at a time", file=sys.stderr); return 2
    width, height = sizes.pop()
    if (args.width and args.width != width) or (args.height and args.height != height):
        print(f"REJECTED: frames are {width}x{height} but the live mode is {args.width}x{args.height}; capture the board in the live mode", file=sys.stderr); return 2
    # Diagnostics go to stderr: without --out, stdout is the intrinsics JSON alone.
    print(f"{len(views)} frames {width}x{height}, board found in {len(found)}, skipped {len(skipped)}", file=sys.stderr)
    result, reasons, warnings = calibrate(found, width, height, min_views=args.min_views, max_rms=args.max_rms, min_coverage=args.min_coverage, fix_k3=args.fix_k3)
    if result:
        for v in result["views"]:
            print(f"  {v['name']:<32} {v['corners']:>4} corners  {v['rms_px']:.3f} px", file=sys.stderr)
        c = result["coverage"]
        print(f"RMS {result['rms_px']:.4f} px  fx {result['fx']:.2f} fy {result['fy']:.2f} cx {result['cx']:.2f} cy {result['cy']:.2f}  dist {np.round(result['distortion'], 5).tolist()}", file=sys.stderr)
        print(f"coverage {c['grid_cells']:.0%} of {GRID[0]}x{GRID[1]} cells, hull {c['hull_area']:.0%} of the image", file=sys.stderr)
    for w in warnings:
        print(f"WARNING: {w}", file=sys.stderr)
    if reasons:
        for r in reasons:
            print(f"REJECTED: {r}", file=sys.stderr)
        return 2
    calibration_id = hashlib.sha256((digest + json.dumps(spec, sort_keys=True) + f"{width}x{height}{args.fix_k3}").encode()).hexdigest()[:8]
    text = json.dumps(contract(result, width, height, calibration_id, args, spec, args.input, skipped), indent=2)
    if args.out:
        Path(args.out).write_text(text); print(f"intrinsics {calibration_id} written to {args.out}", file=sys.stderr)
    else:
        print(text)
    return 0


if __name__ == "__main__":
    sys.exit(main())
