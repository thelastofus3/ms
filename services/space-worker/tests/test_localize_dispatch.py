import datetime as dt
import json
import os
import subprocess
import sys
import tempfile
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
                                              "ROOM_S3_SECRET_KEY": "s3-secret", "TORCH_HOME": "/models/torch", "ROOM_LOCALIZER_PREWARM_S": "120"})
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

    def test_a_card_busy_until_expiry_is_a_timeout_that_says_so(self):
        with self.assertRaises(loc.LocalizationError) as caught:
            self.dispatch([], None, job=fake_job(age=601), waiting_reason="turn")
        self.assertEqual(caught.exception.code, "WORKER_TIMEOUT")
        self.assertEqual(str(caught.exception), localize_dispatch.BUSY_MESSAGE)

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
                       "ROOM_LOCALIZER_PREWARM_S": "0", "ROOM_LOCALIZER_DEVICE": "cpu", "ROOM_S3_SECRET_KEY": "s3-secret"}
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
