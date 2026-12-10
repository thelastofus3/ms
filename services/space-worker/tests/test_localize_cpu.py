"""Processor fallback of the LHC alignment dispatcher (localize_dispatch.process_cpu): when it runs, the memory guard, the child it
starts, what the row shows, and the engine's in-process solver the child uses."""
import datetime as dt
import json
import os
import signal
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from room_worker import gpu_batch, localize_dispatch
from room_worker import localizer as loc
from room_worker.localize_dispatch import BatchLease, process
from tests.synthetic_room import MANIFEST
from tests.test_localization_codes import FakeDatabase
from tests.test_localize_dispatch import RESULT, FakeStorage, fake_job

GIB = 1024 ** 3


class SqlDatabase(FakeDatabase):
    """FakeDatabase answering by statement: the expiry extension returns the granted expires_at."""

    def __init__(self, expires_at=None, extended=True):
        super().__init__()
        self.expires_at = expires_at or dt.datetime.now(dt.timezone.utc) + dt.timedelta(minutes=21)
        self.extended = extended

    def execute(self, sql, params=()):
        result = super().execute(sql, params)
        if "RETURNING expires_at" in sql:
            answer = {"expires_at": self.expires_at} if self.extended else None
            return SimpleNamespace(fetchone=lambda: answer, fetchall=lambda: [])
        return result


class FakeChild:
    """Stands in for ProcessorRun: answers after `polls` polls (writes result.json unless `outcome` is None), then exits `code`."""
    created = []

    def __init__(self, outcome, polls=2, code=0, on_poll=None):
        self.outcome, self.polls, self.code, self.on_poll = outcome, polls, code, on_poll
        self.stopped, self.peak = False, 300 * 2 ** 20

    def __call__(self, args, log, env):
        self.args, self.log, self.env = args, log, env
        self.folder = Path(args[-1])
        self.request = json.loads((self.folder / "request.json").read_text())
        FakeChild.created.append(self)
        return self

    def poll(self):
        if self.on_poll:
            self.on_poll(self)
        self.polls -= 1
        if self.polls > 0:
            return None
        if self.outcome is not None and not (self.folder / "result.json").exists():
            (self.folder / "result.json").write_text(json.dumps(self.outcome))
        return self.code

    def stop(self):
        self.stopped = True


def refused(args, cwd, log, env=None, tick=None, waiting=None, **options):
    """gpu_batch.run while the lab's gate refuses the card (another tenant holds its memory)."""
    waiting("busy")
    tick()
    raise AssertionError("the wait must end in GPU_BUSY")


class CpuFallbackTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        environment = patch.dict(os.environ, {"ROOM_LOCALIZER_WORK": self.folder.name, "ROOM_DATABASE_DSN": "postgresql://rooms:db-secret@x/rooms",
                                              "ROOM_S3_SECRET_KEY": "s3-secret", "ROOM_LOCALIZER_PREWARM_S": "120", "ROOM_LOCALIZER_CPU_AFTER_S": "0",
                                              "ROOM_LOCALIZER_CPU_TIMEOUT_S": "1200", "ROOM_LOCALIZER_DEVICE": "auto"})
        environment.start()
        self.addCleanup(environment.stop)
        self.storage = FakeStorage()
        self.prepared = []

    def dispatch(self, child, gpu=refused, headroom=(2 * GIB,), database=None, job=None):
        job = job or fake_job()
        database = database or SqlDatabase()
        values = list(headroom)
        lease = BatchLease(job)

        def prepare_alignment(*_):
            self.prepared.append(1)
            return MANIFEST, Path("/scratch/room/attempt"), b"jpeg-bytes"
        with patch.object(loc, "connect", database), patch.object(loc, "prepare_alignment", side_effect=prepare_alignment), \
             patch.object(localize_dispatch, "memory_headroom", side_effect=lambda: values.pop(0) if len(values) > 1 else values[0]), \
             patch.object(localize_dispatch.time, "sleep"):
            try:
                process(self.storage, job, lease, run=gpu, cpu=child)
            finally:
                lease.done.set()
        return database, lease

    def test_a_refused_card_hands_the_alignment_to_the_processor_and_says_so(self):
        child = FakeChild({"result": json.loads(json.dumps(RESULT)), "timings": {"load_room_map": 70000, "match_room": 300000}})
        database, lease = self.dispatch(child)
        # The child: the same job module, one thread everywhere, PnP in-process, no prewarm, no secrets.
        self.assertEqual([str(arg) for arg in child.args[1:3]], ["-m", "room_worker.localize_job"])
        env = child.env
        for name in ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS", "ROOM_LOCALIZER_TORCH_THREADS", "ROOM_LOCALIZER_THREADS"):
            self.assertEqual(env[name], "1", name)
        self.assertEqual((env["ROOM_LOCALIZER_DEVICE"], env["ROOM_LOCALIZER_INLINE_SOLVER"], env["ROOM_LOCALIZER_COLD_TIMEOUT_S"]), ("cpu", "1", "1200"))
        self.assertEqual(env["ROOM_LOCALIZER_OOM_SCORE_ADJ"], "1000")
        self.assertNotIn("secret", json.dumps(env))
        self.assertEqual(child.request["prewarmSeconds"], 0.)
        self.assertAlmostEqual(child.request["expiresAt"], database.expires_at.timestamp() - localize_dispatch.MARGIN, delta=1)
        self.assertGreater(child.request["lifetime"], 1200)
        self.assertTrue(child.stopped)
        # The row: expiry extended by the budget, then the processor notice (device "cpu"), then READY.
        extend = [params for sql, params in database.calls if "RETURNING expires_at" in sql]
        self.assertEqual(extend[0][1], 1200 + 2 * localize_dispatch.MARGIN)
        notices = [params[0] for sql, params in database.calls if "progress=progress ||" in sql and params[0].get("unit") == "processor"]
        self.assertEqual(notices[0]["device"], "cpu")
        self.assertIn("Running on the server processor because the graphics card is busy", notices[0]["activity"])
        self.assertRegex(notices[0]["activity"], r"about 2[01] min")
        sql, params = database.calls[-1]
        self.assertIn("state='READY'", sql)
        self.assertEqual(params[2]["match_room"], 300000)
        self.assertEqual(self.storage.deleted, ["frames/f.jpg"])
        self.assertGreater(lease.deadline - time.monotonic(), 1100, "the lease follows the extended expiry")

    def test_progress_and_stage_changes_keep_the_processor_marker(self):
        def report(child):
            (child.folder / "progress.json").write_text(json.dumps({"stage": "match_room", "timings": {"load_room_map": 5}, "deadlineAt": 99,
                                                                     "progress": {"completed": 3, "total": 48, "unit": "room views compared", "activity": "Matching"}}))
        database, _ = self.dispatch(FakeChild({"result": json.loads(json.dumps(RESULT)), "timings": {}}, polls=3, on_poll=report))
        stage = [params for sql, params in database.calls if "SET stage=%s" in sql]
        self.assertEqual(stage[0][0], "match_room")
        self.assertEqual(stage[0][1]["device"], "cpu")
        progress = [params[0] for sql, params in database.calls if "progress=progress ||" in sql and params[0].get("completed") == 3]
        self.assertEqual(progress[0]["device"], "cpu")

    def test_gpu_mode_never_falls_back(self):
        os.environ["ROOM_LOCALIZER_DEVICE"] = "gpu"
        os.environ["ROOM_LOCALIZER_GPU_WAIT_S"] = "0"
        child = FakeChild({"result": RESULT})
        with self.assertRaises(loc.LocalizationError) as caught:
            self.dispatch(child)
        self.assertEqual(caught.exception.code, "GPU_BUSY")
        self.assertFalse(hasattr(child, "args"))

    def test_cpu_mode_never_asks_for_the_card(self):
        os.environ["ROOM_LOCALIZER_DEVICE"] = "cpu"
        database, _ = self.dispatch(FakeChild({"result": json.loads(json.dumps(RESULT)), "timings": {}}), gpu=lambda *a, **k: self.fail("no GPU job"))
        self.assertIn("state='READY'", database.calls[-1][0])

    def test_a_job_that_started_on_the_card_is_not_repeated_on_the_processor(self):
        def started_then_busy(args, cwd, log, env=None, tick=None, waiting=None, **options):
            (Path(args[-1]) / "progress.json").write_text(json.dumps({"stage": "load_room_map", "timings": {}}))
            tick()
            raise loc.LocalizationError("busy", "GPU_BUSY")
        child = FakeChild({"result": RESULT})
        with self.assertRaises(loc.LocalizationError):
            self.dispatch(child, gpu=started_then_busy)
        self.assertFalse(hasattr(child, "args"))

    def test_too_little_memory_refuses_before_anything_is_written(self):
        os.environ["ROOM_LOCALIZER_DEVICE"] = "cpu"
        child = FakeChild({"result": RESULT})
        with self.assertRaises(loc.LocalizationError) as caught:
            self.dispatch(child, headroom=(500 * 2 ** 20,))
        self.assertEqual(caught.exception.code, "SERVER_BUSY")
        self.assertIn("500 MB free, about 900 MB needed", str(caught.exception))
        self.assertFalse(hasattr(child, "args"))
        self.assertEqual(self.prepared, [], "neither the frame nor the request reach the disk")

    def test_memory_running_low_during_the_run_stops_the_child(self):
        child = FakeChild(None, polls=10)
        with self.assertRaises(loc.LocalizationError) as caught:
            self.dispatch(child, headroom=(2 * GIB, 2 * GIB, 50 * 2 ** 20))
        self.assertEqual(caught.exception.code, "SERVER_BUSY")
        self.assertTrue(child.stopped)

    def test_a_child_killed_without_an_answer_is_server_busy(self):
        with self.assertRaises(loc.LocalizationError) as caught:
            self.dispatch(FakeChild(None, polls=1, code=-signal.SIGKILL))
        self.assertEqual(caught.exception.code, "SERVER_BUSY")
        with self.assertRaises(RuntimeError):
            self.dispatch(FakeChild(None, polls=1, code=1))

    def test_a_cancelled_alignment_is_not_extended(self):
        with self.assertRaises(loc.LocalizationError) as caught:
            self.dispatch(FakeChild({"result": RESULT}), database=SqlDatabase(extended=False))
        self.assertEqual(caught.exception.code, "CANCELLED")

    def test_queued_alignments_are_kept_alive_and_told_why_they_wait(self):
        database, _ = self.dispatch(FakeChild({"result": json.loads(json.dumps(RESULT)), "timings": {}}, polls=3))
        kept = [(sql, params) for sql, params in database.calls if "WHERE state='QUEUED' AND expires_at>now()" in sql and "progress" in sql]
        self.assertEqual(len(kept), 1)
        self.assertIn("created_at+interval '55 minutes'", kept[0][0])
        self.assertEqual(kept[0][1][0]["activity"], localize_dispatch.QUEUE_ACTIVITY)

    def test_the_dispatch_wrapper_fails_a_server_busy_alignment_with_its_code(self):
        database = SqlDatabase()
        with patch.object(loc, "connect", database), patch.object(localize_dispatch, "memory_headroom", return_value=100 * 2 ** 20), \
             patch.object(localize_dispatch, "wait_for_gpu", side_effect=loc.LocalizationError("busy", "GPU_BUSY")):
            self.assertFalse(localize_dispatch.dispatch(self.storage, fake_job(), cpu=FakeChild({"result": RESULT})))
        failed = [params for sql, params in database.calls if "state='FAILED'" in sql]
        self.assertEqual(failed[0][1], "SERVER_BUSY")
        self.assertTrue(failed[0][0].startswith("The server's graphics card is busy and the server has too little free memory"), failed[0][0])


