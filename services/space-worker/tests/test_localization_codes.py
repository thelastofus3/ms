import datetime as dt
import sys
import tempfile
import time
import unittest
import uuid
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np
import pycolmap

import room_worker.localizer as localizer
from room_worker.localizer import LocalizationError, attempt_directory, metric_geometry, register_image, run_command, validated_registration


class CopyLease:
    def __init__(self, seconds=600):
        self.deadline = time.monotonic() + seconds
        self.stages = []
    def check(self):
        if time.monotonic() >= self.deadline:
            raise LocalizationError("timed out", "WORKER_TIMEOUT")
    def stage(self, name):
        self.stages.append(name)
    def progress(self, *args, **kwargs):
        pass


class FakeDatabase:
    """Stands in for connect(): records (sql, params) and answers each query from `answers` (default: a row)."""
    def __init__(self, answers=None):
        self.calls, self.answers = [], list(answers or [])
    def __call__(self):
        return self
    def __enter__(self):
        return self
    def __exit__(self, *_):
        return False
    def execute(self, sql, params=()):
        # Jsonb payloads are copied now: the lease keeps mutating its timings dict.
        self.calls.append((sql, [dict(value.obj) if isinstance(getattr(value, "obj", None), dict) else getattr(value, "obj", value) for value in params]))
        answer = self.answers.pop(0) if self.answers else {"id": 1}
        return SimpleNamespace(fetchone=lambda: answer, fetchall=lambda: [])


