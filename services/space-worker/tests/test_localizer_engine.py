import math
import os
import signal
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
from PIL import Image

from room_worker import localizer_engine
from room_worker import map_cache
from room_worker.localizer import LocalizationError
from room_worker.localizer_engine import DeadlineLease, Engine, match_sift
from tests.synthetic_room import HEIGHT, MANIFEST, WIDTH, project, write_attempt, yaw

TRUE_ROTATION, TRUE_CENTER, TRUE_FOCAL = yaw(4.), np.array([.35, 1.4, .6]), 520.


class FakeModels:
    loads = 0

    def __init__(self, threads):
        FakeModels.loads += 1


class EngineTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.engine = Engine(root=tempfile.mkdtemp(), load=False)

    @classmethod
    def tearDownClass(cls):
        cls.engine.pool.shutdown(wait=False, cancel_futures=True)

    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        root = Path(self.folder.name)
        self.attempt, points, descriptors = write_attempt(root / "scratch")
        pixels, visible = project(TRUE_ROTATION, TRUE_CENTER, points, TRUE_FOCAL)
        self.keypoints = pixels[visible]
        self.descriptors = map_cache.normalized(descriptors[visible])
        self.frame = root / "frame.jpg"
        Image.new("RGB", (WIDTH, HEIGHT), (90, 90, 90)).save(self.frame, "JPEG")
        self.engine.root = root / "cache"
        self.engine.maps.clear()

    def tearDown(self):
        self.folder.cleanup()

    def localize(self, lease=None, methods=("sift_pnp",)):
        with patch.object(Engine, "query_sift", return_value=(self.keypoints, self.descriptors)):
            return self.engine.localize(self.frame, MANIFEST, (WIDTH, HEIGHT), methods, attempt=self.attempt, lease=lease)

    def test_method_a_recovers_a_known_pose_cold_then_warm(self):
        result = self.localize()
        geometry = result["geometry"]
        center = np.array([geometry["center"][axis] for axis in "xyz"])
        self.assertLess(np.linalg.norm(center - TRUE_CENTER), .01)
        world_from_camera = np.asarray(geometry["worldFromCamera"]).reshape(3, 3)
        angle = math.degrees(math.acos(np.clip((np.trace(world_from_camera @ TRUE_ROTATION) - 1) / 2, -1, 1)))
        self.assertLess(angle, .1)
        self.assertAlmostEqual(geometry["intrinsics"]["fx"], TRUE_FOCAL, delta=1)
        self.assertEqual(geometry["method"], "sift_pnp")
        self.assertEqual(result["diagnostics"]["cache"], "cold")
        self.assertGreaterEqual(result["diagnostics"]["inliers"], 100)
        self.assertEqual(self.localize()["diagnostics"]["cache"], "warm")

    def test_cold_request_takes_the_cold_budget_and_warm_the_warm_one(self):
        lease = DeadlineLease(600)
        self.localize(lease)
        self.assertAlmostEqual(lease.deadline - lease.claimed, self.engine.cold_seconds)
        lease = DeadlineLease(600)
        self.localize(lease)
        self.assertAlmostEqual(lease.deadline - lease.claimed, self.engine.warm_seconds)

    def test_learned_requests_need_the_aliked_subset_for_the_warm_budget(self):
        both = ("sift_pnp", "aliked_lightglue_pnp")
        self.localize()
        lease = DeadlineLease(600)
        self.localize(lease, methods=both)
        self.assertAlmostEqual(lease.deadline - lease.claimed, self.engine.cold_seconds)
        folder = map_cache.directory(self.engine.root, self.attempt, map_cache.cache_key(self.attempt))
        (folder / "aliked.json").write_text("{}")
        lease = DeadlineLease(600)
        self.assertEqual(self.localize(lease, methods=both)["diagnostics"]["cache"], "warm")
        self.assertAlmostEqual(lease.deadline - lease.claimed, self.engine.warm_seconds)

    def refine_failing(self, code, lease=None):
        solve, calls = Engine.solve, []

        def failing(engine, *arguments):
            calls.append(1)
            if len(calls) > 1:
                raise LocalizationError("refinement stopped", code)
            return solve(engine, *arguments)
        grow = lambda first, second: (np.vstack((first[0], first[0][:1] + .5)), np.vstack((first[1], first[1][:1])))
        with patch.object(Engine, "solve", failing), patch.object(localizer_engine.learned, "distinct_union", grow):
            result = self.localize(lease)
        self.assertEqual(len(calls), 2)
        return result

    def test_a_refinement_timeout_keeps_the_validated_pose(self):
        result = self.refine_failing("WORKER_TIMEOUT")
        self.assertEqual(result["geometry"]["method"], "sift_pnp")
        self.assertGreaterEqual(result["diagnostics"]["inliers"], 100)

    def test_cancellation_during_refinement_still_ends_the_request(self):
        with self.assertRaises(LocalizationError) as caught:
            self.refine_failing("CANCELLED")
        self.assertEqual(caught.exception.code, "CANCELLED")

    def test_learned_order_ignores_temporary_feature_files(self):
        cache, _ = self.engine.open_map(self.attempt, DeadlineLease(600))
        folder = cache.folder / "aliked"
        folder.mkdir()
        for name in ("2.npz", ".3.123.tmp.npz", "notes.npz"):
            (folder / name).write_bytes(b"")
        (cache.folder / "aliked.json").write_text("{}")
        names = self.engine.learned_order(cache, {}, [1, 4])
        self.assertEqual(names[0], str(cache.names[cache.index[2]]))
        self.assertIn(str(cache.names[cache.index[4]]), names)

    def test_unrelated_view_is_rejected_with_a_code(self):
        self.descriptors = map_cache.normalized(np.random.default_rng(9).integers(0, 120, self.descriptors.shape))
        with self.assertRaises(LocalizationError) as caught:
            self.localize()
        self.assertIn(caught.exception.code, ("NO_MATCH", "INSUFFICIENT_INLIERS"))

    def test_deadline_is_worker_timeout(self):
        lease = DeadlineLease(600)
        lease.deadline = time.monotonic() - 1
        with self.assertRaises(LocalizationError) as caught:
            self.localize(lease)
        self.assertEqual(caught.exception.code, "WORKER_TIMEOUT")

    def test_the_camera_frame_keeps_its_strongest_keypoints_whatever_the_contrast(self):
        made = []

        class Aliked:
            def __init__(self, **conf):
                made.append(conf)

            def eval(self):
                return self

            def to(self, device):
                return self
        localizer_engine.query_extractor(Aliked, "cpu")
        self.assertEqual(made, [{"max_num_keypoints": map_cache.ALIKED_KEYPOINTS, "detection_threshold": 0.}])

    def test_models_load_once_across_requests(self):
        FakeModels.loads = 0
        with patch.object(localizer_engine, "Models", FakeModels):
            engine = Engine(root=self.engine.root)
            try:
                self.assertEqual(FakeModels.loads, 1)
                with patch.object(Engine, "query_sift", return_value=(self.keypoints, self.descriptors)):
                    for _ in range(2):
                        engine.localize(self.frame, MANIFEST, (WIDTH, HEIGHT), attempt=self.attempt)
                self.assertEqual(FakeModels.loads, 1)
            finally:
                engine.pool.shutdown(wait=False, cancel_futures=True)

    def test_solver_overrun_kills_and_recreates_the_pool(self):
        before = self.engine.pool
        started = time.monotonic()
        with self.assertRaises(LocalizationError) as caught:
            self.engine.call(time.sleep, (30,), DeadlineLease(600), .5)
        self.assertEqual(caught.exception.code, "WORKER_TIMEOUT")
        self.assertLess(time.monotonic() - started, 5)
        self.assertIsNot(self.engine.pool, before)
        self.assertEqual(self.engine.call(abs, (-3,), DeadlineLease(600), 30), 3)

    def test_crashed_solver_is_worker_error_and_replaced(self):
        self.assertEqual(self.engine.call(abs, (-1,), DeadlineLease(600), 30), 1)
        pid = next(iter(self.engine.pool._processes))
        with self.assertRaises(LocalizationError) as caught:
            self.engine.call(os.kill, (pid, signal.SIGKILL), DeadlineLease(600), 30)
        self.assertEqual(caught.exception.code, "WORKER_ERROR")
        self.assertEqual(self.engine.call(abs, (-2,), DeadlineLease(600), 30), 2)

    def test_solver_errors_keep_their_code_and_diagnostics(self):
        error = LocalizationError("x", "AMBIGUOUS_POSE", {"inliers": 3})
        with self.assertRaises(LocalizationError) as caught:
            self.engine.call(raise_error, (error,), DeadlineLease(600), 30)
        self.assertEqual((caught.exception.code, caught.exception.diagnostics), ("AMBIGUOUS_POSE", {"inliers": 3}))


