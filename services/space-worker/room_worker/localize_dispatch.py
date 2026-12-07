"""Camera alignment on a server whose graphics card only batch jobs see (LHC): the room-localizer's database side, light enough for
that tenant (1 CPU, 2 GB, 128 tasks with the web site; no torch, no pycolmap here). localize_job does the matching in a GPU job.

Per alignment: claim it like the localizer, check the room version, put the frame and the request (attempt dir, manifest, live
size, expiry) on the data disk, run one job through gpu_batch (one job at a time with the room and avatar workers), mirror its
stages, timings and progress into the row, and publish its result or coded error exactly as the localizer does. The frame is
deleted locally and in storage as soon as the job has answered (it may show people).
The card is shared with hours-long room and avatar builds: an alignment that finds one holding it (gpu_batch.holder) fails at once
with GPU_BUSY, before its frame touches the disk; it waits at most ROOM_LOCALIZER_GPU_WAIT_S (60 s) for brief holders (another
alignment finishing its map cache) and for free memory on the shared card, so one alignment never blocks the next one for long.
A finished job keeps completing the room's map cache only while no other alignment is queued (it is told to stop via <dir>/stop).
Liveness: a row in room_service_heartbeats (name room_localizer) every 30 s; the API offers automatic location only while it is fresh.
Usage: python -m room_worker.localize_dispatch
"""
import json
import logging
import os
import re
import shutil
import sys
import tempfile
import time
from pathlib import Path

from psycopg.types.json import Jsonb

from . import gpu_batch
from . import localizer as loc

LOGGER = logging.getLogger("room-camera-localizer")
STAGES = ("load_room_map", "extract_features", "match_room", "estimate_pose", "validate_pose")
# The job's own deadline is this much before the ten-minute expiry, so its coded result (even a timeout) is still published.
MARGIN = 20
KEEP_LOGS = 40
HEARTBEAT_S = 30
WAITING = {"turn": "Waiting for the server's graphics card: a room or avatar build is running",
           "brief": "Waiting for the server's graphics card: another camera alignment is finishing",
           "busy": "Waiting for the server's graphics card: other work on the server is using its memory"}
HOLDERS = {"room": "a room build", "avatar": "an avatar build", "build": "a room or avatar build", "unknown": "a room or avatar build"}


def busy_message(holder=None, reason=None):
    """GPU_BUSY text naming what holds the card (gpu_batch.holder), or the shared card's memory (reason "busy")."""
    if reason == "busy":
        return "The server's shared graphics card is in use by other work on the server; try again later, or match four floor points."
    if holder == "alignment":
        return "The server's graphics card stayed busy with another camera alignment; try again in a minute."
    return f"The server's graphics card is busy with {HOLDERS.get(holder, HOLDERS['build'])}; try again later, or match four floor points."


def gpu_wait_limit():
    return max(0., float(os.environ.get("ROOM_LOCALIZER_GPU_WAIT_S", "60")))


_last_beat = [0.]


def beat(force=False):
    """Marks this dispatcher alive for the API (room.localizer.heartbeat=db): at most every 30 s, failures only logged."""
    now = time.monotonic()
    if not gpu_batch.enabled() or not force and now - _last_beat[0] < HEARTBEAT_S:
        return
    _last_beat[0] = now
    try:
        with loc.connect() as db:
            db.execute("""INSERT INTO room_service_heartbeats(name,beat_at) VALUES('room_localizer',now())
                ON CONFLICT (name) DO UPDATE SET beat_at=now()""")
    except Exception:
        LOGGER.warning("Localizer heartbeat could not be written")


def room_build_running():
    with loc.connect() as db:
        return db.execute("SELECT 1 FROM room_jobs WHERE state='RUNNING' AND lease_until>now() LIMIT 1").fetchone() is not None


