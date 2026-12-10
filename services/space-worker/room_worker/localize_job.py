"""One camera alignment inside a GPU batch job (LHC, see localize_dispatch): no network, so no database and no storage.

The dispatcher outside wrote <dir>/request.json (attempt dir, manifest, live size, expiry) and <dir>/frame.jpg. This process runs
the localizer engine on the room's attempt directory with the map cache on the data disk, reports stages, timings and progress in
<dir>/progress.json and leaves <dir>/result.json: {"result": ...} or {"error": {code, message, diagnostics}}, both with timings.
<dir>/stop cancels it. Afterwards, while the card is still ours, it completes the room's map cache (SIFT + the ALIKED subset), so
the next alignment of that room is warm; a complete cache is left alone, and <dir>/stop (another alignment is queued) ends it.
The same job also runs on the dispatcher's own processor when the card is busy (localize_dispatch.process_cpu).
Usage: python -m room_worker.localize_job <dir>
"""
import json
import logging
import os
import sys
import time
import traceback
from pathlib import Path

from . import localizer as loc

LOGGER = logging.getLogger("room-camera-localizer")


def write(path, value):
    temporary = path.with_name(f".{path.name}.tmp")
    temporary.write_text(json.dumps(value))
    os.replace(temporary, path)


class FileLease:
    """The job's side of an alignment lease: the dispatcher renews the real one and stops the job when it is lost or cancelled."""

    def __init__(self, work, expires_at, lifetime=600.):
        self.work, self.lifetime = Path(work), float(lifetime)
        self.claimed = time.monotonic()
        self.expires = self.deadline = self.claimed + max(0., float(expires_at) - time.time())
        self.budget_seconds = self.deadline_at = None
        self.timings, self.current, self.state, self.last_write = {}, None, {}, 0.

    def budget(self, seconds):
        self.deadline = min(self.expires, self.claimed + seconds)
        self.budget_seconds = seconds
        self.deadline_at = int((time.time() + self.deadline - time.monotonic()) * 1000)

    def check(self):
        if (self.work / "stop").exists():
            raise loc.LocalizationError("Camera alignment was cancelled, or the room setup changed. Retry against the current saved room.", "CANCELLED")
        if time.monotonic() >= self.deadline:
            if self.budget_seconds and self.deadline < self.expires:
                raise loc.LocalizationError(f"Automatic alignment did not finish within {self.budget_seconds:g} seconds. Show more of the room background and retry.", "WORKER_TIMEOUT")
            raise loc.LocalizationError(loc.timed_out_message(self.lifetime), "WORKER_TIMEOUT")

    def close(self):
        if self.current:
            name, started = self.current
            self.timings[name] = self.timings.get(name, 0) + int(round((time.monotonic() - started) * 1000))
            self.current = None
        return dict(self.timings)

    def report(self):
        """progress.json: the current stage, closed stage timings and the latest progress (what the dispatcher mirrors)."""
        self.last_write = time.monotonic()
        write(self.work / "progress.json", {**self.state, "timings": self.timings,
                                            **({"deadlineAt": self.deadline_at} if self.deadline_at else {})})

    def stage(self, name):
        self.check()
        self.close()
        self.current = (name, time.monotonic())
        self.state = {"stage": name}
        self.report()

    def progress(self, completed, total, unit, activity, force=False):
        self.check()
        self.state["progress"] = {"completed": completed, "total": total, "unit": unit, "activity": activity}
        if force or time.monotonic() - self.last_write >= .5:
            self.report()


class LazyModels:
    """ALIKED + LightGlue loaded on first use: a classic (SIFT) match does not pay for loading them."""

    def __init__(self, threads):
        self.threads, self.models = threads, None

    def __getattr__(self, name):
        if name in ("threads", "models"):
            raise AttributeError(name)
        if self.models is None:
            from .localizer_engine import load_models
            self.models = load_models(self.threads)
        return getattr(self.models, name)


def coded(error):
    if isinstance(error, loc.LocalizationError):
        return {"code": error.code, "message": str(error), "diagnostics": error.diagnostics}
    return {"code": "WORKER_ERROR", "message": None, "diagnostics": None}


def prewarm(engine, attempt, limit, work):
    """Completes the room's map cache within `limit` seconds (resumable: an interrupted build keeps its finished views); False when
    it was complete already."""
    from . import map_cache
    if map_cache.status(engine.root, attempt) == "full":
        return False
    end = time.monotonic() + limit
    def check():
        if (work / "stop").exists() or time.monotonic() >= end:
            raise TimeoutError("map cache prewarm stopped")
    try:
        map_cache.build(attempt, engine.root, check=check, with_aliked=True, models=engine.models)
        LOGGER.info("Room map cache complete")
    except Exception as error:
        LOGGER.warning("Room map cache prewarm stopped (%s)", type(error).__name__)
    return True


def run(work):
    work = Path(work)
    for name in ("result.json", "progress.json"):
        (work / name).unlink(missing_ok=True)
    request = json.loads((work / "request.json").read_text())
    lease = FileLease(work, request["expiresAt"], request.get("lifetime", 600.))
    engine = None
    try:
        from .localizer_engine import METHODS, Engine, default_threads
        engine = Engine(root=request.get("cacheRoot"), models=LazyModels(default_threads()))
        result = engine.localize(work / "frame.jpg", request["manifest"], tuple(request["liveSize"]), tuple(request.get("methods") or METHODS),
                                 attempt=Path(request["attempt"]), lease=lease)
        lease.check()
        write(work / "result.json", {"result": result, "timings": lease.close()})
    except BaseException as error:
        if not isinstance(error, loc.LocalizationError):
            traceback.print_exc()
        write(work / "result.json", {"error": coded(error), "timings": lease.close()})
        if not isinstance(error, Exception):
            raise
    finally:
        # The frame may show people: it leaves the disk as soon as it has been read.
        (work / "frame.jpg").unlink(missing_ok=True)
    try:
        limit = float(request.get("prewarmSeconds", 0))
        if engine and limit > 0:
            prewarm(engine, Path(request["attempt"]), limit, work)
    finally:
        if engine and engine.pool is not None:
            engine.pool.shutdown(wait=False, cancel_futures=True)


def main():
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    adjust = os.environ.get("ROOM_LOCALIZER_OOM_SCORE_ADJ")
    if adjust:
        # The processor fallback on a shared tenant: if memory runs out, this job (and its map-cache child) goes, not the web site.
        try:
            Path("/proc/self/oom_score_adj").write_text(adjust)
        except OSError:
            pass
    run(sys.argv[1])


if __name__ == "__main__":
    main()