class PrewarmTests(unittest.TestCase):
    def test_a_claimed_alignment_preempts_the_prewarm_child(self):
        import subprocess
        import sys
        from room_worker.localizer import Prewarm
        prewarm = Prewarm(Path(tempfile.mkdtemp()))
        prewarm.process = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"], start_new_session=True)
        process = prewarm.process
        started = time.monotonic()
        prewarm.stop()
        self.assertIsNotNone(process.poll())
        self.assertIsNone(prewarm.process)
        self.assertLess(time.monotonic() - started, 5)

    def test_a_running_prewarm_past_its_limit_is_stopped_and_not_retried_at_once(self):
        import subprocess
        import sys
        from room_worker.localizer import Prewarm
        prewarm = Prewarm(Path(tempfile.mkdtemp()))
        prewarm.limit, prewarm.target = 0, Path("/scratch/a/b")
        prewarm.process = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"], start_new_session=True)
        prewarm.tick()
        self.assertIsNone(prewarm.process)
        self.assertIn(str(prewarm.target), prewarm.failed)


def raise_error(error):
    raise error


class MatchingTests(unittest.TestCase):
    def test_cross_checked_ratio_matching_only_into_usable_rows(self):
        random = np.random.default_rng(1)
        reference = map_cache.normalized(random.normal(size=(50, 128)))
        query = map_cache.normalized(np.vstack((reference[[3, 7, 9]] + .01 * random.normal(size=(3, 128)), random.normal(size=(5, 128)))))
        usable = np.ones(50, bool)
        usable[7] = False
        query_indices, reference_indices = match_sift(query, reference, usable, chunk=2)
        self.assertEqual(sorted(zip(query_indices.tolist(), reference_indices.tolist())), [(0, 3), (2, 9)])

    def test_ambiguous_descriptor_fails_the_ratio_test(self):
        random = np.random.default_rng(2)
        base = map_cache.normalized(random.normal(size=(1, 128)))
        reference = np.vstack((base, base * .9999 + 1e-4, map_cache.normalized(random.normal(size=(10, 128)))))
        query = map_cache.normalized(base + .05 * random.normal(size=(1, 128)))
        self.assertEqual(len(match_sift(query, map_cache.normalized(reference[[0, 2, 3]]), np.ones(3, bool))[0]), 1)
        query_indices, _ = match_sift(query, map_cache.normalized(reference), np.ones(len(reference), bool))
        self.assertEqual(len(query_indices), 0)


if __name__ == "__main__":
    unittest.main()
