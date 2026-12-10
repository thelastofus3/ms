"""Measures the processor fallback of camera alignment (localize_dispatch.process_cpu) on one room and one camera JPEG.

Runs exactly the production child (python -m room_worker.localize_job under nice 19, one thread everywhere, PnP in-process, the
processor budget) against the room's map cache, without the alignment queue: nothing is written to the database or storage.
Prints the memory headroom the guard sees, every stage change, then method, inliers, timings, wall time and peak RSS.
  python tests/localizer_cpu_probe.py <room-job-id> <frame.jpg> [--manifest m.json --attempt /scratch/<job>/<attempt>]
      [--methods sift_pnp,aliked_lightglue_pnp] [--budget 1200] [--cache <dir>] [--repeat 2]
Without --manifest/--attempt they come from the room database and storage (the dispatcher's own environment, e.g. on LHC:
bash deploy/lhc/lhc.sh localizer-probe <job> <frame.jpg>). The cache defaults to ROOM_LOCALIZER_CACHE, so a second run is warm.
"""
import argparse
import json
import os
import resource
import shutil
import sys
import tempfile
import time
from pathlib import Path

from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from room_worker import localize_dispatch as dispatch  # noqa: E402


def room(job, arguments):
    if arguments.manifest and arguments.attempt:
        return json.loads(Path(arguments.manifest).read_text()), Path(arguments.attempt)
    from room_worker import localizer as loc
    with loc.connect() as db:
        version = db.execute("SELECT version,manifest_key FROM room_versions WHERE job_id=%s AND ready ORDER BY version DESC LIMIT 1", (job,)).fetchone()
        original = db.execute("SELECT manifest_key FROM room_versions WHERE job_id=%s AND version=1", (job,)).fetchone()
    if not version:
        raise SystemExit("No saved (ready) version of this room")
    manifest = json.loads(loc.read_private(loc.storage_client(), version["manifest_key"], 1024 * 1024))
    return manifest, loc.attempt_directory(version["manifest_key"], job, original_key=original["manifest_key"] if original else None)


def mb(value):
    return None if value is None else round(value / 2 ** 20)


def once(arguments, manifest, attempt, frame, live_size, work):
    shutil.rmtree(work, ignore_errors=True)
    work.mkdir(parents=True)
    shutil.copyfile(frame, work / "frame.jpg")
    budget = dispatch.cpu_budget()
    request = {"attempt": str(attempt), "manifest": manifest, "liveSize": list(live_size), "expiresAt": time.time() + budget,
               "lifetime": budget, "cacheRoot": str(arguments.cache), "prewarmSeconds": 0.,
               **({"methods": arguments.methods.split(",")} if arguments.methods else {})}
    (work / "request.json").write_text(json.dumps(request))
    environment = dispatch.cpu_environment()
    environment["ROOM_LOCALIZER_CACHE"] = str(arguments.cache)
    started, stage, peak = time.monotonic(), None, 0
    child = dispatch.ProcessorRun([sys.executable, "-m", "room_worker.localize_job", work], work / "job.log", environment)
    try:
        while child.poll() is None:
            status = dispatch.read_json(work / "progress.json") or {}
            if status.get("stage") != stage:
                stage = status.get("stage")
                print(json.dumps({"event": "stage", "stage": stage, "at": round(time.monotonic() - started, 1),
                                  "rssMb": mb(child.peak), "anonMb": mb(child.peak_anon), "headroomMb": mb(dispatch.memory_headroom())}), flush=True)
            time.sleep(.5)
    finally:
        child.stop()
    seconds = time.monotonic() - started
    children = resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss * 1024  # largest reaped descendant (job or map-cache build)
    outcome = dispatch.read_json(work / "result.json") or {}
    result, error = outcome.get("result") or {}, outcome.get("error")
    diagnostics = result.get("diagnostics") or (error or {}).get("diagnostics") or {}
    line = {"event": "result", "ok": bool(result), "code": (error or {}).get("code"), "message": (error or {}).get("message"),
            "method": (result.get("geometry") or {}).get("method") or diagnostics.get("method"), "inliers": diagnostics.get("inliers"),
            "matches": diagnostics.get("matches"), "inlierRatio": diagnostics.get("inlierRatio"), "rmsePx": diagnostics.get("reprojectionRmsePx"),
            "referencesChecked": diagnostics.get("referencesChecked"), "cache": diagnostics.get("cache"), "seconds": round(seconds, 1),
            "timingsMs": outcome.get("timings"), "peakRssMb": mb(max(child.peak, children)), "jobPeakRssMb": mb(child.peak), "jobPeakAnonMb": mb(child.peak_anon),
            "exit": child.process.returncode}
    if result.get("geometry"):
        center = result["geometry"].get("center")
        line["center"] = center
    print(json.dumps(line), flush=True)
    if not result and (not error or error.get("code") == "WORKER_ERROR"):
        print((work / "job.log").read_text()[-3000:], file=sys.stderr)
    return line


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("job")
    parser.add_argument("frame")
    parser.add_argument("--manifest")
    parser.add_argument("--attempt")
    parser.add_argument("--methods", help="comma-separated subset of sift_pnp,aliked_lightglue_pnp (default: both, like production)")
    parser.add_argument("--budget", type=float, help="seconds (ROOM_LOCALIZER_CPU_TIMEOUT_S, default 1200)")
    parser.add_argument("--cache", default=os.environ.get("ROOM_LOCALIZER_CACHE") or str(Path(tempfile.gettempdir()) / "room-localizer-cache"))
    parser.add_argument("--repeat", type=int, default=1)
    arguments = parser.parse_args()
    if arguments.budget:
        os.environ["ROOM_LOCALIZER_CPU_TIMEOUT_S"] = str(arguments.budget)
    manifest, attempt = room(arguments.job, arguments)
    frame = Path(arguments.frame)
    with Image.open(frame) as image:
        live_size = image.size
    headroom = dispatch.memory_headroom()
    needed = dispatch.megabytes("ROOM_LOCALIZER_CPU_MIN_FREE_MB", "900")
    print(json.dumps({"event": "start", "attempt": str(attempt), "frame": list(live_size), "headroomMb": mb(headroom), "neededMb": mb(needed),
                      "guard": "would refuse (SERVER_BUSY)" if headroom is not None and headroom < needed else "ok",
                      "budgetS": dispatch.cpu_budget(), "cache": arguments.cache}), flush=True)
    work = Path(tempfile.mkdtemp(prefix="room-cpu-probe-"))
    try:
        for _ in range(max(1, arguments.repeat)):
            once(arguments, manifest, attempt, frame, live_size, work)
    finally:
        shutil.rmtree(work, ignore_errors=True)


if __name__ == "__main__":
    main()
