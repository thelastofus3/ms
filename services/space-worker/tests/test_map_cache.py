import os
import tempfile
import time
import unittest
from pathlib import Path

import numpy as np

from room_worker import map_cache
from room_worker.localizer import LocalizationError
from tests.synthetic_room import write_attempt


class MapCacheTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.root = Path(self.folder.name)
        self.attempt, self.points, self.descriptors = write_attempt(self.root / "scratch")
        self.cache_root = self.root / "cache"

    def tearDown(self):
        self.folder.cleanup()

    def test_key_changes_with_source_mtime_and_stays_put_otherwise(self):
        first = map_cache.cache_key(self.attempt)
        self.assertEqual(first, map_cache.cache_key(self.attempt))
        points = self.attempt / "dataset/colmap/sparse/0/points3D.bin"
        stat = points.stat()
        os.utime(points, ns=(stat.st_atime_ns, stat.st_mtime_ns + 1_000_000))
        self.assertNotEqual(first, map_cache.cache_key(self.attempt))

    def test_missing_source_is_map_unavailable(self):
        (self.attempt / "dataset/colmap/sparse/0/images.bin").unlink()
        with self.assertRaises(LocalizationError) as caught:
            map_cache.cache_key(self.attempt)
        self.assertEqual(caught.exception.code, "MAP_UNAVAILABLE")

    def test_ready_marker_is_atomic_and_a_stopped_build_leaves_nothing_usable(self):
        calls = []

        def stop():
            calls.append(1)
            if len(calls) == 3:
                raise LocalizationError("stopped", "CANCELLED")
        with self.assertRaises(LocalizationError):
            map_cache.build(self.attempt, self.cache_root, check=stop)
        self.assertIsNone(map_cache.status(self.cache_root, self.attempt))
        self.assertEqual(list(self.cache_root.glob("*/*/*")), [])
        folder = map_cache.build(self.attempt, self.cache_root)
        self.assertTrue((folder / "ready.json").is_file())
        self.assertEqual(map_cache.status(self.cache_root, self.attempt), "sift")
        self.assertEqual(folder, map_cache.directory(self.cache_root, self.attempt, map_cache.cache_key(self.attempt)))

    def test_a_preempted_aliked_build_resumes_with_the_views_it_already_wrote(self):
        from PIL import Image
        images = self.attempt / "dataset/images"
        images.mkdir(parents=True, exist_ok=True)
        for index in range(6):
            Image.new("RGB", (640, 480)).save(images / f"{index:05d}.jpg")
        extracted, calls = [], []

        class Models:
            def extract(self, path):
                extracted.append(Path(path).name)
                return np.zeros((5, 2), np.float32), np.zeros((5, 128), np.float32), np.array([640, 480])

        def stop():
            calls.append(1)
            if len(calls) == 3:
                raise LocalizationError("stopped", "CANCELLED")
        folder = map_cache.build(self.attempt, self.cache_root)
        (folder / "aliked").mkdir()
        (folder / "aliked/.4.999999.tmp.npz").write_bytes(b"partial")
        with self.assertRaises(LocalizationError):
            map_cache.build(self.attempt, self.cache_root, check=stop, with_aliked=True, models=Models())
        self.assertEqual((len(extracted), map_cache.status(self.cache_root, self.attempt)), (2, "sift"))
        map_cache.build(self.attempt, self.cache_root, with_aliked=True, models=Models())
        self.assertEqual(sorted(extracted), sorted(path.name for path in images.iterdir()))
        self.assertEqual(map_cache.status(self.cache_root, self.attempt), "full")
        self.assertEqual(sorted(path.name for path in (folder / "aliked").iterdir()), [f"{i}.npz" for i in range(1, 7)])

    def test_sigterm_during_a_build_removes_the_partial_folder(self):
        import signal
        import subprocess
        import sys
        script = ("import sys, time; from pathlib import Path; from room_worker import map_cache\n"
                  "def slow(attempt, files, folder, key, progress, check):\n"
                  "    (Path(sys.argv[3]) / 'started').touch(); time.sleep(60)\n"
                  "map_cache.build_sift = slow\n"
                  "map_cache.main(['build', sys.argv[1], '--root', sys.argv[2]])\n")
        package = str(Path(map_cache.__file__).resolve().parent.parent)
        process = subprocess.Popen([sys.executable, "-c", script, str(self.attempt), str(self.cache_root), str(self.root)],
                                   env={**os.environ, "PYTHONPATH": package}, stderr=subprocess.DEVNULL)
        deadline = time.monotonic() + 30
        while not (self.root / "started").exists() and time.monotonic() < deadline:
            time.sleep(.05)
        process.send_signal(signal.SIGTERM)
        self.assertEqual(process.wait(timeout=10), 143)
        self.assertEqual(list(self.cache_root.glob("*/*/*.building-*")), [])

    def test_source_database_is_opened_read_only_in_place(self):
        database = self.attempt / "dataset/colmap/database.db"
        before = (database.stat().st_mtime_ns, database.read_bytes())
        os.chmod(database, 0o444)
        try:
            map_cache.build(self.attempt, self.cache_root)
        finally:
            os.chmod(database, 0o644)
        self.assertEqual(before, (database.stat().st_mtime_ns, database.read_bytes()))
        self.assertEqual(sorted(path.name for path in database.parent.iterdir()), ["database.db", "sparse"])

    def test_cached_arrays_match_the_reconstruction(self):
        cache = map_cache.MapCache(map_cache.build(self.attempt, self.cache_root), self.attempt)
        self.assertEqual(len(cache.image_ids), 6)
        self.assertAlmostEqual(cache.focal_prior, 500 / 640)
        np.testing.assert_allclose(cache.points3D(np.array([1, 7, 400])), self.points[[0, 6, 399]])
        keypoints, descriptors, point_ids = cache.sift(1)
        self.assertEqual(descriptors.dtype, np.uint8)
        self.assertEqual(int((point_ids == -1).sum()), 60)
        seen = point_ids >= 0
        np.testing.assert_array_equal(descriptors[seen], self.descriptors[point_ids[seen] - 1])
        np.testing.assert_allclose(cache.centers[0], [-1, 1.5, 0], atol=1e-9)
        self.assertEqual(sorted(cache.rank(descriptors.astype(np.float32))), sorted(int(i) for i in cache.image_ids))
        self.assertEqual(cache.rank(descriptors.astype(np.float32))[0], 1)

    def test_a_new_revision_replaces_the_old_one(self):
        old = map_cache.build(self.attempt, self.cache_root)
        points = self.attempt / "dataset/colmap/sparse/0/points3D.bin"
        os.utime(points, ns=(points.stat().st_atime_ns, points.stat().st_mtime_ns + 5_000_000))
        new = map_cache.build(self.attempt, self.cache_root)
        self.assertNotEqual(old, new)
        self.assertFalse(old.exists())

    def test_least_recently_used_rooms_are_evicted_to_the_cap(self):
        root = self.root / "lru"
        for index, room in enumerate(("a", "b", "c")):
            folder = root / room / "attempt" / "key"
            folder.mkdir(parents=True)
            (folder / "data.bin").write_bytes(b"x" * 1000)
            (folder / "used").touch()
            moment = time.time() - 1000 + index * 100
            os.utime(folder / "used", (moment, moment))
        map_cache.evict(root, 2500, keep={"a"})
        self.assertEqual(sorted(path.name for path in root.iterdir()), ["a", "c"])
        map_cache.evict(root, 1500)
        self.assertEqual(sorted(path.name for path in root.iterdir()), ["c"])

    def test_diverse_subset_is_deterministic_and_spread(self):
        random = np.random.default_rng(0)
        centers = random.normal(size=(500, 3))
        forwards = random.normal(size=(500, 3))
        forwards /= np.linalg.norm(forwards, axis=1, keepdims=True)
        first = map_cache.diverse_subset(centers, forwards, 40)
        self.assertEqual(first, map_cache.diverse_subset(centers.copy(), forwards.copy(), 40))
        self.assertEqual(len(set(first)), 40)
        features = np.hstack((centers, forwards))
        radius = lambda chosen: np.max(np.min(np.linalg.norm(features[:, None] - features[chosen][None], axis=2), axis=1))
        self.assertLess(radius(first), radius(list(range(40))))
        self.assertEqual(map_cache.diverse_subset(centers[:10], forwards[:10], 40), list(range(10)))


if __name__ == "__main__":
    unittest.main()