def wait_for_gpu(lease, limit=None):
    """Before the frame is written: fails at once (GPU_BUSY) while a room or avatar build holds the card's slot; waits at most `limit`
    seconds for a brief holder (another alignment's map-cache prewarm, a worker that names no kind and no room build is running)."""
    limit = gpu_wait_limit() if limit is None else limit
    end = time.monotonic() + limit
    while True:
        holder = gpu_batch.holder() if gpu_batch.enabled() else None
        if holder is None:
            return
        if holder in ("room", "avatar", "build") or holder == "unknown" and room_build_running():
            raise loc.LocalizationError(busy_message("room" if holder == "unknown" else holder), "GPU_BUSY")
        if time.monotonic() >= end:
            raise loc.LocalizationError(busy_message(holder), "GPU_BUSY")
        lease.wait("brief")
        lease.check()
        beat()
        time.sleep(1)


def work_root():
    return Path(os.environ.get("ROOM_LOCALIZER_WORK") or Path(tempfile.gettempdir()) / "room-localize")


def cache_root():
    return Path(os.environ.get("ROOM_LOCALIZER_CACHE") or work_root() / "cache")


def read_json(path):
    try:
        return json.loads(Path(path).read_text())
    except (OSError, ValueError):
        return None


class BatchLease(loc.AlignmentLease):
    """The localizer's lease (heartbeat, expiry, cancellation) with stages and timings taken from the job's progress file."""

    def __init__(self, job):
        super().__init__(job)
        self.job_timings, self.started, self.stage_name, self.seen, self.waiting = {}, None, "load_room_map", None, None
        self.published, self.waiting_since, self.limit = False, None, gpu_wait_limit()

    def close(self):
        # queued (creation -> claim), wait_gpu (claim -> the job's first report), then the job's own stages.
        waited = (self.started if self.started is not None else time.monotonic()) - self.claimed
        return {**self.timings, "wait_gpu": int(round(waited * 1000)), **self.job_timings}

    def wait(self, reason):
        if self.waiting_since is None:
            self.waiting_since = time.monotonic()
        if reason != self.waiting:
            self.waiting = reason
            self.progress(0, 1, "graphics card", WAITING.get(reason, WAITING["busy"]), force=True)

    def check_wait(self):
        """GPU_BUSY while waiting for the card's slot when a build took it, and once the job has waited `limit` seconds without
        starting (memory of the shared card, a brief holder that stays): the next alignment must not queue behind it."""
        if self.started is not None or self.waiting_since is None:
            return
        holder = gpu_batch.holder() if self.waiting == "turn" and gpu_batch.enabled() else None
        if holder in ("room", "avatar", "build"):
            raise loc.LocalizationError(busy_message(holder), "GPU_BUSY")
        if time.monotonic() - self.waiting_since >= self.limit:
            raise loc.LocalizationError(busy_message(holder or ("build" if self.waiting == "turn" else None), self.waiting), "GPU_BUSY")

    def mirror(self, status):
        if self.started is None:
            self.started = time.monotonic()
        self.job_timings = {name: int(value) for name, value in (status.get("timings") or {}).items() if isinstance(value, (int, float))}
        if isinstance(status.get("deadlineAt"), int):
            self.deadline_at = status["deadlineAt"]
        stage = status.get("stage")
        if stage in STAGES and stage != self.stage_name:
            self.stage_name = stage
            now = int(time.time() * 1000)
            with loc.connect() as db:
                updated = db.execute("""UPDATE room_camera_alignments SET stage=%s,progress=%s,timings=%s,updated_at=now()
                    WHERE id=%s AND lease_token=%s AND state='RUNNING' AND lease_until>now()
                    AND created_at>now()-interval '10 minutes' RETURNING id""",
                    (stage, Jsonb({"startedAt": now, "updatedAt": now, **self.deadline_field()}), Jsonb(self.close()),
                     self.job["id"], self.job["lease_token"])).fetchone()
            if not updated:
                self.stopped.set()
                self.check()
        progress = status.get("progress")
        if isinstance(progress, dict) and progress != self.seen:
            self.seen = progress
            self.progress(progress.get("completed", 0), progress.get("total", 0), progress.get("unit", ""), progress.get("activity", ""), force=True)