class Gates(unittest.TestCase):
    def setUp(self):
        self.camera = pycolmap.Camera(model="SIMPLE_RADIAL", width=640, height=480, params=[500., 320., 240., .01])
        self.rotation = np.diag([1., -1., -1.])
        self.manifest = {"worldFromReconstruction": np.eye(4).flatten(order="F").tolist(),
                         "navigation": {"floorY": 0., "boundary": [[0, 0], [4, 0], [4, 4], [0, 4]]}}
        self.pose = np.column_stack((self.rotation, [-2., 1.5, 3.])).tolist()

    def evidence(self, count=150):
        rng = np.random.default_rng(3)
        world = np.column_stack((rng.uniform(-1, 5, 4 * count), rng.uniform(0, 3, 4 * count), rng.uniform(-4, 0, 4 * count)))
        local = world @ self.rotation.T + [-2., 1.5, 3.]
        pixels = np.asarray(self.camera.img_from_cam(local))
        inside = (pixels[:, 0] > 5) & (pixels[:, 0] < 635) & (pixels[:, 1] > 5) & (pixels[:, 1] < 475)
        return pixels[inside][:count], world[inside][:count]

    def result(self, inliers, errors=1., params=None):
        return {"pose": self.pose, "params": params or self.camera.params.tolist(), "inliers": inliers, "errors": [errors] * sum(inliers)}

    def code(self, call):
        with self.assertRaises(LocalizationError) as caught:
            call()
        return caught.exception

    def test_success_carries_diagnostics_overlay_and_geometry_fields(self):
        pixels, world = self.evidence(300)
        final = validated_registration(self.result([True] * 300), pixels, self.manifest, (640, 480), (1280, 960), room_points=world, references_checked=16)
        diagnostics, geometry = final["diagnostics"], final["geometry"]
        self.assertEqual((diagnostics["method"], diagnostics["inliers"], diagnostics["matches"], diagnostics["inlierRatio"]), ("sift_pnp", 300, 300, 1.))
        self.assertEqual((diagnostics["referencesChecked"], diagnostics["intrinsicsSource"]), (16, "self_fitted"))
        self.assertAlmostEqual(diagnostics["reprojectionRmsePx"], 2.)
        self.assertGreaterEqual(diagnostics["coverage"]["cells"], 4)
        self.assertEqual(len(diagnostics["overlay"]), 150)
        overlay = np.asarray(diagnostics["overlay"])
        self.assertTrue(((overlay >= 0) & (overlay <= 1)).all())
        np.testing.assert_allclose(overlay[:, :2], overlay[:, 2:], atol=1e-3)
        self.assertEqual((geometry["method"], geometry["inlierRatio"], geometry["intrinsicsSource"]), ("sift_pnp", 1., "self_fitted"))
        self.assertTrue(geometry["localizedAt"].endswith("Z"))
        dt.datetime.fromisoformat(geometry["localizedAt"].replace("Z", "+00:00"))

    def test_count_ratio_and_rms_gates_are_insufficient_inliers_with_numbers(self):
        # count < 30, ratio < 0.2 with enough inliers, RMS > 5 px
        for inliers, rms in (([True] * 29 + [False] * 121, 1.), ([True] * 35 + [False] * 165, 1.), ([True] * 150, 6.)):
            pixels, _ = self.evidence(len(inliers))
            error = self.code(lambda: validated_registration(self.result(inliers, rms), pixels, self.manifest, (640, 480), (640, 480)))
            self.assertEqual(error.code, "INSUFFICIENT_INLIERS")
            self.assertEqual((error.diagnostics["inliers"], error.diagnostics["matches"]), (sum(inliers), len(inliers)))

    def test_narrow_coverage_is_ambiguous_pose(self):
        pixels, _ = self.evidence(150)
        error = self.code(lambda: validated_registration(self.result([True] * 150), 300 + pixels * .02, self.manifest, (640, 480), (640, 480)))
        self.assertEqual(error.code, "AMBIGUOUS_POSE")
        self.assertIn("coverage", error.diagnostics)

    def test_metric_gates(self):
        def geometry(center=(2., 1.5, 3.), camera=None, manifest=None):
            pose = pycolmap.Rigid3d(pycolmap.Rotation3d(self.rotation), -self.rotation @ np.asarray(center))
            return lambda: metric_geometry(camera or self.camera, pose, manifest or self.manifest, (640, 480), 80, .7)
        self.assertEqual(self.code(geometry((2., -.2, 3.))).code, "AMBIGUOUS_POSE")
        self.assertEqual(self.code(geometry((2., 7., 3.))).code, "AMBIGUOUS_POSE")
        self.assertEqual(self.code(geometry((20., 1.5, 3.))).code, "AMBIGUOUS_POSE")
        bent = {**self.manifest, "worldFromReconstruction": np.diag([1., 2., 1., 1.]).flatten(order="F").tolist()}
        self.assertEqual(self.code(geometry(manifest=bent)).code, "MAP_UNAVAILABLE")
        lens = pycolmap.Camera(model="SIMPLE_RADIAL", width=640, height=480, params=[500., 320., 240., 1.5])
        self.assertEqual(self.code(geometry(camera=lens)).code, "INTRINSICS_MISSING")
        zoom = pycolmap.Camera(model="SIMPLE_RADIAL", width=640, height=480, params=[50., 320., 240., 0.])
        self.assertEqual(self.code(geometry(camera=zoom)).code, "INTRINSICS_MISSING")
        unstable = pycolmap.Camera(model="SIMPLE_RADIAL", width=640, height=480, params=[400., 320., 240., -.5])
        self.assertEqual(self.code(geometry(camera=unstable)).code, "INTRINSICS_MISSING")
        fisheye = pycolmap.Camera(model="PINHOLE", width=640, height=480, params=[500., 500., 320., 240.])
        self.assertEqual(self.code(geometry(camera=fisheye)).code, "INTRINSICS_MISSING")

    def test_metric_rejection_inside_validation_keeps_the_hypothesis_numbers(self):
        pixels, world = self.evidence(150)
        error = self.code(lambda: validated_registration(self.result([True] * 150, params=[500., 320., 240., 1.5]), pixels, self.manifest, (640, 480), (640, 480)))
        self.assertEqual((error.code, error.diagnostics["inliers"]), ("INTRINSICS_MISSING", 150))

    def test_unidentifiable_map_is_map_unavailable(self):
        error = self.code(lambda: attempt_directory("outputs/x/manifest.json", str(uuid.uuid4()), Path("/scratch")))
        self.assertEqual(error.code, "MAP_UNAVAILABLE")

    def test_too_few_landmarks_and_missing_query_are_no_match(self):
        import sqlite3
        references = SimpleNamespace(images={}, points3D={})
        with tempfile.TemporaryDirectory() as folder:
            database = Path(folder) / "database.db"
            with sqlite3.connect(database) as writer:
                writer.execute("CREATE TABLE images (image_id INTEGER, name TEXT)")
                writer.execute("CREATE TABLE keypoints (image_id INTEGER, rows INTEGER, cols INTEGER, data BLOB)")
                writer.execute("INSERT INTO images VALUES (1, 'query.jpg')")
                writer.execute("INSERT INTO keypoints VALUES (1, 40, 2, ?)", (np.zeros((40, 2), np.float32).tobytes(),))
            self.assertEqual(self.code(lambda: localizer.correspondences(database, references, "other.jpg")).code, "NO_MATCH")
            error = self.code(lambda: localizer.correspondences(database, references, "query.jpg"))
            self.assertEqual((error.code, error.diagnostics), ("NO_MATCH", {"matches": 0}))

    def test_bad_frame_is_invalid_frame(self):
        from PIL import Image
        references = SimpleNamespace(images={}, cameras={})
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            for name, size, live in (("frame.png", (640, 480), (640, 480)), ("crop.jpg", (640, 480), (640, 360))):
                Image.new("RGB", size).save(root / name)
                with patch.object(localizer, "copy_reference", return_value=(root / "database.db", references)):
                    error = self.code(lambda: register_image(root, root / name, self.manifest, live, root, CopyLease()))
                self.assertEqual(error.code, "INVALID_FRAME")