class MemoryHeadroomTests(unittest.TestCase):
    def tree(self, files):
        root = Path(tempfile.mkdtemp())
        self.addCleanup(lambda: __import__("shutil").rmtree(root, ignore_errors=True))
        for name, text in files.items():
            (root / name).parent.mkdir(parents=True, exist_ok=True)
            (root / name).write_text(text)
        return root / "cg", root / "proc"

    def test_the_tenant_slice_limit_counts_and_inactive_cache_is_reclaimable(self):
        mib = 2 ** 20
        cgroup, proc = self.tree({"proc/self/cgroup": "0::/tenant.slice/room-localizer.scope\n",
                                  "cg/tenant.slice/room-localizer.scope/memory.max": "max\n",
                                  "cg/tenant.slice/room-localizer.scope/memory.current": f"{400 * mib}\n",
                                  "cg/tenant.slice/memory.max": f"{2048 * mib}\n", "cg/tenant.slice/memory.current": f"{1500 * mib}\n",
                                  "cg/tenant.slice/memory.stat": f"anon 1000\ninactive_file {300 * mib}\nactive_file 5\n",
                                  "cg/memory.current": "1\n",
                                  "proc/meminfo": "MemTotal: 32000000 kB\nMemAvailable: 16000000 kB\n"})
        self.assertEqual(localize_dispatch.memory_headroom(cgroup, proc), (2048 - 1500 + 300) * mib)

    def test_memory_high_and_mem_available_also_limit(self):
        cgroup, proc = self.tree({"proc/self/cgroup": "0::/\n", "cg/memory.max": "4000000000\n", "cg/memory.high": "3000000000\n",
                                  "cg/memory.current": "1000000000\n", "proc/meminfo": "MemAvailable: 500000 kB\n"})
        self.assertEqual(localize_dispatch.memory_headroom(cgroup, proc), 500000 * 1024)
        cgroup, proc = self.tree({"proc/self/cgroup": "0::/\n", "cg/memory.max": "4000000000\n", "cg/memory.high": "3000000000\n",
                                  "cg/memory.current": "1000000000\n"})
        self.assertEqual(localize_dispatch.memory_headroom(cgroup, proc), 2000000000)

    def test_nothing_readable_is_unknown(self):
        cgroup, proc = self.tree({})
        self.assertIsNone(localize_dispatch.memory_headroom(cgroup, proc))