def publish(storage, job, lease, folder, outcome):
    """Writes the job's answer like the localizer: READY with result/diagnostics/timings, or FAILED with its code."""
    lease.published = True
    (folder / "frame.jpg").unlink(missing_ok=True)
    loc.remove_frame(storage, job)
    lease.job_timings = {name: int(value) for name, value in (outcome.get("timings") or {}).items() if isinstance(value, (int, float))}
    if isinstance(outcome.get("result"), dict):
        lease.check()
        loc.save_result(job, outcome["result"], lease.close())
        LOGGER.info("Camera alignment completed")
        return
    error = outcome.get("error") if isinstance(outcome.get("error"), dict) else {}
    code = error.get("code") if error.get("code") in loc.CODES else "WORKER_ERROR"
    message = error.get("message") if isinstance(error.get("message"), str) and code != "WORKER_ERROR" else loc.WORKER_ERROR_MESSAGE
    diagnostics = error.get("diagnostics") if isinstance(error.get("diagnostics"), dict) else None
    LOGGER.warning("Camera alignment stopped (%s): %s", code, message)
    loc.fail(job, code, message, diagnostics, lease.close())


def environment():
    """What the job needs; database and storage secrets stay out of its script (gpu_batch.PASSED)."""
    values = {"PYTHONPATH": str(Path(__file__).resolve().parents[1]), "ROOM_LOCALIZER_DEVICE": os.environ.get("ROOM_LOCALIZER_DEVICE", "auto"),
              "TMPDIR": str(work_root() / "tmp"), "ROOM_LOCALIZER_CACHE": str(cache_root())}
    # This process runs with one BLAS thread (tenant task limit); the job has 6 CPUs.
    values["OMP_NUM_THREADS"] = values["OPENBLAS_NUM_THREADS"] = os.environ.get("ROOM_LOCALIZER_JOB_THREADS", "4")
    torch_home = os.environ.get("ROOM_LOCALIZER_TORCH_HOME") or os.environ.get("TORCH_HOME")
    if torch_home:
        values["ROOM_LOCALIZER_TORCH_HOME"] = torch_home
    for name in ("ROOM_LOCALIZER_CACHE_GIB", "ROOM_LOCALIZER_WARM_TIMEOUT_S", "ROOM_LOCALIZER_COLD_TIMEOUT_S", "ROOM_LOCALIZER_TORCH_THREADS",
                 "ROOM_LOCALIZER_THREADS"):
        if name in os.environ:
            values[name] = os.environ[name]
    return values


def queued_alignment():
    with loc.connect() as db:
        return db.execute("""SELECT 1 FROM room_camera_alignments WHERE state='QUEUED' AND created_at>now()-interval '10 minutes'
            LIMIT 1""").fetchone() is not None