class Lease(unittest.TestCase):
    def job(self, age=2.):
        return {"id": uuid.uuid4(), "lease_token": uuid.uuid4(), "created_at": dt.datetime.now(dt.timezone.utc) - dt.timedelta(seconds=age)}

    def test_deadline_is_worker_timeout_and_lost_lease_is_cancelled(self):
        lease = localizer.AlignmentLease(self.job(age=601))
        with self.assertRaises(LocalizationError) as caught:
            lease.check()
        self.assertEqual(caught.exception.code, "WORKER_TIMEOUT")
        lease = localizer.AlignmentLease(self.job())
        lease.stopped.set()
        with self.assertRaises(LocalizationError) as caught:
            lease.check()
        self.assertEqual(caught.exception.code, "CANCELLED")

    def test_timings_close_stages_in_order_and_accumulate_reentered_stages(self):
        clock = [1000.]
        fake_time = SimpleNamespace(monotonic=lambda: clock[0], time=time.time)
        database = FakeDatabase()
        with patch.object(localizer, "time", fake_time), patch.object(localizer, "connect", database):
            lease = localizer.AlignmentLease(self.job(age=2.))
            for name, seconds in (("load_room_map", 1.5), ("extract_features", .25), ("match_room", 2.), ("estimate_pose", .5),
                                  ("match_room", 1.), ("validate_pose", .1)):
                lease.stage(name)
                clock[0] += seconds
            timings = lease.close()
        self.assertEqual(list(timings), ["queued", "load_room_map", "extract_features", "match_room", "estimate_pose", "validate_pose"])
        self.assertAlmostEqual(timings["queued"], 2000, delta=300)
        self.assertEqual([timings[name] for name in list(timings)[1:]], [1500, 250, 3000, 500, 100])
        updates = [params for sql, params in database.calls if "timings=" in sql]
        self.assertEqual(len(updates), 6)
        # Each stage write carries the durations of the stages closed so far.
        self.assertEqual(list(updates[2][2]), ["queued", "load_room_map", "extract_features"])
        self.assertEqual(lease.close(), timings)


