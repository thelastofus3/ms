import datetime as dt
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch

from room_worker import gpu_batch, localize_dispatch
from room_worker import localizer as loc
from room_worker.localize_dispatch import BatchLease, process
from tests.synthetic_room import MANIFEST
from tests.test_gpu_batch import FakeLab
from tests.test_localization_codes import FakeDatabase

ROOT = Path(__file__).resolve().parents[1]
RESULT = {"geometry": {"method": "sift_pnp"}, "homography": [1, 0, 0, 0, 1, 0, 0, 0, 1], "points": [], "fitErrorMeters": 0.,
          "diagnostics": {"inliers": 120, "cache": "warm"}}


class FakeStorage:
    def __init__(self):
        self.deleted = []

    def delete_object(self, Bucket, Key):
        self.deleted.append(Key)


def fake_job(age=5.):
    return {"id": uuid.uuid4(), "lease_token": uuid.uuid4(), "job_id": "j", "scene_version": 1, "manifest_key": "outputs/m.json",
            "frame_key": "frames/f.jpg", "image_width": 640, "image_height": 480,
            "created_at": dt.datetime.now(dt.timezone.utc) - dt.timedelta(seconds=age)}


def fake_run(steps, outcome, calls, out_of_memory=False, waiting_reason="busy"):
    """gpu_batch.run as the job would answer: reports `steps` into progress.json, then writes result.json (unless None)."""
    def run(args, cwd, log, env=None, tick=None, waiting=None, **options):
        folder = Path(args[-1])
        calls.append({"args": args, "env": env, "request": json.loads((folder / "request.json").read_text()),
                      "frame": (folder / "frame.jpg").read_bytes()})
        if waiting_reason:
            waiting(waiting_reason)
        for status in steps:
            (folder / "progress.json").write_text(json.dumps(status))
            tick()
        if outcome is not None:
            (folder / "result.json").write_text(json.dumps(outcome))
            tick()
            calls[-1]["frame_after_answer"] = (folder / "frame.jpg").exists()
        return gpu_batch.Result(-9 if out_of_memory else 0, "oom-kill" if out_of_memory else "success")
    return run


class DispatchTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        environment = patch.dict(os.environ, {"ROOM_LOCALIZER_WORK": self.folder.name, "ROOM_DATABASE_DSN": "postgresql://rooms:db-secret@x/rooms",
                                              "ROOM_S3_SECRET_KEY": "s3-secret", "TORCH_HOME": "/models/torch", "ROOM_LOCALIZER_PREWARM_S": "120",
                                              "ROOM_LOCALIZER_DEVICE": "gpu"})  # the batch job itself; the processor fallback has its own tests
        environment.start()
        self.addCleanup(environment.stop)
        self.storage, self.calls = FakeStorage(), []

    def dispatch(self, steps, outcome, job=None, answers=None, **options):
        job = job or fake_job()
        database = FakeDatabase(answers)
        lease = BatchLease(job)
        with patch.object(loc, "connect", database), \
             patch.object(loc, "prepare_alignment", return_value=(MANIFEST, Path("/scratch/room/attempt"), b"jpeg-bytes")):
            try:
                process(self.storage, job, lease, run=fake_run(steps, outcome, self.calls, **options))
            finally:
                lease.done.set()
        return database, lease

    def test_request_on_disk_progress_mirrored_and_result_published_like_the_localizer(self):
        steps = [{"stage": "load_room_map", "timings": {}, "progress": {"completed": 0, "total": 1, "unit": "room map", "activity": "Loading"}},
                 {"stage": "match_room", "timings": {"load_room_map": 900, "extract_features": 300}, "deadlineAt": 123,
                  "progress": {"completed": 20, "total": 60, "unit": "reference views checked", "activity": "Comparing"}}]
        outcome = {"result": json.loads(json.dumps(RESULT)), "timings": {"load_room_map": 900, "extract_features": 300, "match_room": 2000, "validate_pose": 40}}
        database, _ = self.dispatch(steps, outcome)
        call = self.calls[0]
        self.assertEqual(call["frame"], b"jpeg-bytes")
        self.assertEqual(call["args"][1:3], ["-m", "room_worker.localize_job"])
        request = call["request"]
        self.assertEqual((request["attempt"], request["liveSize"], request["manifest"]), ("/scratch/room/attempt", [640, 480], MANIFEST))
        self.assertEqual(request["prewarmSeconds"], 120.)
        self.assertLess(request["expiresAt"], fake_job(0)["created_at"].timestamp() + 600)
        self.assertNotIn("secret", json.dumps(call["env"]))
        self.assertEqual(call["env"]["ROOM_LOCALIZER_TORCH_HOME"], "/models/torch")
        self.assertEqual(call["env"]["ROOM_LOCALIZER_DEVICE"], "auto")
        self.assertFalse(call["frame_after_answer"], "the frame leaves the disk when the job has answered")
        self.assertEqual(self.storage.deleted, ["frames/f.jpg"])
        stage_writes = [params for sql, params in database.calls if "SET stage=%s" in sql]
        self.assertEqual([params[0] for params in stage_writes], ["match_room"])
        self.assertEqual(stage_writes[0][1]["deadlineAt"], 123)
        progress = [params[0] for sql, params in database.calls if "progress=progress ||" in sql]
        self.assertEqual(progress[0]["activity"], localize_dispatch.WAITING["busy"])
        self.assertEqual(progress[-1]["completed"], 20)
        sql, params = database.calls[-1]
        self.assertIn("state='READY'", sql)
        self.assertNotIn("diagnostics", params[0])
        self.assertEqual(params[1], RESULT["diagnostics"])
        self.assertEqual(list(params[2])[:2], ["queued", "wait_gpu"])
        self.assertEqual(params[2]["match_room"], 2000)

    def test_a_coded_job_error_fails_the_alignment_with_its_code_and_numbers(self):
        outcome = {"error": {"code": "INSUFFICIENT_INLIERS", "message": "Too few consistent room matches.", "diagnostics": {"inliers": 12}},
                   "timings": {"load_room_map": 5}}
        database, _ = self.dispatch([], outcome)
        sql, params = database.calls[-1]
        self.assertIn("state='FAILED'", sql)
        self.assertEqual(params[:3], ["Too few consistent room matches.", "INSUFFICIENT_INLIERS", {"inliers": 12}])
        self.assertEqual(params[3]["load_room_map"], 5)

    def test_an_uncoded_job_error_gets_the_generic_message(self):
        database, _ = self.dispatch([], {"error": {"code": "WORKER_ERROR", "message": None, "diagnostics": None}})
        self.assertEqual(database.calls[-1][1][:2], [loc.WORKER_ERROR_MESSAGE, "WORKER_ERROR"])

    def test_a_job_without_an_answer_is_a_worker_error(self):
        with self.assertRaises(loc.LocalizationError) as caught:
            self.dispatch([], None, out_of_memory=True)
        self.assertEqual(caught.exception.code, "WORKER_ERROR")
        with self.assertRaises(RuntimeError):
            self.dispatch([], None)

    def test_a_card_busy_until_expiry_is_gpu_busy_that_says_why(self):
        with self.assertRaises(loc.LocalizationError) as caught:
            self.dispatch([], None, job=fake_job(age=601), waiting_reason="turn")
        self.assertEqual(caught.exception.code, "GPU_BUSY")
        self.assertIn("busy with a room or avatar build", str(caught.exception))
        with self.assertRaises(loc.LocalizationError) as caught:
            self.dispatch([], None, job=fake_job(age=601), waiting_reason="busy")
        self.assertEqual(caught.exception.code, "GPU_BUSY")
        self.assertIn("other work on the server", str(caught.exception))

    def test_waiting_longer_than_the_limit_for_free_card_memory_is_gpu_busy(self):
        def run(args, cwd, log, env=None, tick=None, waiting=None, **options):
            waiting("busy")
            lease.waiting_since -= 61
            tick()
            raise AssertionError("tick must stop the wait")
        job, lease = fake_job(), None
        lease = BatchLease(job)
        with patch.object(loc, "connect", FakeDatabase()), \
             patch.object(loc, "prepare_alignment", return_value=(MANIFEST, Path("/scratch/room/attempt"), b"jpeg-bytes")):
            try:
                with self.assertRaises(loc.LocalizationError) as caught:
                    process(self.storage, job, lease, run=run)
            finally:
                lease.done.set()
        self.assertEqual(caught.exception.code, "GPU_BUSY")

    def test_after_publishing_a_queued_alignment_ends_the_map_cache_prewarm(self):
        def run(args, cwd, log, env=None, tick=None, waiting=None, **options):
            folder = Path(args[-1])
            (folder / "result.json").write_text(json.dumps({"result": json.loads(json.dumps(RESULT)), "timings": {}}))
            tick()
            tick()
            self.assertFalse((folder / "stop").exists())
            tick()
            calls.append((folder / "stop").exists())
            return gpu_batch.Result(0, "success")
        calls, job = [], fake_job()
        lease = BatchLease(job)
        # publish: frame marked deleted, READY update; first look: nothing queued; next look (3 s later): one queued.
        database = FakeDatabase([{"id": 1}, {"id": 1}, None, {"x": 1}])
        with patch.object(loc, "connect", database), \
             patch.object(loc, "prepare_alignment", return_value=(MANIFEST, Path("/scratch/room/attempt"), b"jpeg-bytes")), \
             patch.object(localize_dispatch.time, "monotonic", side_effect=[float(i * 5) for i in range(100)]):
            try:
                process(self.storage, job, lease, run=run)
            finally:
                lease.done.set()
        self.assertEqual(calls, [True])

    def test_a_lost_lease_stops_the_job_as_cancelled(self):
        steps = [{"stage": "match_room", "timings": {}}]
        with self.assertRaises(loc.LocalizationError) as caught:
            self.dispatch(steps, None, answers=[{"id": 1}, None], waiting_reason="busy")
        self.assertEqual(caught.exception.code, "CANCELLED")

    def test_leftover_alignment_folders_are_removed_at_start(self):
        leftover = Path(self.folder.name) / str(uuid.uuid4())
        leftover.mkdir()
        (leftover / "frame.jpg").write_bytes(b"x")
        (Path(self.folder.name) / "cache").mkdir()
        localize_dispatch.clean_leftovers()
        self.assertFalse(leftover.exists())
        self.assertTrue((Path(self.folder.name) / "cache").exists())


