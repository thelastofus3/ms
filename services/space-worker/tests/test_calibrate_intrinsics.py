import contextlib
import importlib.util
import io
import json
import tempfile
import unittest
from pathlib import Path

import cv2
import numpy as np

SCRIPT = Path(__file__).resolve().parents[3] / "scripts" / "calibrate-intrinsics.py"
spec = importlib.util.spec_from_file_location("calibrate_intrinsics", SCRIPT) if SCRIPT.exists() else None
cal = None
if spec:
    cal = importlib.util.module_from_spec(spec); spec.loader.exec_module(cal)

SIZE = (640, 480)
K = np.array([[520.0, 0, 322.0], [0, 516.0, 236.0], [0, 0, 1]])
DIST = np.array([-0.12, 0.05, 0.001, -0.0008, 0.0])
BOARD = {"squares_x": 7, "squares_y": 5, "square_mm": 40.0, "marker_mm": 30.0, "dictionary": "DICT_5X5_100"}
TEX_PX_PER_M = 4000


def texture():
    board = cal.make_board(BOARD)
    size = (int(BOARD["squares_x"] * BOARD["square_mm"] * TEX_PX_PER_M / 1000), int(BOARD["squares_y"] * BOARD["square_mm"] * TEX_PX_PER_M / 1000))
    return cv2.GaussianBlur(board.generateImage(size, marginSize=0, borderBits=1), (0, 0), 1.5)


def rotation(rx, ry, rz):
    return cv2.Rodrigues(np.array([rx, ry, 0.0], float))[0] @ cv2.Rodrigues(np.array([0, 0, rz], float))[0]


def render(tex, R, t, seed):
    """Exact inverse rendering: every pixel is undistorted to a ray, intersected with the board plane z=0 and sampled from the texture."""
    w, h = SIZE
    u, v = np.meshgrid(np.arange(w, dtype=np.float64), np.arange(h, dtype=np.float64))
    pts = np.stack([u.ravel(), v.ravel()], 1).reshape(-1, 1, 2)
    rays = cv2.undistortPointsIter(pts, K, DIST, None, None, (cv2.TERM_CRITERIA_COUNT | cv2.TERM_CRITERIA_EPS, 50, 1e-12)).reshape(-1, 2)
    d = np.column_stack([rays, np.ones(len(rays))]) @ R  # rows: R^T d
    o = -R.T @ t
    s = -o[2] / d[:, 2]
    board = o[None, :] + s[:, None] * d
    mx = (board[:, 0] * TEX_PX_PER_M - 0.5).reshape(h, w).astype(np.float32); my = (board[:, 1] * TEX_PX_PER_M - 0.5).reshape(h, w).astype(np.float32)
    mx[(s <= 0).reshape(h, w)] = -1e6
    image = cv2.remap(tex, mx, my, cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT, borderValue=255).astype(np.float64)
    image = 0.15 * 255 + 0.75 * image + np.random.default_rng(seed).normal(0, 2.0, image.shape)
    return np.clip(image, 0, 255).astype(np.uint8)


def pose(target, depth, angles):
    R = rotation(*angles)
    centre = np.array([BOARD["squares_x"], BOARD["squares_y"], 0]) * BOARD["square_mm"] / 2000
    p = np.array([(target[0] - K[0, 2]) / K[0, 0] * depth, (target[1] - K[1, 2]) / K[1, 1] * depth, depth])
    return R, p - R @ centre


GOOD_POSES = [((u, v), z, (rx, ry, rz)) for (u, v), z, rx, ry, rz in [
    ((320, 240), 0.50, 0.0, 0.0, 0.0), ((170, 130), 0.45, 0.35, -0.30, 0.05), ((470, 130), 0.45, 0.35, 0.30, -0.05),
    ((170, 350), 0.45, -0.35, -0.30, 0.10), ((470, 350), 0.45, -0.35, 0.30, -0.10), ((320, 120), 0.55, 0.45, 0.0, 0.0),
    ((320, 360), 0.55, -0.45, 0.0, 0.0), ((140, 240), 0.55, 0.0, -0.45, 0.0), ((500, 240), 0.55, 0.0, 0.45, 0.0),
    ((320, 240), 0.38, 0.20, 0.20, 0.30), ((250, 200), 0.65, -0.20, 0.35, -0.25), ((390, 280), 0.65, 0.30, -0.25, 0.20),
    ((130, 110), 0.60, 0.15, 0.15, 0.0), ((510, 370), 0.60, -0.15, -0.15, 0.0), ((510, 110), 0.60, 0.20, -0.10, 0.15)]]


def write_views(folder, poses, seed=0):
    tex = texture()
    for i, (target, depth, angles) in enumerate(poses):
        cv2.imwrite(str(Path(folder) / f"view{i:02d}.png"), render(tex, *pose(target, depth, angles), seed + i))


def run(argv):
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        code = cal.main(argv)
    return code, out.getvalue(), err.getvalue()