class Commands(unittest.TestCase):
    def run_child(self, code, timeout=30):
        with tempfile.TemporaryDirectory() as folder:
            with self.assertRaises(LocalizationError) as caught:
                run_command([sys.executable, "-c", code], Path(folder), CopyLease(), timeout, "Generic safe message.")
        return caught.exception

    def test_command_limit_is_worker_timeout(self):
        error = self.run_child("import time; time.sleep(10)", timeout=.6)
        self.assertEqual((error.code, str(error)), ("WORKER_TIMEOUT", "Generic safe message."))

    def test_child_error_file_propagates_code_message_and_diagnostics(self):
        error = self.run_child("import sys; from room_worker.localizer import LocalizationError, write_error; "
                               "write_error(LocalizationError('Too few.', 'INSUFFICIENT_INLIERS', {'inliers': 21})); sys.exit(1)")
        self.assertEqual((error.code, str(error), error.diagnostics), ("INSUFFICIENT_INLIERS", "Too few.", {"inliers": 21}))

    def test_learned_child_reports_its_coded_failure(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            child = root / "child.py"
            child.write_text("import room_worker.learned_localizer as learned\n"
                             "def run(*_):\n    raise learned.loc.LocalizationError('Static background could not validate.', 'NO_MATCH', {'inliers': 12})\n"
                             "learned.run = run\nlearned.main(['a', 'b', 'c'])\n")
            with self.assertRaises(LocalizationError) as caught:
                run_command([sys.executable, child], root, CopyLease(), 60, "Generic safe message.")
        self.assertEqual((caught.exception.code, caught.exception.diagnostics), ("NO_MATCH", {"inliers": 12}))

    def test_crash_without_coded_error_is_worker_error_with_generic_message(self):
        error = self.run_child("raise SystemExit(3)")
        self.assertEqual((error.code, str(error)), ("WORKER_ERROR", "Generic safe message."))
        error = self.run_child("import sys; from room_worker.localizer import write_error; write_error(KeyError('/private/path')); sys.exit(1)")
        self.assertEqual((error.code, str(error)), ("WORKER_ERROR", "Generic safe message."))


class Persistence(unittest.TestCase):
    job = {"id": 7, "lease_token": "t", "job_id": "j", "scene_version": 3, "manifest_key": "outputs/m.json", "frame_key": "f", "image_width": 640, "image_height": 480}

    def test_fail_always_writes_a_known_code(self):
        database = FakeDatabase()
        with patch.object(localizer, "connect", database):
            localizer.fail(self.job, "BOGUS", "message", {"inliers": 3}, {"queued": 5})
            localizer.fail(self.job, "NO_MATCH", "message")
        self.assertEqual(database.calls[0][1][1], "WORKER_ERROR")
        self.assertEqual(database.calls[0][1][2:4], [{"inliers": 3}, {"queued": 5}])
        self.assertEqual(database.calls[1][1][1:4], ["NO_MATCH", None, None])
        self.assertIn("error_code=%s", database.calls[0][0])

    def test_expiry_and_lapsed_leases_are_timeouts_like_the_api(self):
        database = FakeDatabase()
        with patch.object(localizer, "connect", database):
            localizer.expire_and_clean(None)
        self.assertIn("error_code='WORKER_TIMEOUT'", database.calls[0][0])
        self.assertNotIn("WORKER_ERROR", database.calls[0][0])

    def process(self, answers, manifest=None):
        lease = CopyLease()
        lease.close = lambda: {"queued": 1}
        database = FakeDatabase(answers)
        manifest = manifest or {"ready": True, "version": 3, "units": "meters"}
        result = {"geometry": {}, "homography": [], "points": [], "fitErrorMeters": 0., "diagnostics": {"inliers": 40}}
        with patch.object(localizer, "connect", database), patch.object(localizer, "attempt_directory", return_value=Path("/x")), \
             patch.object(localizer, "read_private", side_effect=lambda storage, key, limit: __import__("json").dumps(manifest).encode() if key == "outputs/m.json" else b"jpeg"), \
             patch.object(localizer, "register_image", return_value=result):
            localizer.process_alignment(None, self.job, lease)
        return database

    def test_changed_room_version_is_scene_mismatch(self):
        current = {"version": 3, "ready": True, "manifest_key": "outputs/m.json"}
        for version in ({**current, "version": 4}, {**current, "ready": False}):
            with self.assertRaises(LocalizationError) as caught:
                self.process([version, None])
            self.assertEqual(caught.exception.code, "SCENE_MISMATCH")
        with self.assertRaises(LocalizationError) as caught:
            self.process([current, None], {"ready": True, "version": 2, "units": "meters"})
        self.assertEqual(caught.exception.code, "SCENE_MISMATCH")
        with self.assertRaises(LocalizationError) as caught:
            self.process([current, None], {"ready": False, "version": 3, "units": "meters"})
        self.assertEqual(caught.exception.code, "MAP_UNAVAILABLE")
        # The final guarded write misses: a newer room version proves the mismatch, otherwise the lease was lost.
        with self.assertRaises(LocalizationError) as caught:
            self.process([current, None, None, None])
        self.assertEqual(caught.exception.code, "SCENE_MISMATCH")
        with self.assertRaises(LocalizationError) as caught:
            self.process([current, None, None, {"?column?": 1}])
        self.assertEqual(caught.exception.code, "CANCELLED")

    def test_success_stores_diagnostics_and_timings_apart_from_the_result(self):
        current = {"version": 3, "ready": True, "manifest_key": "outputs/m.json"}
        database = self.process([current, None, {"id": 7}])
        sql, params = database.calls[-1]
        self.assertIn("diagnostics=%s,timings=%s", sql)
        self.assertNotIn("diagnostics", params[0])
        self.assertEqual(params[1:3], [{"inliers": 40}, {"queued": 1}])


if __name__ == "__main__":
    unittest.main()
