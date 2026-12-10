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
Processor fallback (ROOM_LOCALIZER_DEVICE=auto, the default; cpu = always, gpu = never): when the card is refused or held by a build,
the same localize_job runs here as a child process (nice 19, one thread everywhere, PnP in-process, no pools) with a budget of
ROOM_LOCALIZER_CPU_TIMEOUT_S (20 min): the alignment's expires_at is extended for it and the row says so (progress.device = "cpu").
It starts only with ROOM_LOCALIZER_CPU_MIN_FREE_MB (900) of cgroup memory to spare (else SERVER_BUSY, nothing written), the child is
the OOM killer's first choice (oom_score_adj 1000) and is stopped below ROOM_LOCALIZER_CPU_FLOOR_MB (100) of headroom, so the web
site beside it is never the victim. One processor alignment at a time (this loop, plus <work>/cpu.lock against a second dispatcher);
alignments queued meanwhile are kept alive and told why they wait.
Liveness: a row in room_service_heartbeats (name room_localizer) every 30 s; the API offers automatic location only while it is fresh.
Usage: python -m room_worker.localize_dispatch
"""
import datetime as dt
import json
import logging
import os
import re
import shutil
import signal
import subprocess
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
CPU_ACTIVITY = "Running on the server processor because the graphics card is busy: can take up to about {minutes} min"
QUEUE_ACTIVITY = "Waiting: another camera alignment is running on the server processor"
ACTIVE = [False]  # set by main(): this process is the dispatcher (heartbeat also without ROOM_GPU_BATCH, processor-only mode)


def device_mode():
    """ROOM_LOCALIZER_DEVICE for the dispatcher: auto (GPU job, processor when the card is busy), gpu (GPU only) or cpu (processor only)."""
    value = os.environ.get("ROOM_LOCALIZER_DEVICE", "auto").strip().lower()
    return {"cuda": "gpu", "gpu": "gpu", "cpu": "cpu"}.get(value, "auto")


def cpu_budget():
    return max(60., float(os.environ.get("ROOM_LOCALIZER_CPU_TIMEOUT_S", "1200")))


def megabytes(name, default):
    return int(float(os.environ.get(name, default)) * 1024 * 1024)


def _read_int(path):
    try:
        value = Path(path).read_text().strip()
    except OSError:
        return None
    return int(value) if value.isdigit() else None


def _inactive_file(folder):
    try:
        for line in (Path(folder) / "memory.stat").read_text().splitlines():
            name, _, value = line.partition(" ")
            if name == "inactive_file" and value.strip().isdigit():
                return int(value)
    except OSError:
        pass
    return 0


def memory_headroom(cgroup_root="/sys/fs/cgroup", proc="/proc"):
    """Bytes this process's cgroup tree still allows: the smallest (memory.max or memory.high) - (memory.current - inactive file
    cache) over its cgroup and every ancestor with a limit (the LHC tenant slice holds the limit, not the leaf), also capped by
    MemAvailable. None when nothing can be read (not Linux)."""
    found = []
    try:
        lines = Path(proc, "self/cgroup").read_text().splitlines()
        relative = next(line.split("::", 1)[1] for line in lines if line.startswith("0::"))
    except (OSError, StopIteration, IndexError):
        relative = None
    if relative is not None:
        root = Path(cgroup_root)
        folder = root / relative.strip().lstrip("/")
        while True:
            limits = [value for value in (_read_int(folder / "memory.max"), _read_int(folder / "memory.high")) if value is not None]
            current = _read_int(folder / "memory.current")
            if limits and current is not None:
                found.append(min(limits) - max(0, current - _inactive_file(folder)))
            if folder == root or root not in folder.parents:
                break
            folder = folder.parent
    try:
        for line in Path(proc, "meminfo").read_text().splitlines():
            if line.startswith("MemAvailable:"):
                found.append(int(line.split()[1]) * 1024)
    except (OSError, ValueError, IndexError):
        pass
    return min(found) if found else None


def server_busy_message(headroom, needed):
    busy = "The server's graphics card is busy and the server" if device_mode() == "auto" else "The server"
    return (f"{busy} has too little free memory to align the camera on its processor right now "
            f"({max(0, headroom) // 2 ** 20} MB free, about {needed // 2 ** 20} MB needed). Try again in a few minutes, or match four floor points.")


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
    if not (gpu_batch.enabled() or ACTIVE[0]) or not force and now - _last_beat[0] < HEARTBEAT_S:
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
        self.device = None
        if device_mode() == "auto":
            # The processor can take over: do not wait long for a card that other tenants fill.
            self.limit = min(self.limit, max(0., float(os.environ.get("ROOM_LOCALIZER_CPU_AFTER_S", "20"))))

    def deadline_field(self):
        return {**super().deadline_field(), **({"device": self.device} if self.device else {})}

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
                    AND expires_at>now() RETURNING id""",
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
    # Inside the GPU job "auto" is the card it sees; the dispatcher's own setting chooses GPU job vs processor.
    values = {"PYTHONPATH": str(Path(__file__).resolve().parents[1]), "ROOM_LOCALIZER_DEVICE": "auto",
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
        return db.execute("""SELECT 1 FROM room_camera_alignments WHERE state='QUEUED' AND expires_at>now()
            LIMIT 1""").fetchone() is not None


def keep_queue_alive():
    """Alignments queued behind a processor run: kept from expiring (never past 55 min after creation) and told why they wait."""
    with loc.connect() as db:
        db.execute("""UPDATE room_camera_alignments SET expires_at=GREATEST(expires_at,LEAST(created_at+interval '55 minutes',now()+interval '3 minutes')),
            progress=progress || %s,updated_at=now() WHERE state='QUEUED' AND expires_at>now()""",
            (Jsonb({"activity": QUEUE_ACTIVITY, "updatedAt": int(time.time() * 1000)}),))


def prepare(storage, job, lease, expires_at, **extra):
    """The alignment folder with frame.jpg and request.json (the job's expiry `expires_at`, epoch seconds)."""
    manifest, attempt, image = loc.prepare_alignment(storage, job)
    folder = work_root() / str(job["id"])
    shutil.rmtree(folder, ignore_errors=True)
    folder.mkdir(parents=True)
    (work_root() / "tmp").mkdir(exist_ok=True)
    (folder / "frame.jpg").write_bytes(image)
    request = {"attempt": str(attempt), "manifest": manifest, "liveSize": [job["image_width"], job["image_height"]],
               "expiresAt": expires_at - MARGIN, "lifetime": lease.lifetime, "cacheRoot": str(cache_root()),
               "prewarmSeconds": float(os.environ.get("ROOM_LOCALIZER_PREWARM_S", "120")), **extra}
    (folder / "request.json").write_text(json.dumps(request))
    return folder


def ticker(storage, job, lease, folder):
    """What runs every second while a job (GPU or processor) works: heartbeat, lease, progress mirror, publishing its answer."""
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
    return tick


def process(storage, job, lease, run=None, cpu=None):
    """GPU batch job; with ROOM_LOCALIZER_DEVICE=auto a busy card (GPU_BUSY before the job started) hands over to the processor."""
    mode = device_mode()
    if mode != "cpu":
        try:
            return process_gpu(storage, job, lease, run=run)
        except loc.LocalizationError as error:
            if mode != "auto" or error.code != "GPU_BUSY" or lease.started is not None or lease.published:
                raise
            LOGGER.info("Graphics card busy (%s): aligning on the processor", error)
    return process_cpu(storage, job, lease, run=cpu)


def process_gpu(storage, job, lease, run=None):
    run = run or gpu_batch.run
    wait_for_gpu(lease)
    folder = prepare(storage, job, lease, loc.expiry(job).timestamp())
    tick = ticker(storage, job, lease, folder)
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


def cpu_environment():
    """The processor child: the GPU job's variables, one thread everywhere (1 CPU and 128 tasks for the whole tenant), PnP
    in-process, the processor budget for warm and cold maps; no database or storage secrets (it needs neither)."""
    values = {key: value for key, value in os.environ.items() if gpu_batch.PASSED.match(key)}
    values.update(environment())
    budget = str(int(cpu_budget()))
    values.update({"ROOM_LOCALIZER_DEVICE": "cpu", "OMP_NUM_THREADS": "1", "OPENBLAS_NUM_THREADS": "1", "MKL_NUM_THREADS": "1",
                   "NUMEXPR_NUM_THREADS": "1", "ROOM_LOCALIZER_TORCH_THREADS": "1", "ROOM_LOCALIZER_THREADS": "1",
                   "ROOM_LOCALIZER_INLINE_SOLVER": "1", "ROOM_LOCALIZER_WARM_TIMEOUT_S": budget, "ROOM_LOCALIZER_COLD_TIMEOUT_S": budget,
                   "PYTHONUNBUFFERED": "1", "ROOM_LOCALIZER_OOM_SCORE_ADJ": "1000",
                   # ALIKED at 512 px on one core: the whole job peaks at ~0.8 GB (0.95 GB at 640, 2.4 GB at 1024); own cache folder (map_cache.aliked_name).
                   "ROOM_LOCALIZER_ALIKED_RESIZE": os.environ.get("ROOM_LOCALIZER_CPU_ALIKED_RESIZE", "512"),
                   # Large buffers mapped and returned on free (glibc would otherwise keep the SIFT stage's peak for the learned one).
                   "MALLOC_ARENA_MAX": "2", "MALLOC_MMAP_THRESHOLD_": "131072", "MALLOC_TRIM_THRESHOLD_": "131072"})
    values.setdefault("PATH", os.environ.get("PATH", "/usr/bin:/bin"))
    return values


def memory_of(pid):
    """(peak resident VmHWM, current anonymous RssAnon) of a live process in bytes; zeros when unknown. Shared-library pages
    (torch's CUDA libraries: ~0.3 GB) are file-backed and reclaimable, the anonymous part is what can run a tenant out of memory."""
    values = {}
    try:
        for line in Path(f"/proc/{pid}/status").read_text().splitlines():
            name, _, rest = line.partition(":")
            if name in ("VmHWM", "RssAnon"):
                values[name] = int(rest.split()[0]) * 1024
    except (OSError, ValueError, IndexError):
        pass
    return values.get("VmHWM", 0), values.get("RssAnon", 0)


class ProcessorRun:
    """One child process (process_cpu's default runner): poll() -> exit status or None, stop() kills its whole group."""

    def __init__(self, args, log, env):
        Path(log).parent.mkdir(parents=True, exist_ok=True)
        nice = ["nice", "-n", "19"] if shutil.which("nice") else []
        with open(log, "ab") as output:
            self.process = subprocess.Popen(nice + [str(arg) for arg in args], env=env, stdout=output, stderr=subprocess.STDOUT,
                                            stdin=subprocess.DEVNULL, start_new_session=True)
        self.pid, self.peak, self.peak_anon = self.process.pid, 0, 0

    def poll(self):
        peak, anon = memory_of(self.pid)
        self.peak, self.peak_anon = max(self.peak, peak), max(self.peak_anon, anon)
        return self.process.poll()

    def stop(self):
        if self.process.poll() is not None:
            return
        try:
            if os.name == "posix":
                os.killpg(self.process.pid, signal.SIGKILL)
            else:
                self.process.kill()
        except OSError:
            pass
        try:
            self.process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            pass


class CpuLock:
    """<work>/cpu.lock: one processor alignment on this server, even with a second dispatcher; others wait (and keep ticking)."""

    def __init__(self, tick):
        self.tick, self.file = tick, None

    def __enter__(self):
        try:
            import fcntl
        except ImportError:
            return self
        work_root().mkdir(parents=True, exist_ok=True)
        self.file = open(work_root() / "cpu.lock", "a")
        while True:
            try:
                fcntl.flock(self.file, fcntl.LOCK_EX | fcntl.LOCK_NB)
                return self
            except BlockingIOError:
                self.tick()
                time.sleep(1)

    def __exit__(self, *_):
        if self.file:
            self.file.close()


def process_cpu(storage, job, lease, run=None):
    """The alignment on this server's processor (see the module text); its answer is published exactly like a GPU job's."""
    run = run or ProcessorRun
    needed, floor = megabytes("ROOM_LOCALIZER_CPU_MIN_FREE_MB", "900"), megabytes("ROOM_LOCALIZER_CPU_FLOOR_MB", "100")
    headroom = memory_headroom()
    if headroom is not None and headroom < needed:
        raise loc.LocalizationError(server_busy_message(headroom, needed), "SERVER_BUSY")
    with CpuLock(lambda: (beat(), lease.check())):
        expires_at = loc.extend(job, cpu_budget() + 2 * MARGIN)
        if expires_at is None:
            raise loc.LocalizationError("Camera alignment was cancelled, or the room setup changed. Retry against the current saved room.", "CANCELLED")
        lease.extend_to(expires_at)
        lease.device, lease.waiting_since, lease.waiting = "cpu", None, None
        minutes = max(1, int(round((expires_at - dt.datetime.now(dt.timezone.utc)).total_seconds() / 60)))
        lease.progress(0, 1, "processor", CPU_ACTIVITY.format(minutes=minutes), force=True)
        folder = prepare(storage, job, lease, expires_at.timestamp(), prewarmSeconds=0.)
        tick = ticker(storage, job, lease, folder)
        logs = work_root() / "logs"
        child = run([sys.executable, "-m", "room_worker.localize_job", folder], logs / f"{job['id']}.log", cpu_environment())
        started, last_queue, low, code = time.monotonic(), 0., False, None
        try:
            while True:
                code = child.poll()
                tick()
                if code is not None or lease.published:
                    break
                if time.monotonic() - last_queue >= HEARTBEAT_S:
                    last_queue = time.monotonic()
                    try:
                        keep_queue_alive()
                    except Exception:
                        LOGGER.warning("Could not keep queued alignments alive")
                spare = memory_headroom()
                if spare is not None and spare < floor:
                    low = True
                    raise loc.LocalizationError(server_busy_message(spare, needed), "SERVER_BUSY")
                time.sleep(1)
        finally:
            child.stop()
            prune_logs(logs)
            LOGGER.info("Processor alignment child: %.0f s, peak RSS %s MB (anonymous %s MB)%s", time.monotonic() - started,
                        child.peak // 2 ** 20 if child.peak else "?", getattr(child, "peak_anon", 0) // 2 ** 20,
                        " (stopped: memory low)" if low else "")
        if not lease.published:
            outcome = read_json(folder / "result.json")
            if isinstance(outcome, dict):
                publish(storage, job, lease, folder, outcome)
            elif code is not None and code < 0 and -code == signal.SIGKILL:
                raise loc.LocalizationError("Camera alignment ran out of memory on the server processor. Try again in a few minutes, or match four floor points.", "SERVER_BUSY")
            else:
                raise RuntimeError(f"The processor alignment ended without an answer (exit status {code})")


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


def dispatch(storage, job, run=None, cpu=None):
    """One claimed alignment: published, or failed with its code; its frame leaves storage and the disk either way."""
    lease = None
    try:
        lease = BatchLease(job)
        with lease:
            process(storage, job, lease, run=run, cpu=cpu)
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
    if not gpu_batch.enabled() and device_mode() != "cpu":
        raise RuntimeError("The alignment dispatcher needs ROOM_GPU_BATCH (the GPU batch directory) or ROOM_LOCALIZER_DEVICE=cpu")
    ACTIVE[0] = True
    storage = loc.storage_client()
    clean_leftovers()
    LOGGER.info("Camera alignment dispatcher ready (%s): GPU batch jobs in %s, map cache in %s, processor budget %.0f s", device_mode(),
                gpu_batch.directory(), cache_root(), cpu_budget())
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