class DeviceModeTests(unittest.TestCase):
    def test_modes(self):
        for value, mode in (("", "auto"), ("auto", "auto"), ("GPU", "gpu"), ("cuda", "gpu"), ("cpu", "cpu"), ("bogus", "auto")):
            with patch.dict(os.environ, {"ROOM_LOCALIZER_DEVICE": value}):
                self.assertEqual(localize_dispatch.device_mode(), mode, value)

    def test_the_gpu_job_always_gets_auto(self):
        with patch.dict(os.environ, {"ROOM_LOCALIZER_DEVICE": "gpu"}):
            self.assertEqual(localize_dispatch.environment()["ROOM_LOCALIZER_DEVICE"], "auto")

    def test_auto_waits_briefly_for_the_card(self):
        with patch.dict(os.environ, {"ROOM_LOCALIZER_DEVICE": "auto", "ROOM_LOCALIZER_GPU_WAIT_S": "60", "ROOM_LOCALIZER_CPU_AFTER_S": "20"}):
            self.assertEqual(BatchLease(fake_job()).limit, 20)
        with patch.dict(os.environ, {"ROOM_LOCALIZER_DEVICE": "gpu", "ROOM_LOCALIZER_GPU_WAIT_S": "60"}):
            self.assertEqual(BatchLease(fake_job()).limit, 60)


class ProcessorRunTests(unittest.TestCase):
    @unittest.skipUnless(os.name == "posix", "process groups and /proc")
    def test_a_real_child_is_niced_measured_and_stopped_with_its_group(self):
        import sys
        with tempfile.TemporaryDirectory() as folder:
            code = "import os, time; print(os.nice(0), flush=True); x = bytearray(64 * 1024 * 1024); time.sleep(30)"
            child = localize_dispatch.ProcessorRun([sys.executable, "-c", code], Path(folder) / "child.log", dict(os.environ))
            deadline = time.monotonic() + 10
            while child.poll() is None and child.peak < 64 * 2 ** 20 and time.monotonic() < deadline:
                time.sleep(.1)
            self.assertGreaterEqual(child.peak, 64 * 2 ** 20)
            child.stop()
            self.assertIsNotNone(child.process.poll())
            self.assertEqual((Path(folder) / "child.log").read_text().split()[0], "19")


class AlikedSizeTests(unittest.TestCase):
    def test_processor_features_have_their_own_cache_folder(self):
        from room_worker import map_cache
        with patch.dict(os.environ, {"ROOM_LOCALIZER_ALIKED_RESIZE": "640"}):
            self.assertEqual((map_cache.aliked_resize(), map_cache.aliked_name()), (640, "aliked-640"))
        with patch.dict(os.environ, {"ROOM_LOCALIZER_ALIKED_RESIZE": "1024"}):
            self.assertEqual(map_cache.aliked_name(), "aliked")
        with patch.dict(os.environ, {"ROOM_LOCALIZER_ALIKED_RESIZE": "junk"}):
            self.assertEqual(map_cache.aliked_resize(), 1024)
        self.assertEqual(localize_dispatch.cpu_environment()["ROOM_LOCALIZER_ALIKED_RESIZE"], "512")


class InlineSolverTests(unittest.TestCase):
    def test_the_engine_solves_in_process_without_a_pool(self):
        from room_worker.localizer_engine import DeadlineLease, Engine
        with patch.dict(os.environ, {"ROOM_LOCALIZER_INLINE_SOLVER": "1"}):
            engine = Engine(root=tempfile.mkdtemp(), load=False)
        self.assertIsNone(engine.pool)
        self.assertEqual(engine.call(sum, ([1, 2, 3],), DeadlineLease(), 5), 6)
        with self.assertRaises(loc.LocalizationError) as caught:
            engine.call(lambda: 1 / 0, (), DeadlineLease(), 5)
        self.assertEqual(caught.exception.code, "WORKER_ERROR")
        engine.reset_pool()
        self.assertIsNone(engine.pool)


if __name__ == "__main__":
    unittest.main()