def process(storage, job, lease, run=None):
    run = run or gpu_batch.run
    wait_for_gpu(lease)
    manifest, attempt, image = loc.prepare_alignment(storage, job)
    folder = work_root() / str(job["id"])
    shutil.rmtree(folder, ignore_errors=True)
    folder.mkdir(parents=True)
    (work_root() / "tmp").mkdir(exist_ok=True)
    (folder / "frame.jpg").write_bytes(image)
    request = {"attempt": str(attempt), "manifest": manifest, "liveSize": [job["image_width"], job["image_height"]],
               "expiresAt": job["created_at"].timestamp() + 600 - MARGIN, "cacheRoot": str(cache_root()),
               "prewarmSeconds": float(os.environ.get("ROOM_LOCALIZER_PREWARM_S", "120"))}
    (folder / "request.json").write_text(json.dumps(request))
    looked = [0.]

    def tick():
        beat()
        if lease.published:
            # The job only completes the map cache now; another alignment waiting for the card ends that at once.
            if time.monotonic() - looked[0] >= 3 and not (folder / "stop").exists():
                looked[0] = time.monotonic()
                try:
                    if queued_alignment():
                        (folder / "stop").touch()
                        LOGGER.info("Map cache prewarm stopped: another alignment is queued")
                except Exception:
                    LOGGER.warning("Could not look for queued alignments")
            return
        lease.check()
        lease.check_wait()
        status = read_json(folder / "progress.json")
        if isinstance(status, dict):
            lease.mirror(status)
        outcome = read_json(folder / "result.json")
        if isinstance(outcome, dict):
            publish(storage, job, lease, folder, outcome)

    logs = work_root() / "logs"
    try:
        result = run([sys.executable, "-m", "room_worker.localize_job", folder], folder, logs / f"{job['id']}.log", env=environment(),
                     tick=tick, waiting=lease.wait, poll=1., busy_retry=15., kind="alignment")
    except loc.LocalizationError as error:
        if error.code == "WORKER_TIMEOUT" and lease.started is None and lease.waiting:
            holder = gpu_batch.holder() if lease.waiting == "turn" and gpu_batch.enabled() else None
            raise loc.LocalizationError(busy_message(holder or ("build" if lease.waiting == "turn" else None), lease.waiting), "GPU_BUSY") from error
        raise
    finally:
        prune_logs(logs)
    if not lease.published:
        outcome = read_json(folder / "result.json")
        if isinstance(outcome, dict):
            publish(storage, job, lease, folder, outcome)
        elif result.out_of_memory:
            raise loc.LocalizationError("Camera alignment ran out of memory in the GPU job. Retry; use manual floor matching if it keeps failing.", "WORKER_ERROR")
        else:
            raise RuntimeError(f"The alignment GPU job ended without an answer (exit status {result.returncode}, {result.outcome})")


def prune_logs(logs):
    try:
        old = sorted(logs.glob("*.log"), key=lambda path: path.stat().st_mtime)[:-KEEP_LOGS]
    except OSError:
        return
    for path in old:
        path.unlink(missing_ok=True)


def clean_leftovers():
    """Folders of alignments a previous dispatcher left behind (stopped mid-job): their frames must not stay on the disk."""
    root = work_root()
    root.mkdir(parents=True, exist_ok=True)
    for path in root.iterdir():
        if re.fullmatch(r"[0-9a-fA-F-]{36}", path.name):
            shutil.rmtree(path, ignore_errors=True)


def dispatch(storage, job, run=None):
    """One claimed alignment: published, or failed with its code; its frame leaves storage and the disk either way."""
    lease = None
    try:
        lease = BatchLease(job)
        with lease:
            process(storage, job, lease, run=run)
    except Exception as error:
        coded = isinstance(error, loc.LocalizationError)
        if coded:
            LOGGER.warning("Camera alignment stopped (%s): %s", error.code, error)
        else:
            LOGGER.warning("Camera alignment stopped (%s: %s)", type(error).__name__, error)
        try:
            loc.fail(job, error.code if coded else "WORKER_ERROR", str(error) if coded else loc.WORKER_ERROR_MESSAGE,
                     error.diagnostics if coded else None, lease.close() if lease else None)
        except Exception:
            LOGGER.warning("Alignment failure will be recovered after its lease expires")
        return False
    finally:
        loc.remove_frame(storage, job)
        shutil.rmtree(work_root() / str(job["id"]), ignore_errors=True)
    return True


def main():
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    if not gpu_batch.enabled():
        raise RuntimeError("The alignment dispatcher needs ROOM_GPU_BATCH (the GPU batch directory)")
    storage = loc.storage_client()
    clean_leftovers()
    LOGGER.info("Camera alignment dispatcher ready: GPU batch jobs in %s, map cache in %s", gpu_batch.directory(), cache_root())
    while True:
        beat()
        try:
            loc.expire_and_clean(storage)
            job = loc.claim()
        except Exception as error:
            LOGGER.warning("Alignment queue unavailable (%s)", type(error).__name__)
            job = None
        if job is None:
            time.sleep(3)
            continue
        if not dispatch(storage, job):
            time.sleep(3)


if __name__ == "__main__":
    main()