class GpuSlotTests(unittest.TestCase):
    """The card's slot is held by another process: a build fails the alignment at once, a brief holder is waited for <= the limit."""

    def setUp(self):
        temp = Path(tempfile.mkdtemp())
        self.addCleanup(lambda: __import__("shutil").rmtree(temp, ignore_errors=True))
        self.gpu, self.work = temp / "gpu", temp / "work"
        self.gpu.mkdir()
        environment = patch.dict(os.environ, {"ROOM_GPU_BATCH": str(self.gpu), "ROOM_GPU_STATE": str(temp), "ROOM_LOCALIZER_WORK": str(self.work),
                                              "ROOM_LOCALIZER_GPU_WAIT_S": "1.5", "ROOM_LOCALIZER_DEVICE": "gpu"})
        environment.start()
        self.addCleanup(environment.stop)

    def hold(self, kind, pid=None):
        """Holds dispatch.lock like another worker (flock is per open file, so this process counts as another holder)."""
        import fcntl
        lock = open(self.gpu / "dispatch.lock", "a")
        fcntl.flock(lock, fcntl.LOCK_EX)
        if kind:
            (self.gpu / "holder.json").write_text(json.dumps({"kind": kind, "pid": pid or os.getpid(), "since": 0}))
        self.addCleanup(lock.close)
        return lock

    def test_holder_names_who_has_the_card(self):
        self.assertIsNone(gpu_batch.holder())
        lock = self.hold("room")
        self.assertEqual(gpu_batch.holder(), "room")
        (self.gpu / "holder.json").write_text(json.dumps({"kind": "avatar", "pid": 2 ** 22 + 12345, "since": 0}))
        self.assertEqual(gpu_batch.holder(), "unknown", "a dead holder's file does not count")
        lock.close()
        self.assertIsNone(gpu_batch.holder())

    def test_a_build_holding_the_card_fails_the_alignment_at_once_and_its_frame_is_deleted(self):
        self.hold("avatar")
        storage, database, job = FakeStorage(), FakeDatabase(), fake_job()
        prepared = []
        with patch.object(loc, "connect", database), patch.object(loc, "prepare_alignment", side_effect=lambda *a: prepared.append(1)):
            started = time.monotonic()
            self.assertFalse(localize_dispatch.dispatch(storage, job, run=lambda *a, **k: self.fail("no GPU job")))
        self.assertLess(time.monotonic() - started, 1)
        failed = [params for sql, params in database.calls if "state='FAILED'" in sql]
        self.assertEqual(failed[0][1], "GPU_BUSY")
        self.assertEqual(failed[0][0], "The server's graphics card is busy with an avatar build; try again later, or match four floor points.")
        self.assertEqual(prepared, [], "nothing is read or written for an alignment that cannot run")
        self.assertEqual(storage.deleted, ["frames/f.jpg"])
        self.assertFalse((self.work / str(job["id"])).exists())

    def test_an_unnamed_holder_while_a_room_job_runs_is_a_room_build(self):
        self.hold(None)
        with patch.object(loc, "connect", FakeDatabase([{"x": 1}])):
            lease = BatchLease(fake_job())
            with self.assertRaises(loc.LocalizationError) as caught:
                localize_dispatch.wait_for_gpu(lease)
        self.assertEqual(caught.exception.code, "GPU_BUSY")
        self.assertIn("room build", str(caught.exception))

    def test_a_brief_holder_is_waited_for_at_most_the_limit(self):
        lock = self.hold("alignment")
        database = FakeDatabase()
        with patch.object(loc, "connect", database):
            lease = BatchLease(fake_job())
            started = time.monotonic()
            with self.assertRaises(loc.LocalizationError) as caught:
                localize_dispatch.wait_for_gpu(lease)
            self.assertGreaterEqual(time.monotonic() - started, 1.4)
            self.assertEqual(caught.exception.code, "GPU_BUSY")
            self.assertEqual(lease.waiting, "brief")
            import threading
            threading.Timer(.5, lock.close).start()
            localize_dispatch.wait_for_gpu(BatchLease(fake_job()))
        progress = [params[0] for sql, params in database.calls if "progress=progress ||" in sql]
        self.assertEqual(progress[0]["activity"], "Waiting for the server's graphics card: another camera alignment is finishing")

    def test_the_heartbeat_marks_the_dispatcher_alive(self):
        database = FakeDatabase()
        with patch.object(loc, "connect", database):
            localize_dispatch.beat(force=True)
            localize_dispatch.beat()
        beats = [sql for sql, _ in database.calls if "room_service_heartbeats" in sql]
        self.assertEqual(len(beats), 1)
        self.assertIn("ON CONFLICT (name) DO UPDATE SET beat_at=now()", beats[0])