@unittest.skipUnless(cal, f"{SCRIPT} not mounted")
class CalibrateIntrinsicsTest(unittest.TestCase):
    def test_recovers_known_camera(self):
        with tempfile.TemporaryDirectory() as tmp:
            frames = Path(tmp) / "frames"; frames.mkdir(); write_views(frames, GOOD_POSES)
            out = Path(tmp) / "intrinsics.json"
            code, stdout, stderr = run(["--input", str(frames), "--width", "640", "--height", "480", "--geometry-revision", "g7", "--camera-id", "cam-3", "--out", str(out)])
            self.assertEqual(code, 0, stdout + stderr)
            result = json.loads(out.read_text())
            print(f"\nsynthetic: fx {result['fx']} fy {result['fy']} cx {result['cx']} cy {result['cy']} dist {result['distortion']} rms {result['rms_px']} coverage {result['calibration']['coverage']}")
            self.assertEqual((result["model"], result["width"], result["height"], result["distortion_order"], result["geometry_revision"]), ("opencv_pinhole", 640, 480, "k1,k2,p1,p2,k3", "g7"))
            self.assertEqual(len(result["distortion"]), 5); self.assertEqual(len(result["calibration_id"]), 8)
            self.assertLess(abs(result["fx"] / K[0, 0] - 1), 0.01); self.assertLess(abs(result["fy"] / K[1, 1] - 1), 0.01)
            self.assertLess(abs(result["cx"] - K[0, 2]), 4); self.assertLess(abs(result["cy"] - K[1, 2]), 4)
            self.assertLess(abs(result["distortion"][0] - DIST[0]), 0.03)
            self.assertLess(result["rms_px"], 0.5)
            self.assertEqual(result["calibration"]["views_used"] + len(result["calibration"]["dropped_views"]), 15)
            self.assertEqual(len(result["calibration"]["per_view_rms_px"]), result["calibration"]["views_used"])
            code2, _, _ = run(["--input", str(frames), "--out", str(Path(tmp) / "again.json")])
            self.assertEqual(json.loads((Path(tmp) / "again.json").read_text())["calibration_id"], result["calibration_id"])
            code3, stdout3, stderr3 = run(["--input", str(frames)])
            self.assertEqual(code3, 0, stderr3)
            self.assertEqual(json.loads(stdout3)["calibration_id"], result["calibration_id"])
            self.assertIn("board found in", stderr3)

    def test_video_without_a_frame_count_is_capped_at_max_views(self):
        class Capture:
            def __init__(self, path): self.index = -1
            def get(self, prop): return 0
            def grab(self): self.index += 1; return self.index < 1000
            def retrieve(self): return True, np.full((4, 4, 3), self.index % 256, np.uint8)
            def release(self): pass
        with tempfile.TemporaryDirectory() as tmp:
            clip = Path(tmp) / "clip.mp4"; clip.write_bytes(b"x")
            original, cal.cv2.VideoCapture = cal.cv2.VideoCapture, Capture
            try:
                views, _ = cal.read_views(clip, 1, 60)
            finally:
                cal.cv2.VideoCapture = original
        names = [name for name, _ in views]
        self.assertEqual(len(views), 60)
        self.assertEqual(names[0], "frame000000"); self.assertGreater(int(names[-1][5:]), 900)

    def test_inputs_without_decodable_frames_say_so(self):
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / "broken.png").write_bytes(b"not an image")
            with self.assertRaises(SystemExit) as caught:
                cal.read_views(tmp, 1, 60)
            self.assertIn("no decodable images", str(caught.exception))
            clip = Path(tmp) / "clip.mp4"; clip.write_bytes(b"not a video")
            with self.assertRaises(SystemExit) as caught:
                cal.read_views(clip, 1, 60)
            self.assertIn("no frames could be decoded", str(caught.exception))

    def test_rejects_frames_without_board(self):
        with tempfile.TemporaryDirectory() as tmp:
            rng = np.random.default_rng(1)
            for i in range(12):
                cv2.imwrite(str(Path(tmp) / f"x{i}.png"), rng.integers(0, 255, (480, 640), dtype=np.uint8))
            out = Path(tmp) / "intrinsics.json"
            code, _, stderr = run(["--input", tmp, "--out", str(out)])
            self.assertEqual(code, 2); self.assertIn("only 0 usable board views", stderr); self.assertFalse(out.exists())

    def test_rejects_poor_coverage(self):
        with tempfile.TemporaryDirectory() as tmp:
            poses = [((320, 240), 0.95, (rx, ry, rz)) for rx, ry, rz in [(0, 0, 0), (0.3, 0, 0), (-0.3, 0, 0), (0, 0.3, 0), (0, -0.3, 0), (0.2, 0.2, 0.2),
                                                                          (-0.2, -0.2, -0.2), (0.2, -0.2, 0.1), (-0.2, 0.2, -0.1), (0.35, 0.1, 0), (-0.1, 0.35, 0), (0.1, -0.35, 0.3)]]
            write_views(tmp, poses, seed=50)
            out = Path(tmp) / "intrinsics.json"
            code, _, stderr = run(["--input", tmp, "--out", str(out)])
            self.assertEqual(code, 2); self.assertIn("cover", stderr); self.assertFalse(out.exists())

    def test_rejects_other_video_mode(self):
        with tempfile.TemporaryDirectory() as tmp:
            write_views(tmp, GOOD_POSES[:2])
            code, _, stderr = run(["--input", tmp, "--width", "1280", "--height", "720"])
            self.assertEqual(code, 2); self.assertIn("live mode is 1280x720", stderr)

    def test_printed_board_is_detectable(self):
        with tempfile.TemporaryDirectory() as tmp:
            png = Path(tmp) / "board.png"
            code, _, _ = run(["--print-board", str(png), "--dpi", "150"])
            self.assertEqual(code, 0)
            meta = json.loads(Path(str(png) + ".json").read_text())
            self.assertEqual((meta["square_mm"], meta["marker_mm"], meta["squares_x"]), (40.0, 30.0, 7))
            self.assertAlmostEqual(meta["printed_size_mm"][0], 7 * 40 + 40, delta=1)
            image = cv2.imread(str(png))
            found, _, _ = cal.detect(cal.make_board(meta), [("board", image)], 8)
            self.assertEqual(len(found[0]["img"]), (7 - 1) * (5 - 1))


if __name__ == "__main__":
    unittest.main()
