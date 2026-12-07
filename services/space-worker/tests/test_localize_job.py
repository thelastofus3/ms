import json
import math
import socket
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
from PIL import Image

from room_worker import localize_job, map_cache
from room_worker.localizer_engine import Engine
from tests.synthetic_room import HEIGHT, MANIFEST, WIDTH, project, write_attempt, yaw

TRUE_ROTATION, TRUE_CENTER, TRUE_FOCAL = yaw(4.), np.array([.35, 1.4, .6]), 520.


def no_network(*_):
    raise AssertionError("A GPU batch job has no network")


class LocalizeJobTests(unittest.TestCase):
    """The GPU job alone, offline, on the synthetic room: request.json + frame.jpg in, result.json + progress.json out."""

    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        root = Path(self.folder.name)
        self.attempt, points, descriptors = write_attempt(root / "scratch")
        pixels, visible = project(TRUE_ROTATION, TRUE_CENTER, points, TRUE_FOCAL)
        self.keypoints, self.descriptors = pixels[visible], map_cache.normalized(descriptors[visible])
        self.work = root / "work"
        self.work.mkdir()
        self.cache = root / "cache"

    def tearDown(self):
        self.folder.cleanup()

    def run_job(self, expires_in=600., methods=("sift_pnp",), **request):
        Image.new("RGB", (WIDTH, HEIGHT), (90, 90, 90)).save(self.work / "frame.jpg", "JPEG")
        (self.work / "request.json").write_text(json.dumps({"attempt": str(self.attempt), "manifest": MANIFEST, "liveSize": [WIDTH, HEIGHT],
                                                            "expiresAt": time.time() + expires_in, "cacheRoot": str(self.cache),
                                                            "methods": list(methods), "prewarmSeconds": 0, **request}))
        with patch.object(Engine, "query_sift", return_value=(self.keypoints, self.descriptors)), \
             patch.object(socket.socket, "connect", no_network), patch.object(socket, "create_connection", no_network):
            localize_job.run(self.work)
        return json.loads((self.work / "result.json").read_text())

    def test_offline_run_writes_a_validated_result_with_stage_timings(self):
        outcome = self.run_job()
        geometry = outcome["result"]["geometry"]
        center = np.array([geometry["center"][axis] for axis in "xyz"])
        self.assertLess(np.linalg.norm(center - TRUE_CENTER), .01)
        world_from_camera = np.asarray(geometry["worldFromCamera"]).reshape(3, 3)
        self.assertLess(math.degrees(math.acos(np.clip((np.trace(world_from_camera @ TRUE_ROTATION) - 1) / 2, -1, 1))), .1)
        self.assertEqual(geometry["method"], "sift_pnp")
        self.assertEqual(outcome["result"]["diagnostics"]["cache"], "cold")
        self.assertEqual(len(outcome["result"]["homography"]), 9)
        self.assertEqual(list(outcome["timings"])[:3], ["load_room_map", "extract_features", "match_room"])
        self.assertIn("validate_pose", outcome["timings"])
        progress = json.loads((self.work / "progress.json").read_text())
        self.assertEqual(progress["stage"], "validate_pose")
        self.assertIn("deadlineAt", progress)
        self.assertFalse((self.work / "frame.jpg").exists(), "the frame leaves the disk once read")
        # The map cache stays on the data disk: the next job is warm.
        self.assertEqual(self.run_job()["result"]["diagnostics"]["cache"], "warm")

    def test_coded_errors_propagate(self):
        self.descriptors = map_cache.normalized(np.random.default_rng(9).integers(0, 120, self.descriptors.shape))
        error = self.run_job()["error"]
        self.assertIn(error["code"], ("NO_MATCH", "INSUFFICIENT_INLIERS"))
        self.assertTrue(error["message"])
        self.assertIn("load_room_map", self.run_job()["timings"])

    def test_expiry_is_worker_timeout_and_a_stop_file_cancels(self):
        self.assertEqual(self.run_job(expires_in=-1)["error"]["code"], "WORKER_TIMEOUT")
        (self.work / "stop").touch()
        self.assertEqual(self.run_job()["error"]["code"], "CANCELLED")

    def test_unexpected_failure_is_worker_error_without_internal_details(self):
        with patch.object(Engine, "localize", side_effect=OSError("/secret/path missing")):
            error = self.run_job()["error"]
        self.assertEqual(error, {"code": "WORKER_ERROR", "message": None, "diagnostics": None})

    def test_missing_map_is_map_unavailable(self):
        error = self.run_job(attempt=str(Path(self.folder.name) / "nowhere"))["error"]
        self.assertEqual(error["code"], "MAP_UNAVAILABLE")


class PrewarmTests(unittest.TestCase):
    def test_a_complete_cache_is_not_rebuilt_and_a_stop_file_ends_the_build(self):
        engine, work = type("E", (), {"root": "/cache", "models": None})(), Path(tempfile.mkdtemp())
        self.addCleanup(lambda: __import__("shutil").rmtree(work, ignore_errors=True))
        with patch.object(map_cache, "status", return_value="full"), patch.object(map_cache, "build") as build:
            self.assertFalse(localize_job.prewarm(engine, Path("/attempt"), 120, work))
        build.assert_not_called()
        stops = []

        def building(*_, check, **__):
            (work / "stop").touch()
            try:
                check()
            except TimeoutError:
                stops.append(True)
                raise
        with patch.object(map_cache, "status", return_value="sift"), patch.object(map_cache, "build", side_effect=building):
            self.assertTrue(localize_job.prewarm(engine, Path("/attempt"), 120, work))
        self.assertEqual(stops, [True])


class ModelCheckTests(unittest.TestCase):
    def test_check_verifies_installed_weights_without_downloading(self):
        import os, subprocess, sys
        with tempfile.TemporaryDirectory() as home:
            checkpoints = Path(home) / "hub" / "checkpoints"
            checkpoints.mkdir(parents=True)
            (checkpoints / "aliked-n16.pth").write_bytes(b"truncated")
            done = subprocess.run([sys.executable, "-m", "room_worker.localizer_models", "--check", "--download"], cwd=Path(__file__).resolve().parents[1],
                                  env={**os.environ, "TORCH_HOME": home}, capture_output=True, text=True, timeout=60)
            self.assertEqual(done.returncode, 1)
            self.assertIn("missing or invalid", done.stderr)
            self.assertEqual(sorted(path.name for path in checkpoints.iterdir()), ["aliked-n16.pth"], "nothing downloaded")


class FileLeaseTests(unittest.TestCase):
    def test_budget_never_passes_the_expiry_and_stages_accumulate(self):
        with tempfile.TemporaryDirectory() as folder:
            lease = localize_job.FileLease(Path(folder), time.time() + 30)
            lease.budget(300)
            self.assertLessEqual(lease.deadline, lease.expires)
            lease.stage("load_room_map")
            lease.progress(1, 2, "room views", "Preparing", force=True)
            lease.stage("match_room")
            lease.stage("load_room_map")
            timings = lease.close()
            self.assertEqual(list(timings), ["load_room_map", "match_room"])
            status = json.loads((Path(folder) / "progress.json").read_text())
            self.assertEqual(status["stage"], "load_room_map")
            self.assertIn("deadlineAt", status)
            lease.budget(.5)
            lease.claimed -= 1
            lease.budget(.5)
            with self.assertRaises(localize_job.loc.LocalizationError) as caught:
                lease.check()
            self.assertEqual(caught.exception.code, "WORKER_TIMEOUT")
            self.assertIn("within 0.5 seconds", str(caught.exception))


if __name__ == "__main__":
    unittest.main()
