"""Latency probe for camera localization (read-only on the room map).

Runs the production engine (or the legacy COLMAP path) N times on one frame and prints per-run lines and median/p95.
  python tests/localizer_latency_probe.py <room-job-id> <frame.jpg> --repeat 10 [--mode warm|cold|legacy]
      [--manifest manifest.json --attempt /scratch/<job>/<attempt>] [--prewarm] [--truth cameras.json --camera Camera_1]
warm: one untimed run first (builds the cache if missing; --prewarm also builds the ALIKED subset like the idle prewarm),
cold: every run starts from an empty cache folder, legacy: ROOM_LOCALIZER_LEGACY path (private DB copy + COLMAP CLI).
Without --manifest/--attempt the manifest and attempt come from the room database and storage like the localizer's own.
"""
import argparse
import json
import math
import os
import resource
import shutil
import statistics
import sys
import tempfile
import time
from pathlib import Path

import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from room_worker import localizer as loc
from room_worker import map_cache
from room_worker.localizer_engine import DeadlineLease, Engine


def room(job, arguments):
    if arguments.manifest and arguments.attempt:
        return json.loads(Path(arguments.manifest).read_text()), Path(arguments.attempt)
    with loc.connect() as db:
        version = db.execute("SELECT version,manifest_key FROM room_versions WHERE job_id=%s AND ready ORDER BY version DESC LIMIT 1", (job,)).fetchone()
        original = db.execute("SELECT manifest_key FROM room_versions WHERE job_id=%s AND version=1", (job,)).fetchone()
    manifest = json.loads(loc.read_private(loc.storage_client(), version["manifest_key"], 1024 * 1024))
    return manifest, loc.attempt_directory(version["manifest_key"], job, original_key=original["manifest_key"] if original else None)


def compare(result, truth):
    if not truth or not result:
        return {}
    geometry = result["geometry"]
    center = np.array([geometry["center"][axis] for axis in "xyz"])
    expected = np.array([truth["center"][axis] for axis in "xyz"])
    rotation = np.asarray(geometry["worldFromCamera"]).reshape(3, 3).T @ np.asarray(truth["worldFromCamera"]).reshape(3, 3)
    angle = math.degrees(math.acos(float(np.clip((np.trace(rotation) - 1) / 2, -1, 1))))
    return {"centerErrorM": round(float(np.linalg.norm(center - expected)), 3), "rotationErrorDeg": round(angle, 2)}


def once(arguments, engine, manifest, attempt, frame, live_size, truth):
    started = time.monotonic()
    lease = DeadlineLease(600)
    outcome = {"code": "OK"}
    result = None
    try:
        if arguments.mode == "legacy":
            with tempfile.TemporaryDirectory(prefix="probe-legacy-") as temporary:
                temporary = Path(temporary)
                shutil.copyfile(frame, temporary / "capture.jpg")
                result = loc.register_image(attempt, temporary / "capture.jpg", manifest, live_size, temporary, lease)
        else:
            result = engine.localize(frame, manifest, live_size, attempt=attempt, lease=lease)
    except loc.LocalizationError as error:
        outcome = {"code": error.code, "message": str(error)[:120]}
        diagnostics = error.diagnostics or {}
    else:
        diagnostics = result["diagnostics"]
    outcome.update(seconds=round(time.monotonic() - started, 2), method=diagnostics.get("method"), inliers=diagnostics.get("inliers"),
                   matches=diagnostics.get("matches"), ratio=diagnostics.get("inlierRatio"), rmsPx=diagnostics.get("reprojectionRmsePx"),
                   references=diagnostics.get("referencesChecked"), cache=diagnostics.get("cache"), timings=lease.close(), **compare(result, truth))
    return outcome


def percentile(values, share):
    ordered = sorted(values)
    return ordered[min(len(ordered) - 1, max(0, math.ceil(share * len(ordered)) - 1))]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("job")
    parser.add_argument("frame")
    parser.add_argument("--repeat", type=int, default=10)
    parser.add_argument("--mode", choices=("warm", "cold", "legacy"), default="warm")
    parser.add_argument("--manifest")
    parser.add_argument("--attempt")
    parser.add_argument("--cache", help="cache root (default ROOM_LOCALIZER_CACHE)")
    parser.add_argument("--prewarm", action="store_true", help="warm mode: build the ALIKED subset first, like the idle prewarm")
    parser.add_argument("--truth", help="saved cameras JSON (list with name + geometry) to compare against")
    parser.add_argument("--camera")
    arguments = parser.parse_args()
    manifest, attempt = room(arguments.job, arguments)
    frame = Path(arguments.frame)
    with Image.open(frame) as image:
        live_size = image.size
    truth = None
    if arguments.truth:
        truth = next(camera["geometry"] for camera in json.loads(Path(arguments.truth).read_text()) if camera["name"] == arguments.camera)
    root = Path(arguments.cache or map_cache.default_root())
    engine = None
    if arguments.mode != "legacy":
        loaded = time.monotonic()
        engine = Engine(root=root)
        print(json.dumps({"event": "engine", "loadSeconds": round(time.monotonic() - loaded, 2)}), flush=True)
    if arguments.mode == "warm":
        if arguments.prewarm:
            started = time.monotonic()
            map_cache.build(attempt, root, with_aliked=True, models=engine.models)
            print(json.dumps({"event": "prewarm", "seconds": round(time.monotonic() - started, 1)}), flush=True)
        print(json.dumps({"event": "priming", **once(arguments, engine, manifest, attempt, frame, live_size, truth)}), flush=True)
    runs = []
    for index in range(arguments.repeat):
        if arguments.mode == "cold":
            engine.root = Path(tempfile.mkdtemp(prefix="probe-cold-", dir=root.parent if root.parent.is_dir() else None))
            engine.maps.clear()
        outcome = once(arguments, engine, manifest, attempt, frame, live_size, truth)
        if arguments.mode == "cold":
            shutil.rmtree(engine.root, ignore_errors=True)
        runs.append(outcome)
        print(json.dumps({"event": "run", "index": index, **outcome}), flush=True)
    seconds = [run["seconds"] for run in runs]
    peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss + resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss
    memory = Path("/sys/fs/cgroup/memory.peak")
    print(json.dumps({"event": "summary", "mode": arguments.mode, "frame": frame.name, "runs": len(runs),
                      "medianSeconds": round(statistics.median(seconds), 2), "p95Seconds": round(percentile(seconds, .95), 2),
                      "codes": sorted({run["code"] for run in runs}), "maxRssMiB": round(peak / 1024),
                      "cgroupPeakMiB": round(int(memory.read_text()) / 1024 ** 2) if memory.is_file() else None}), flush=True)


if __name__ == "__main__":
    os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")
    main()