class EndToEndTests(unittest.TestCase):
    """Dispatcher -> real gpu_batch protocol (FakeLab runs the job script) -> real localize_job: a coded answer comes back."""

    def test_a_featureless_frame_comes_back_as_a_coded_failure(self):
        from PIL import Image
        from tests.synthetic_room import write_attempt
        temp = Path(tempfile.mkdtemp())
        gpu, state = temp / "gpu", temp / "state"
        gpu.mkdir(), state.mkdir()
        attempt, _, _ = write_attempt(temp / "scratch")
        frame = temp / "frame.jpg"
        Image.new("RGB", (640, 480), (90, 90, 90)).save(frame, "JPEG")
        environment = {"ROOM_GPU_BATCH": str(gpu), "ROOM_GPU_STATE": str(state), "ROOM_LOCALIZER_WORK": str(temp / "work"),
                       "ROOM_LOCALIZER_PREWARM_S": "0", "ROOM_LOCALIZER_DEVICE": "gpu", "ROOM_S3_SECRET_KEY": "s3-secret"}
        lab = FakeLab(gpu, state)
        lab.start()
        self.addCleanup(lab.done.set)
        job, database = fake_job(), FakeDatabase()
        lease = BatchLease(job)
        with patch.dict(os.environ, environment), patch.object(loc, "connect", database), \
             patch.object(loc, "prepare_alignment", return_value=(json.loads(json.dumps({**MANIFEST})), attempt, frame.read_bytes())):
            try:
                process(FakeStorage(), job, lease)
            finally:
                lease.done.set()
        sql, params = database.calls[-1]
        self.assertIn("state='FAILED'", sql)
        self.assertEqual(params[1], "NO_MATCH")
        self.assertIn("load_room_map", params[3])
        self.assertNotIn("s3-secret", (gpu / "run").read_text())
        self.assertFalse((temp / "work" / str(job["id"]) / "frame.jpg").exists())


class ImportTests(unittest.TestCase):
    def test_the_dispatcher_imports_neither_torch_nor_pycolmap(self):
        code = ("import sys, room_worker.localize_dispatch; heavy = {'torch', 'pycolmap', 'lightglue', 'scipy'} & set(sys.modules); "
                "assert not heavy, heavy")
        subprocess.run([sys.executable, "-c", code], cwd=ROOT, check=True, timeout=60)


if __name__ == "__main__":
    unittest.main()
