"""CPU-only registration of one camera image against an immutable room map.

The reconstruction volume is read-only. All feature/database work and pose
estimation happen in a disposable directory; no reference bundle adjustment
or reconstruction restart is performed.
"""
import collections
import datetime as dt
import io
import json
import logging
import math
import os
import re
import shutil
import signal
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from pathlib import Path

import boto3
import numpy as np
import psycopg
from botocore.config import Config
from PIL import Image
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb

from .settings import BUCKET, DATABASE, SCRATCH


class _LazyPycolmap:
    """pycolmap on first use: the LHC alignment dispatcher (localize_dispatch) imports this module for its database code only."""
    def __getattr__(self, name):
        import pycolmap as module
        globals()["pycolmap"] = module
        return getattr(module, name)


pycolmap = _LazyPycolmap()

LOGGER = logging.getLogger("room-camera-localizer")
PAIR_BASE = 2147483647
THREADS = max(1, min(2, int(os.environ.get("ROOM_LOCALIZER_THREADS", "2"))))
MAX_FRAME_BYTES = 2 * 1024 * 1024


CODES = ("NO_MATCH", "INSUFFICIENT_INLIERS", "AMBIGUOUS_POSE", "INTRINSICS_MISSING", "SCENE_MISMATCH", "CAMERA_MOVING", "FRAME_STALE",
         "WORKER_TIMEOUT", "MAP_UNAVAILABLE", "INVALID_FRAME", "CALIBRATION_CHANGED", "CANCELLED", "WORKER_ERROR",
         "GPU_BUSY", "SERVER_BUSY")
WORKER_ERROR_MESSAGE = "Automatic alignment could not complete. Show more static room background and retry; use manual floor matching if its camera map is unavailable."


class LocalizationError(RuntimeError):
    """A safe, actionable error that may be shown to the camera owner, with a contract failure code."""
    def __init__(self, message, code="NO_MATCH", diagnostics=None):
        super().__init__(message)
        self.code = code if code in CODES else "WORKER_ERROR"
        self.diagnostics = diagnostics

    def __reduce__(self):
        # Keeps code and diagnostics when a solver child process raises it.
        return LocalizationError, (str(self), self.code, self.diagnostics)


def write_error(error):
    """A child process reports its coded failure to run_command through ROOM_LOCALIZER_ERROR_PATH (never internal details)."""
    target = os.environ.get("ROOM_LOCALIZER_ERROR_PATH")
    if not target:
        return
    coded = isinstance(error, LocalizationError)
    value = {"error": {"code": error.code if coded else "WORKER_ERROR", "message": str(error) if coded else None,
                       "diagnostics": error.diagnostics if coded else None}}
    path = Path(target)
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(value))
    temporary.replace(path)


def connect():
    return psycopg.connect(DATABASE, row_factory=dict_row, connect_timeout=10)


def attempt_directory(manifest_key, job_id, scratch=SCRATCH, original_key=None):
    key = manifest_key
    match = re.fullmatch(r"outputs/([0-9a-fA-F-]{36})/([0-9a-fA-F-]{36})/[^/]+\.json", key)
    if not match and original_key:
        match = re.fullmatch(r"outputs/([0-9a-fA-F-]{36})/([0-9a-fA-F-]{36})/[^/]+\.json", original_key)
    if not match:
        raise LocalizationError("This room's original camera map cannot be identified. Reconstruct the room again or use manual floor matching.", "MAP_UNAVAILABLE")
    try:
        room, attempt = str(uuid.UUID(match[1])), str(uuid.UUID(match[2]))
        if room != str(uuid.UUID(str(job_id))):
            raise ValueError("Wrong room")
    except ValueError as error:
        raise LocalizationError("This room's saved camera map is inconsistent. Use manual floor matching or reconstruct it again.", "MAP_UNAVAILABLE") from error
    scratch = Path(scratch).resolve()
    result = (scratch / room / attempt).resolve()
    if not result.is_relative_to(scratch):
        raise LocalizationError("The room camera map is unavailable. Use manual floor matching.", "MAP_UNAVAILABLE")
    return result


def metric_geometry(camera, pose, manifest, live_size, inliers, reprojection_error):
    transform = np.asarray(manifest.get("worldFromReconstruction", []), dtype=float)
    if transform.size != 16 or not np.isfinite(transform).all():
        raise LocalizationError("Save the room's scale and floor before aligning a camera.", "MAP_UNAVAILABLE")
    transform = transform.reshape(4, 4, order="F")
    linear = transform[:3, :3]
    scale = math.sqrt(float(np.trace(linear.T @ linear)) / 3)
    if scale <= 1e-8 or not np.allclose(linear.T @ linear, np.eye(3) * scale * scale, rtol=1e-4, atol=1e-8) or np.linalg.det(linear) <= 0 or not np.allclose(transform[3], [0, 0, 0, 1], atol=1e-8):
        raise LocalizationError("The room scale and axes are invalid. Save its floor setup again.", "MAP_UNAVAILABLE")
    camera_from_map = np.asarray(pose.matrix(), dtype=float)
    rotation = camera_from_map[:, :3]
    center_map = -rotation.T @ camera_from_map[:, 3]
    center = linear @ center_map + transform[:3, 3]
    world_from_camera = (linear / scale) @ rotation.T
    navigation = manifest.get("navigation", {})
    floor = float(navigation.get("floorY", 0))
    boundary = np.asarray(navigation.get("boundary", []), dtype=float)
    if not np.isfinite(center).all() or not .1 <= center[1] - floor <= 6 or boundary.ndim != 2 or boundary.shape[1:] != (2,) or len(boundary) < 3 or not np.isfinite(boundary).all():
        raise LocalizationError("The camera pose is not plausible above this room's floor. Show more room background and try aligning again.", "AMBIGUOUS_POSE")
    if np.any(center[[0, 2]] < boundary.min(axis=0) - 3) or np.any(center[[0, 2]] > boundary.max(axis=0) + 3):
        raise LocalizationError("The matched camera is too far outside this room. Point it at the reconstructed room and retry.", "AMBIGUOUS_POSE")
    if not np.allclose(world_from_camera.T @ world_from_camera, np.eye(3), atol=1e-5) or abs(np.linalg.det(world_from_camera) - 1) > 1e-5:
        raise LocalizationError("The camera orientation could not be validated. Show more room background and retry.", "AMBIGUOUS_POSE")
    if str(camera.model).split(".")[-1] != "SIMPLE_RADIAL":
        raise LocalizationError("This camera lens model is unsupported. Use a normal camera view without a fisheye lens.", "INTRINSICS_MISSING")
    f, cx, cy, k1 = map(float, camera.params)
    if not all(math.isfinite(x) for x in (f, cx, cy, k1)) or not .2 * max(camera.width, camera.height) <= f <= 5 * max(camera.width, camera.height) or abs(k1) > 1:
        raise LocalizationError("The camera lens could not be estimated reliably. Remove digital zoom, show a wider room view and retry.", "INTRINSICS_MISSING")
    radius_squared = max((x - cx) ** 2 + (y - cy) ** 2 for x in (0, camera.width) for y in (0, camera.height)) / f ** 2
    if 1 + 3 * k1 * radius_squared < .15:
        raise LocalizationError("The lens estimate is unstable near the image edges. Use a standard camera view and retry.", "INTRINSICS_MISSING")
    sx, sy = live_size[0] / camera.width, live_size[1] / camera.height
    return {"center": dict(zip(("x", "y", "z"), map(float, center))),
            "worldFromCamera": world_from_camera.flatten().tolist(),
            "intrinsics": {"fx": f * sx, "fy": f * sy, "cx": cx * sx, "cy": cy * sy, "k1": k1, "k2": 0.},
            "source": "sfm", "inliers": int(inliers), "reprojectionErrorPx": float(reprojection_error)}


def floor_homography(geometry, floor_y, width, height):
    rotation = np.asarray(geometry["worldFromCamera"], dtype=float).reshape(3, 3).T
    center = np.array([geometry["center"][axis] for axis in ("x", "y", "z")])
    lens = geometry["intrinsics"]
    intrinsic = np.array([[lens["fx"], 0, lens["cx"]], [0, lens["fy"], lens["cy"]], [0, 0, 1]])
    # Floor coordinates are (X,Z). Lens distortion is undone before applying H.
    plane_to_pixels = intrinsic @ np.column_stack((rotation[:, 0], rotation[:, 2], rotation @ (np.array([0, floor_y, 0]) - center)))
    try:
        homography = np.linalg.inv(plane_to_pixels) @ np.diag([width, height, 1])
    except np.linalg.LinAlgError as error:
        raise LocalizationError("The camera lies on an unstable floor plane. Check the room floor and retry.", "AMBIGUOUS_POSE") from error
    gauge = homography[2, 2] if abs(homography[2, 2]) > 1e-10 else np.max(np.abs(homography))
    homography /= gauge
    if not np.isfinite(homography).all() or abs(np.linalg.det(homography)) < 1e-12:
        raise LocalizationError("The camera floor projection is unstable. Check the room floor and retry.", "AMBIGUOUS_POSE")
    return homography.flatten().tolist()


def expiry(job):
    """When the alignment expires (expires_at, V16: ten minutes after creation unless a processor run extended it)."""
    return job.get("expires_at") or job["created_at"] + dt.timedelta(minutes=10)


def timed_out_message(seconds):
    return "Automatic alignment timed out after " + (f"{seconds / 60:.0f} minutes" if seconds >= 90 else f"{seconds:g} seconds")         + ". Show more of the room background and retry."


class AlignmentLease:
    def __init__(self, job):
        self.job = job
        now = dt.datetime.now(dt.timezone.utc)
        remaining = (expiry(job) - now).total_seconds()
        self.deadline = time.monotonic() + max(0, remaining)
        self.lifetime = (expiry(job) - job["created_at"]).total_seconds()
        self.stopped = threading.Event()
        self.done = threading.Event()
        self.thread = threading.Thread(target=self.heartbeat, daemon=True)
        self.last_progress = 0.
        # Per-stage durations in ms; a stage entered again (early pose checks) accumulates. Dict order = first entry order.
        self.timings = {"queued": max(0, int((now - job["created_at"]).total_seconds() * 1000))}
        self.current = None
        self.claimed, self.expires, self.budget_seconds, self.deadline_at = time.monotonic(), self.deadline, None, None

    def budget(self, seconds):
        """Processing budget from the claim (warm/cold cache), never past the ten-minute alignment expiry; published as deadlineAt."""
        self.deadline = min(self.expires, self.claimed + seconds)
        self.budget_seconds = seconds
        self.deadline_at = int((time.time() + self.deadline - time.monotonic()) * 1000)

    def extend_to(self, expires_at):
        """A longer life the database granted (`extend`): the deadline moves with it."""
        self.job["expires_at"] = expires_at
        self.lifetime = (expires_at - self.job["created_at"]).total_seconds()
        self.expires = time.monotonic() + max(0, (expires_at - dt.datetime.now(dt.timezone.utc)).total_seconds())
        self.deadline = self.expires if not self.budget_seconds else min(self.expires, self.claimed + self.budget_seconds)

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *_):
        self.done.set()
        self.thread.join(timeout=12)

    def check(self):
        if time.monotonic() >= self.deadline:
            if self.budget_seconds and self.deadline < self.expires:
                raise LocalizationError(f"Automatic alignment did not finish within {self.budget_seconds:g} seconds. Show more of the room background and retry.", "WORKER_TIMEOUT")
            raise LocalizationError(timed_out_message(self.lifetime), "WORKER_TIMEOUT")
        if self.stopped.is_set():
            raise LocalizationError("Camera alignment was cancelled, or the room setup changed. Retry against the current saved room.", "CANCELLED")

    def heartbeat(self):
        while not self.done.is_set():
            try:
                with connect() as db:
                    updated = db.execute("""UPDATE room_camera_alignments SET lease_until=LEAST(now()+interval '120 seconds',expires_at)
                        WHERE id=%s AND lease_token=%s AND state='RUNNING' AND lease_until>now()
                        AND expires_at>now() RETURNING id""", (self.job["id"], self.job["lease_token"])).fetchone()
                if not updated:
                    self.stopped.set()
                    return
            except Exception:
                self.stopped.set()
                return
            self.done.wait(15)

    def close(self):
        if self.current:
            name, started = self.current
            self.timings[name] = self.timings.get(name, 0) + int(round((time.monotonic() - started) * 1000))
            self.current = None
        return dict(self.timings)

    def stage(self, name):
        self.check()
        self.close()
        self.current = (name, time.monotonic())
        now = int(time.time() * 1000)
        with connect() as db:
            updated = db.execute("""UPDATE room_camera_alignments SET stage=%s,progress=%s,timings=%s,updated_at=now()
                WHERE id=%s AND lease_token=%s AND state='RUNNING' AND lease_until>now()
                AND expires_at>now() RETURNING id""", (name, Jsonb({"startedAt": now, "updatedAt": now, **self.deadline_field()}), Jsonb(self.timings),
                                                                             self.job["id"], self.job["lease_token"])).fetchone()
        if not updated:
            self.stopped.set()
            self.check()

    def deadline_field(self):
        return {"deadlineAt": self.deadline_at} if getattr(self, "deadline_at", None) else {}

    def progress(self, completed, total, unit, activity, force=False):
        self.check()
        now = time.monotonic()
        if not force and now - self.last_progress < 1:
            return
        self.last_progress = now
        data = {"completed": completed, "total": total, "unit": unit, "activity": activity,
                "percent": round(100 * completed / total, 1) if total > 0 else None,
                "updatedAt": int(time.time() * 1000), **self.deadline_field()}
        with connect() as db:
            updated = db.execute("""UPDATE room_camera_alignments SET progress=progress || %s,updated_at=now()
                WHERE id=%s AND lease_token=%s AND state='RUNNING' AND lease_until>now() RETURNING id""",
                (Jsonb(data), self.job["id"], self.job["lease_token"])).fetchone()
        if not updated:
            self.stopped.set()
            self.check()


def child_error(path):
    """The coded failure a localizer child process wrote, or None (COLMAP and crashed children write nothing)."""
    try:
        error = json.loads(path.read_text())["error"]
    except (OSError, ValueError, KeyError, TypeError):
        return None
    if not isinstance(error, dict) or error.get("code") not in CODES:
        return None
    message = error.get("message") if isinstance(error.get("message"), str) else None
    return error["code"], message, error.get("diagnostics") if isinstance(error.get("diagnostics"), dict) else None


def run_command(command, directory, lease, timeout, error, progress_path=None):
    lease.check()
    limit = min(lease.deadline, time.monotonic() + timeout)
    package_root = str(Path(__file__).resolve().parent.parent)
    error_path = directory / "private-error.json"
    error_path.unlink(missing_ok=True)
    environment = {**os.environ, "OMP_NUM_THREADS": str(THREADS), "OPENBLAS_NUM_THREADS": str(THREADS), "QT_QPA_PLATFORM": "offscreen",
                   "PYTHONPATH": package_root + os.pathsep + os.environ.get("PYTHONPATH", ""), "ROOM_LOCALIZER_ERROR_PATH": str(error_path)}
    with (directory / "private-command.log").open("ab") as output:
        process = subprocess.Popen([str(value) for value in command], cwd=directory, env=environment,
                                   stdout=output, stderr=subprocess.STDOUT, start_new_session=True)
        last_progress = None
        progress_stage = None
        try:
            while process.poll() is None:
                lease.check()
                if time.monotonic() >= limit:
                    raise LocalizationError(error, "WORKER_TIMEOUT")
                if progress_path and progress_path.is_file():
                    try:
                        progress = json.loads(progress_path.read_text())
                    except (OSError, ValueError):
                        progress = None
                    if progress and progress != last_progress:
                        stage = progress.get('stage', 'match_room')
                        if stage != progress_stage and stage in ('extract_features', 'match_room', 'estimate_pose', 'validate_pose'):
                            lease.stage(stage)
                            progress_stage = stage
                        lease.progress(progress['completed'], progress['total'], progress['unit'], progress['activity'], force=True)
                        last_progress = progress
                time.sleep(.25)
            if process.returncode:
                tail = (directory / "private-command.log").read_bytes()[-600:].decode(errors="replace").strip().splitlines()
                LOGGER.warning("Camera localization subprocess %s exited with code %s: %s", Path(str(command[0])).name, process.returncode,
                               tail[-1] if tail else "no output")
                coded = child_error(error_path)
                if coded and coded[0] != "WORKER_ERROR":
                    raise LocalizationError(coded[1] or error, coded[0], coded[2])
                raise LocalizationError(error, "WORKER_ERROR")
        finally:
            if process.poll() is None:
                os.killpg(process.pid, signal.SIGTERM)
                try:
                    process.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    os.killpg(process.pid, signal.SIGKILL)
                    process.wait(timeout=2)


def copy_reference_database(source_db, database, lease):
    """Published maps are immutable. Avoid WAL change detection on a read-only mount.

    A nonempty WAL is recovered from a private copy, never ignored or modified
    on the reconstruction volume.
    """
    wal = Path(str(source_db) + "-wal")
    source_path = source_db
    immutable = not wal.exists() or wal.stat().st_size == 0
    if not immutable:
        source_path = database.parent / "private-source.db"
        signatures = [(path, path.stat().st_size, path.stat().st_mtime_ns) for path in (source_db, wal)]
        for path, _, _ in signatures:
            lease.check()
            shutil.copyfile(path, source_path if path == source_db else Path(str(source_path) + "-wal"))
        if any(not path.exists() or (path.stat().st_size, path.stat().st_mtime_ns) != (size, modified) for path, size, modified in signatures):
            raise LocalizationError("The room reference database changed while loading. Wait for reconstruction to finish and retry.", "MAP_UNAVAILABLE")
    uri = f"file:{source_path.as_posix()}?mode=ro&immutable=1" if immutable else str(source_path)
    started = time.monotonic()
    smallest_remaining, last_advance = float("inf"), started
    def progress(status, remaining, total):
        nonlocal smallest_remaining, last_advance
        lease.check()
        # Python 3.10 does not expose all SQLite result-code names.
        if status not in (0, 101, 5, 6):  # OK, DONE, BUSY, LOCKED
            raise LocalizationError("The room reference database cannot be read. Retry automatic alignment.", "MAP_UNAVAILABLE")
        if remaining < smallest_remaining:
            smallest_remaining, last_advance = remaining, time.monotonic()
        if time.monotonic() - last_advance > 10 or time.monotonic() - started > 60:
            raise LocalizationError("Loading room references stalled. Retry alignment after checking room storage.", "MAP_UNAVAILABLE")
        if total:
            lease.progress(total - remaining, total, "database pages", "Loading room reference database", force=status == 101)
    with sqlite3.connect(uri, uri=immutable) as source, sqlite3.connect(database) as target:
        source.backup(target, pages=512, progress=progress)


def copy_reference(attempt, temporary, lease):
    dataset = attempt / "dataset"
    source_db, source_model = dataset / "colmap/database.db", dataset / "colmap/sparse/0"
    if not source_db.is_file() or not all((source_model / name).is_file() for name in ("cameras.bin", "images.bin", "points3D.bin")):
        raise LocalizationError("The original room camera map is no longer available. Use manual floor matching, or reconstruct the room again.", "MAP_UNAVAILABLE")
    database, model = temporary / "database.db", temporary / "reference"
    copy_reference_database(source_db, database, lease)
    model.mkdir()
    for name in ("cameras.bin", "images.bin", "points3D.bin"):
        lease.check()
        shutil.copyfile(source_model / name, model / name)
    reconstruction = pycolmap.Reconstruction(str(model))
    if len(reconstruction.images) < 3 or len(reconstruction.points3D) < 100:
        raise LocalizationError("This room does not retain enough stable background features. Use manual floor matching or a better room capture.", "MAP_UNAVAILABLE")
    with sqlite3.connect(database) as db:
        images = {row[1]: row[0] for row in db.execute("SELECT image_id,name FROM images")}
    if any(images.get(image.name) != image.image_id for image in reconstruction.images.values()):
        raise LocalizationError("The saved room feature database and camera map disagree. Use manual matching or reconstruct the room again.", "MAP_UNAVAILABLE")
    return database, reconstruction


def vote(pairs):
    """Query keypoint -> room point from per-reference (query indices, point3D ids) pairs.

    A keypoint takes the point most references agree on (a tie drops it) and each point is used once, strongest vote first.
    """
    votes = collections.defaultdict(collections.Counter)
    for query_indices, point_ids in pairs:
        for query_index, point_id in zip(query_indices, point_ids):
            if point_id >= 0:
                votes[int(query_index)][int(point_id)] += 1
    candidates = []
    for query_index, counts in votes.items():
        ranked = counts.most_common(2)
        if len(ranked) == 1 or ranked[0][1] > ranked[1][1]:
            candidates.append((ranked[0][1], query_index, ranked[0][0]))
    used_points, result = set(), []
    for _, query_index, point_id in sorted(candidates, reverse=True):
        if point_id in used_points:
            continue
        used_points.add(point_id)
        result.append((query_index, point_id))
    return result


def too_few_landmarks(count, minimum=30):
    if count < minimum:
        raise LocalizationError(f"This camera view matched only {count} reconstructed background landmarks; at least 30 are needed. Leave the camera fixed, step out of its view, show the same static walls or furniture as the room capture, and retry.", "NO_MATCH", {"matches": count})


def correspondences(database, reconstruction, query_name, *, table='two_view_geometries', minimum=30):
    if table not in ('two_view_geometries', 'matches'):
        raise ValueError('Unsupported correspondence evidence table')
    with sqlite3.connect(database) as db:
        row = db.execute("SELECT image_id FROM images WHERE name=?", (query_name,)).fetchone()
        if not row:
            raise LocalizationError("No useful camera features were extracted. Include textured room walls or furniture and retry.", "NO_MATCH")
        query_id = row[0]
        row = db.execute("SELECT rows,cols,data FROM keypoints WHERE image_id=?", (query_id,)).fetchone()
        if not row or row[0] < 30:
            raise LocalizationError("Too few camera background features are visible. Show more textured room surfaces and retry.", "NO_MATCH")
        keypoints = np.frombuffer(row[2], np.float32).reshape(row[0], row[1])[:, :2].astype(float)
        pairs = []
        for reference in reconstruction.images.values():
            pair = min(query_id, reference.image_id) * PAIR_BASE + max(query_id, reference.image_id)
            geometry = db.execute(f"SELECT rows,cols,data FROM {table} WHERE pair_id=?", (pair,)).fetchone()
            if not geometry or not geometry[0] or geometry[1] != 2:
                continue
            matches = np.frombuffer(geometry[2], np.uint32).reshape(geometry[0], 2)
            if query_id > reference.image_id:
                matches = matches[:, ::-1]
            query_indices, point_ids = [], []
            for query_index, reference_index in matches:
                if query_index >= len(keypoints) or reference_index >= len(reference.points2D):
                    continue
                point = reference.points2D[int(reference_index)]
                if point.has_point3D() and point.point3D_id in reconstruction.points3D:
                    query_indices.append(int(query_index))
                    point_ids.append(int(point.point3D_id))
            pairs.append((query_indices, point_ids))
    chosen = vote(pairs)
    too_few_landmarks(len(chosen), minimum)
    image_points = [keypoints[query_index] for query_index, _ in chosen]
    room_points = [reconstruction.points3D[point_id].xyz for _, point_id in chosen]
    return np.asarray(image_points).reshape(-1, 2), np.asarray(room_points).reshape(-1, 3)


def solve_pose(input_path, output_path):
    """Runs as a bounded child process so C++ RANSAC cannot outlive its lease."""
    data = np.load(input_path, allow_pickle=False)
    output = solve_pose_arrays(data["image_points"], data["room_points"], data["size"], data["focal"], data["max_error"])
    Path(output_path).write_text(json.dumps(output))


def solve_pose_arrays(image_points, room_points, size, focal, max_error):
    """PnP with focal/k1 refinement; the engine runs it in its killable solver process."""
    width, height = map(int, size)
    camera = pycolmap.Camera(model="SIMPLE_RADIAL", width=width, height=height,
                            params=[float(focal), width / 2, height / 2, 0.])
    estimation = pycolmap.AbsolutePoseEstimationOptions()
    estimation.estimate_focal_length = True
    estimation.ransac.max_error = min(4., float(max_error))
    estimation.ransac.max_num_trials = 5000
    estimation.ransac.min_inlier_ratio = .2
    refinement = pycolmap.AbsolutePoseRefinementOptions()
    refinement.refine_focal_length = True
    refinement.refine_extra_params = True
    refinement.max_num_iterations = 80
    image_points, room_points = np.asarray(image_points, dtype=float).reshape(-1, 2), np.asarray(room_points, dtype=float).reshape(-1, 3)
    result = pycolmap.estimate_and_refine_absolute_pose(image_points, room_points, camera, estimation, refinement)
    if result is None:
        raise LocalizationError("The room matches did not produce a camera pose. Show a wider static room view and retry.", "NO_MATCH",
                                {"matches": len(image_points)})
    pose = result["cam_from_world"]
    inliers = np.asarray(result["inlier_mask"], dtype=bool)

    def reprojection():
        matrix = np.asarray(pose.matrix())
        positions = room_points @ matrix[:, :3].T + matrix[:, 3]
        with np.errstate(all="ignore"):
            error = np.linalg.norm(np.asarray(camera.img_from_cam(positions)) - image_points, axis=1)
        return positions[:, 2], np.where(np.isfinite(error), error, np.inf)

    # RANSAC scores matches with an undistorted lens, so on a wide webcam (k1 about -0.3) it keeps the image centre only and a
    # correct pose looked like 16 % support (2026-11-15). Refit the lens on a wider set, then count again at the strict limit
    # until the set stops changing; the published inliers are always those within max_error of the final camera.
    limit, settled, first = estimation.ransac.max_error, None, (pose, np.array(camera.params, dtype=float))
    for widen in (3., 2., 1.5, 1., 1., 1., 1.):
        depth, error = reprojection()
        support = (depth > 0) & (error <= limit * widen)
        if support.sum() < 12 or widen == 1. and settled is not None and np.array_equal(support, settled):
            break
        settled = support if widen == 1. else None
        refined = pycolmap.refine_absolute_pose(pose, image_points, room_points, support, camera, refinement)
        if refined is None:
            break
        pose = refined["cam_from_world"]
    depth, error = reprojection()
    polished = (depth > 0) & (error <= limit)
    if polished.sum() >= inliers.sum():
        inliers = polished
    else:
        # The wider refit lost support: publish the first solution unchanged.
        pose = first[0]
        camera.params = first[1]
        depth, error = reprojection()
    if np.any(depth[inliers] <= 0):
        raise LocalizationError("The matched room features fall behind the camera. Try a clearer room view.", "AMBIGUOUS_POSE")
    errors = error[inliers]
    return {"pose": np.asarray(pose.matrix()).tolist(), "params": camera.params.tolist(),
            "inliers": inliers.tolist(), "errors": errors.tolist()}


def rank_reference_names(database, reconstruction, query_name):
    """Cheap coarse SIFT retrieval changes ordering, never pose acceptance.

    One descriptor array is streamed at a time from the private database.
    Missing/degenerate evidence keeps every reference in a stable fallback;
    the full matching path therefore never loses room coverage.
    """
    references = sorted(reconstruction.images.items(), key=lambda item: (item[1].name, item[0]))
    fallback = [image.name for _, image in references]

    def summary(row):
        if not row or row[0] <= 0 or row[1] != 128 or row[2] is None or len(row[2]) != row[0] * row[1]:
            return None
        descriptors = np.frombuffer(row[2], np.uint8).reshape(row[0], row[1])
        pooled = descriptors.mean(axis=0, dtype=np.float64)
        length = float(np.linalg.norm(pooled))
        return pooled / length if length > 1e-8 else None

    try:
        with sqlite3.connect(Path(database).resolve().as_uri() + "?mode=ro", uri=True) as db:
            row = db.execute("SELECT image_id FROM images WHERE name=?", (query_name,)).fetchone()
            if not row:
                return fallback
            query = summary(db.execute("SELECT rows,cols,data FROM descriptors WHERE image_id=?", (row[0],)).fetchone())
            if query is None:
                return fallback
            scores = []
            for image_id, image in references:
                descriptor = summary(db.execute("SELECT rows,cols,data FROM descriptors WHERE image_id=?", (image_id,)).fetchone())
                score = float(query @ descriptor) if descriptor is not None else -float("inf")
                scores.append((-score, image.name, image_id))
        return [name for _, name, _ in sorted(scores)]
    except sqlite3.Error:
        return fallback


def overlay_points(result, image_points, room_points, mask, size, limit=150):
    """At most `limit` evenly subsampled inliers as [u, v, uProjected, vProjected], normalised to the image (2D control overlay)."""
    if room_points is None or len(room_points) != len(mask) or not mask.any():
        return []
    indices = np.flatnonzero(mask)
    indices = indices[np.unique(np.linspace(0, len(indices) - 1, min(limit, len(indices))).round().astype(int))]
    matrix = np.asarray(result["pose"], dtype=float)
    camera = pycolmap.Camera(model="SIMPLE_RADIAL", width=size[0], height=size[1], params=result["params"])
    with np.errstate(all="ignore"):
        projected = np.asarray(camera.img_from_cam(np.asarray(room_points, dtype=float)[indices] @ matrix[:, :3].T + matrix[:, 3]), dtype=float).reshape(-1, 2)
    rows = np.column_stack((np.asarray(image_points, dtype=float)[indices], projected)) / [size[0], size[1], size[0], size[1]]
    return [[round(float(value), 4) for value in row] for row in rows if np.isfinite(row).all()]


def validated_registration(result, image_points, manifest, size, live_size, strong=False, method="sift_pnp", room_points=None, references_checked=None):
    """Apply identical spatial/metric gates to early and full-search poses.

    Early exit needs substantially stronger support than a final best-effort
    result. A small repeated patch never becomes acceptable just by matching
    many descriptors. Rejections carry the hypothesis' numbers in LocalizationError.diagnostics.
    """
    width, height = size
    scaling = max(live_size[0] / width, live_size[1] / height)
    mask = np.asarray(result["inliers"], dtype=bool)
    errors = np.asarray(result["errors"], dtype=float)
    count = int(mask.sum())
    rms = float(np.sqrt(np.mean(errors ** 2))) * scaling if count else float("inf")
    diagnostics = {"method": method, "inliers": count, "matches": len(mask), "inlierRatio": round(count / len(mask), 4) if len(mask) else 0.,
                   "reprojectionRmsePx": round(rms, 3) if math.isfinite(rms) else None, "referencesChecked": references_checked,
                   "intrinsicsSource": "self_fitted"}
    minimum_count, minimum_ratio, maximum_rms = (100, .35, 3.) if strong else (30, .2, 5.)
    if count < minimum_count or count / len(mask) < minimum_ratio or not math.isfinite(rms) or rms > maximum_rms:
        raise LocalizationError("Too few consistent room matches validate this camera. Include more static background, improve lighting and retry.",
                                "INSUFFICIENT_INLIERS", diagnostics)
    normalized = image_points[mask] / [width, height]
    # Four occupied cells alone are insufficient; evidence needs a broad 2D
    # span and covariance, not a narrow foreground object or repeated strip.
    covariance = np.linalg.eigvalsh(np.cov(normalized.T))
    cells = {tuple(np.minimum(3, np.floor(point * 4)).astype(int)) for point in normalized}
    diagnostics["coverage"] = {"spanX": round(float(np.ptp(normalized[:, 0])), 4), "spanY": round(float(np.ptp(normalized[:, 1])), 4), "cells": len(cells)}
    if np.ptp(normalized[:, 0]) < .2 or np.ptp(normalized[:, 1]) < .15 or len(cells) < 4 or covariance[0] < .002:
        raise LocalizationError("Room matches cover too small an image area. Show more walls or furniture across the camera frame and retry.",
                                "AMBIGUOUS_POSE", diagnostics)
    matrix = np.asarray(result["pose"], dtype=float)
    pose = pycolmap.Rigid3d(pycolmap.Rotation3d(matrix[:, :3]), matrix[:, 3])
    camera = pycolmap.Camera(model="SIMPLE_RADIAL", width=width, height=height, params=result["params"])
    try:
        geometry = metric_geometry(camera, pose, manifest, live_size, count, rms)
        homography = floor_homography(geometry, float(manifest["navigation"]["floorY"]), *live_size)
    except LocalizationError as error:
        error.diagnostics = diagnostics
        raise
    geometry.update(method=method, inlierRatio=diagnostics["inlierRatio"], intrinsicsSource="self_fitted",
                    localizedAt=dt.datetime.now(dt.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"))
    diagnostics["overlay"] = overlay_points(result, image_points, room_points, mask, size)
    return {"geometry": geometry, "homography": homography, "points": [], "fitErrorMeters": 0., "diagnostics": diagnostics}


def estimate_registration(database, reconstruction, query_name, manifest, size, live_size, temporary, lease, timeout=75, strong=False, checked=None):
    image_points, room_points = correspondences(database, reconstruction, query_name)
    if strong and len(image_points) < 100:
        raise LocalizationError("More room matches are needed before early camera validation.", "NO_MATCH")
    lease.stage("estimate_pose")
    width, height = size
    focal = float(np.median([camera.calibration_matrix()[0, 0] / max(camera.width, camera.height)
                            for camera in reconstruction.cameras.values()])) * max(width, height)
    scaling = max(live_size[0] / width, live_size[1] / height)
    np.savez(temporary / "pose-input.npz", image_points=image_points, room_points=room_points,
             size=[width, height], focal=focal, max_error=min(4., 5 / scaling))
    run_command([sys.executable, "-m", "room_worker.localizer", "--solve-pose", temporary / "pose-input.npz", temporary / "pose-result.json"],
                temporary, lease, timeout, "The camera pose could not be estimated reliably. Show a wider room view and retry.")
    lease.stage("validate_pose")
    result = json.loads((temporary / "pose-result.json").read_text())
    return validated_registration(result, image_points, manifest, size, live_size, strong=strong, room_points=room_points, references_checked=checked)


def check_frame(image_path, live_size):
    with Image.open(image_path) as frame:
        width, height = frame.size
        if frame.format != "JPEG" or max(width, height) > 1280 or min(width, height) < 32:
            raise LocalizationError("Submit a valid camera JPEG up to 1280 pixels per side.", "INVALID_FRAME")
        if abs(width / height - live_size[0] / live_size[1]) > 2 / height:
            raise LocalizationError("The camera frame crop changed. Restart the camera and align its current full frame.", "INVALID_FRAME")
        frame.load()
    return width, height


def register_image(attempt, image_path, manifest, live_size, temporary, lease):
    """Legacy path (ROOM_LOCALIZER_LEGACY=1): COLMAP subprocesses on a private copy of the reference database."""
    lease.stage("load_room_map")
    database, reconstruction = copy_reference(attempt, temporary, lease)
    width, height = check_frame(image_path, live_size)
    query_name = "alignment-query.jpg"
    images = temporary / "images"
    images.mkdir()
    shutil.copyfile(image_path, images / query_name)
    (temporary / "query-list.txt").write_text(query_name + "\n")
    reference_names = [image.name for image in reconstruction.images.values()]
    if any(re.search(r"\s", name) for name in reference_names):
        raise LocalizationError("The room feature names cannot be matched automatically. Use manual floor matching.", "MAP_UNAVAILABLE")
    lease.stage("extract_features")
    run_command(["colmap", "feature_extractor", "--database_path", database, "--image_path", images,
                 "--image_list_path", temporary / "query-list.txt", "--ImageReader.camera_model", "SIMPLE_RADIAL",
                 "--SiftExtraction.use_gpu", "0", "--SiftExtraction.num_threads", THREADS,
                 "--SiftExtraction.max_image_size", "1280", "--SiftExtraction.max_num_features", "4096"],
                temporary, lease, 100, "Camera feature extraction could not complete. Show a clearer room view and retry.")
    reference_names = rank_reference_names(database, reconstruction, query_name)
    lease.stage("match_room")
    # COLMAP 3.9 imports the entire list as one opaque block. Small explicit
    # batches expose actual completed work without guessing from elapsed time.
    # Classic matching gets a short budget and then hands over. On an 891-view room it spent all of its 360 s on 720 views and
    # failed there, before the learned matcher (the one that locates webcams) could start (2026-11-15). Views are ranked, so
    # the useful ones come first; a phone-like camera is solved within the first few dozen.
    match_deadline = min(lease.deadline, time.monotonic() + 90)
    # Check after 4, 16, 48, 112, 240, ... views: a useful early opportunity,
    # without launching the CPU pose solver after every small batch. Failed
    # attempts share the matching deadline and each gets at most 15 seconds.
    next_pose_check, checked = 4, 0
    lease.progress(0, len(reference_names), "reference views checked", "Comparing camera background with room viewpoints", force=True)
    # A small initial batch can already contain the nearest useful views.
    # Follow it with the rest of the first 16, then unchanged 16-view batches.
    for start in [0, 4] + list(range(16, len(reference_names), 16)):
        if start >= len(reference_names):
            continue
        batch_size = 4 if start == 0 else 12 if start == 4 else 16
        batch = reference_names[start:start + batch_size]
        (temporary / "pairs.txt").write_text("".join(f"{query_name} {name}\n" for name in batch))
        remaining = match_deadline - time.monotonic()
        if remaining < 20:
            break
        run_command(["colmap", "matches_importer", "--database_path", database, "--match_list_path", temporary / "pairs.txt",
                     # COLMAP 3.9 CPU guided matching uses several dense N*M
                     # matrices and does not cap them via max_num_matches.
                     # One worker prevents simultaneous large reference pairs
                     # from multiplying the localizer's peak host memory.
                     "--match_type", "pairs", "--SiftMatching.use_gpu", "0", "--SiftMatching.num_threads", "1",
                     "--SiftMatching.guided_matching", "1", "--SiftMatching.max_num_matches", "8192"],
                    temporary, lease, remaining, "Room matching could not complete. Include more recognizable room background and retry.")
        checked = start + len(batch)
        lease.progress(checked, len(reference_names), "reference views checked", "Comparing camera background with room viewpoints", force=True)
        if checked >= next_pose_check and checked < len(reference_names):
            next_pose_check = 16 if checked == 4 else checked * 2 + 16
            if match_deadline - time.monotonic() >= 35:
                try:
                    result = estimate_registration(database, reconstruction, query_name, manifest, (width, height), live_size,
                                                   temporary, lease, timeout=15, strong=True, checked=checked)
                except LocalizationError:
                    # Cancellation/expiry must still stop promptly. A failed
                    # geometric hypothesis simply needs additional room views.
                    lease.check()
                    lease.stage("match_room")
                    lease.progress(checked, len(reference_names), "reference views checked",
                                   "Checking more room views for a reliable camera pose", force=True)
                else:
                    lease.progress(checked, len(reference_names), "reference views checked",
                                   "Sufficient room matches validated the camera; remaining views were not needed", force=True)
                    return result
    try:
        return estimate_registration(database, reconstruction, query_name, manifest, (width, height), live_size, temporary, lease, checked=checked)
    except LocalizationError as classic:
        lease.check()
        # A webcam and a capture phone can see the same room yet share too few
        # classic SIFT corners. Recover additional independent static 3D points
        # from fixed source cameras, never relax the public pose acceptance.
        lease.stage('match_room')
        config = {'attempt': str(attempt), 'reference': str(temporary / 'reference'),
                  'database': str(database), 'query': str(images / query_name), 'queryName': query_name,
                  'manifest': manifest, 'size': [width, height], 'liveSize': list(live_size)}
        (temporary / 'learned-input.json').write_text(json.dumps(config))
        try:
            run_command([sys.executable, '-m', 'room_worker.learned_localizer', temporary / 'learned-input.json',
                         temporary / 'learned-result.json', temporary / 'learned-progress.json'],
                        temporary, lease, min(450, max(1, lease.deadline-time.monotonic())),
                        'Additional room background matching could not validate this camera. Keep the camera fixed, improve lighting and retry with more static background.',
                        progress_path=temporary / 'learned-progress.json')
        except LocalizationError as learned:
            # The panel explains a rejection with the best numbers either matcher reached.
            if not learned.diagnostics or classic.diagnostics and (classic.diagnostics.get('inliers') or 0) > (learned.diagnostics.get('inliers') or 0):
                learned.diagnostics = classic.diagnostics or learned.diagnostics
            raise
        result = json.loads((temporary / 'learned-result.json').read_text())
        lease.stage('validate_pose')
        return validated_registration(result['pose'], np.asarray(result['imagePoints']), manifest, (width, height), live_size, method='aliked_lightglue_pnp',
                                      room_points=np.asarray(result['roomPoints']) if 'roomPoints' in result else None,
                                      references_checked=result.get('referencesChecked'))


def storage_client():
    return boto3.client("s3", endpoint_url=os.environ.get("ROOM_S3_ENDPOINT", "http://room-storage:9000"),
                        aws_access_key_id=os.environ.get("ROOM_S3_ACCESS_KEY", "rooms-local"),
                        aws_secret_access_key=os.environ.get("ROOM_S3_SECRET_KEY", "rooms-local-secret"), region_name="us-east-1",
                        config=Config(signature_version="s3v4", connect_timeout=10, read_timeout=20, retries={"max_attempts": 2}, s3={"addressing_style": "path"}))


def read_private(storage, key, limit):
    response = storage.get_object(Bucket=BUCKET, Key=key)
    try:
        if response.get("ContentLength", limit + 1) > limit:
            raise LocalizationError("The submitted alignment frame is too large. Restart the camera and retry.", "INVALID_FRAME")
        value = response["Body"].read(limit + 1)
    finally:
        response["Body"].close()
    if len(value) > limit:
        raise LocalizationError("The submitted alignment frame is too large. Restart the camera and retry.", "INVALID_FRAME")
    return value


def remove_frame(storage, alignment):
    try:
        storage.delete_object(Bucket=BUCKET, Key=alignment["frame_key"])
        with connect() as db:
            db.execute("UPDATE room_camera_alignments SET frame_deleted_at=now() WHERE id=%s AND frame_deleted_at IS NULL", (alignment["id"],))
    except Exception:
        LOGGER.warning("Temporary alignment frame cleanup will be retried")


def expire_and_clean(storage):
    with connect() as db:
        db.execute("""UPDATE room_camera_alignments SET state='FAILED',stage='failed',
            error=CASE WHEN expires_at<=now() THEN 'Automatic alignment expired before it finished. Retry with a wider room view.'
            ELSE 'The camera alignment worker did not finish in time. Retry automatic alignment.' END,
            error_code='WORKER_TIMEOUT',
            lease_token=NULL,lease_until=NULL,result=NULL,updated_at=now()
            WHERE (state IN ('QUEUED','RUNNING','READY') AND expires_at<=now())
               OR (state='RUNNING' AND (lease_until IS NULL OR lease_until<=now()))""")
        frames = db.execute("""SELECT id,frame_key FROM room_camera_alignments
            WHERE state IN ('READY','FAILED','CANCELLED','APPLIED') AND frame_deleted_at IS NULL
            ORDER BY updated_at LIMIT 100""").fetchall()
    for alignment in frames:
        remove_frame(storage, alignment)


def claim():
    with connect() as db:
        job = db.execute("""SELECT * FROM room_camera_alignments WHERE state='QUEUED'
            AND expires_at>now() ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED""").fetchone()
        if not job:
            return None
        token = uuid.uuid4()
        db.execute("""UPDATE room_camera_alignments SET state='RUNNING',stage='load_room_map',error=NULL,
            lease_token=%s,lease_until=LEAST(now()+interval '120 seconds',expires_at),updated_at=now() WHERE id=%s""", (token, job["id"]))
        job["lease_token"] = token
        return job


def prepare_alignment(storage, job):
    """(manifest, attempt dir, frame JPEG bytes) of a claimed alignment, after checking it still targets the current room version."""
    with connect() as db:
        version = db.execute("SELECT version,ready,manifest_key FROM room_versions WHERE job_id=%s ORDER BY version DESC LIMIT 1", (job["job_id"],)).fetchone()
        original = db.execute("SELECT manifest_key FROM room_versions WHERE job_id=%s AND version=1", (job["job_id"],)).fetchone()
    if not version or not version["ready"] or version["version"] != job["scene_version"] or version["manifest_key"] != job["manifest_key"]:
        raise LocalizationError("The saved room setup changed. Open the current room and align the camera again.", "SCENE_MISMATCH")
    manifest = json.loads(read_private(storage, job["manifest_key"], 1024 * 1024))
    if manifest.get("version") != job["scene_version"]:
        raise LocalizationError("The saved room setup changed. Open the current room and align the camera again.", "SCENE_MISMATCH")
    if not manifest.get("ready") or manifest.get("units") != "meters":
        raise LocalizationError("Save the room scale, floor and walking area before aligning its camera.", "MAP_UNAVAILABLE")
    attempt = attempt_directory(job["manifest_key"], job["job_id"], original_key=original["manifest_key"] if original else None)
    return manifest, attempt, read_private(storage, job["frame_key"], MAX_FRAME_BYTES)


def save_result(job, result, timings):
    """READY with the result, guarded by the lease and the current room version (diagnostics are stored apart from the result)."""
    diagnostics = result.pop("diagnostics", None)
    with connect() as db:
        updated = db.execute("""UPDATE room_camera_alignments a SET state='READY',stage='complete',result=%s,diagnostics=%s,timings=%s,
            error=NULL,error_code=NULL,lease_token=NULL,lease_until=NULL,updated_at=now(),
            expires_at=GREATEST(a.expires_at,LEAST(a.created_at+interval '60 minutes',now()+interval '5 minutes'))
            WHERE a.id=%s AND a.lease_token=%s AND a.state='RUNNING' AND a.lease_until>now()
            AND a.expires_at>now()
            AND EXISTS (SELECT 1 FROM room_versions v WHERE v.job_id=a.job_id AND v.version=a.scene_version AND v.ready
                AND v.manifest_key=a.manifest_key AND v.version=(SELECT max(version) FROM room_versions WHERE job_id=a.job_id))
            RETURNING a.id""", (Jsonb(result), Jsonb(diagnostics), Jsonb(timings), job["id"], job["lease_token"])).fetchone()
        current = None if updated else db.execute("""SELECT 1 FROM room_versions v WHERE v.job_id=%s AND v.version=%s AND v.ready AND v.manifest_key=%s
            AND v.version=(SELECT max(version) FROM room_versions WHERE job_id=v.job_id)""", (job["job_id"], job["scene_version"], job["manifest_key"])).fetchone()
    if not updated:
        # Only a changed room version proves a scene mismatch; anything else means the lease was lost or cancelled.
        raise LocalizationError("Alignment was cancelled or the room changed before the result was saved. Retry using the current room.",
                                "CANCELLED" if current else "SCENE_MISMATCH", diagnostics)


def process_alignment(storage, job, lease, engine=None):
    manifest, attempt, image = prepare_alignment(storage, job)
    with tempfile.TemporaryDirectory(prefix="room-camera-alignment-") as temporary:
        temporary = Path(temporary)
        image_path = temporary / "capture.jpg"
        image_path.write_bytes(image)
        live_size = (job["image_width"], job["image_height"])
        if engine:
            result = engine.localize(image_path, manifest, live_size, attempt=attempt, lease=lease)
        else:
            result = register_image(attempt, image_path, manifest, live_size, temporary, lease)
    lease.check()
    save_result(job, result, lease.close())


def extend(job, seconds, cap_minutes=55):
    """Gives a running alignment `seconds` more life (a processor run takes longer than the GPU's ten minutes), never past
    `cap_minutes` after its creation (frames older than an hour are swept). Returns the new expires_at, None when the lease is gone."""
    with connect() as db:
        row = db.execute("""UPDATE room_camera_alignments SET expires_at=GREATEST(expires_at,LEAST(created_at+make_interval(mins=>%s),
                now()+make_interval(secs=>%s))),lease_until=LEAST(now()+interval '120 seconds',GREATEST(expires_at,LEAST(created_at+make_interval(mins=>%s),
                now()+make_interval(secs=>%s)))),updated_at=now()
            WHERE id=%s AND lease_token=%s AND state='RUNNING' AND lease_until>now() AND expires_at>now() RETURNING expires_at""",
            (int(cap_minutes), float(seconds), int(cap_minutes), float(seconds), job["id"], job["lease_token"])).fetchone()
    return row["expires_at"] if row else None


def fail(job, code, message, diagnostics=None, timings=None):
    with connect() as db:
        db.execute("""UPDATE room_camera_alignments SET state='FAILED',stage='failed',error=%s,error_code=%s,diagnostics=%s,
            timings=COALESCE(%s,timings),result=NULL,lease_token=NULL,lease_until=NULL,updated_at=now()
            WHERE id=%s AND lease_token=%s AND state='RUNNING'""",
            (message[:1000], code if code in CODES else "WORKER_ERROR", Jsonb(diagnostics) if diagnostics else None,
             Jsonb(timings) if timings is not None else None, job["id"], job["lease_token"]))


class Prewarm:
    """Builds missing room map caches while idle, one bounded child process at a time; a claimed alignment preempts it."""
    def __init__(self, root):
        self.root, self.process, self.target, self.started, self.failed, self.next_scan = root, None, None, 0., {}, 0.
        self.limit = float(os.environ.get("ROOM_LOCALIZER_PREWARM_TIMEOUT_S", "1800"))

    def candidate(self):
        from . import map_cache
        with connect() as db:
            rooms = db.execute("""SELECT j.id,(SELECT manifest_key FROM room_versions WHERE job_id=j.id AND ready ORDER BY version DESC LIMIT 1) latest,
                (SELECT manifest_key FROM room_versions WHERE job_id=j.id AND version=1) original
                FROM room_jobs j WHERE j.state='READY' AND j.kind='capture' ORDER BY j.updated_at DESC LIMIT 20""").fetchall()
        for room in rooms:
            try:
                attempt = attempt_directory(room["latest"] or room["original"] or "", room["id"], original_key=room["original"])
                if map_cache.status(self.root, attempt) != "full" and time.monotonic() - self.failed.get(str(attempt), -1e9) > 3600:
                    map_cache.source_files(attempt)
                    return attempt
            except Exception:
                continue
        return None

    def tick(self):
        if self.process and self.process.poll() is None:
            if time.monotonic() - self.started > self.limit:
                self.stop()
                self.failed[str(self.target)] = time.monotonic()
            return
        if self.process:
            if self.process.returncode:
                self.failed[str(self.target)] = time.monotonic()
                LOGGER.warning("Room map cache prewarm stopped (exit %s)", self.process.returncode)
            self.process = None
        if time.monotonic() < self.next_scan:
            return
        self.next_scan = time.monotonic() + 30
        try:
            attempt = self.candidate()
        except Exception:
            LOGGER.warning("Room map cache prewarm could not list rooms")
            return
        if attempt:
            package_root = str(Path(__file__).resolve().parent.parent)
            self.target, self.started = attempt, time.monotonic()
            # Lower priority, so even a late preemption barely delays a request.
            self.process = subprocess.Popen(["nice", "-n", "10", sys.executable, "-m", "room_worker.map_cache", "build", str(attempt), "--aliked",
                                             "--root", str(self.root)],
                                            env={**os.environ, "PYTHONPATH": package_root + os.pathsep + os.environ.get("PYTHONPATH", "")},
                                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
            LOGGER.info("Room map cache prewarm started")

    def stop(self):
        if self.process and self.process.poll() is None:
            os.killpg(self.process.pid, signal.SIGTERM)
            try:
                self.process.wait(timeout=3)
            except subprocess.TimeoutExpired:
                os.killpg(self.process.pid, signal.SIGKILL)
                self.process.wait(timeout=3)
            LOGGER.info("Room map cache prewarm preempted")
            self.next_scan = time.monotonic() + 30
        self.process = None


def main():
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    storage = storage_client()
    legacy = os.environ.get("ROOM_LOCALIZER_LEGACY") == "1"
    engine = prewarm = None
    if legacy:
        if not shutil.which("colmap"):
            raise RuntimeError("Camera localizer requires COLMAP in the worker image")
        LOGGER.info("CPU camera localizer ready, legacy COLMAP path (%s threads)", THREADS)
    else:
        from .localizer_engine import Engine
        engine = Engine()
        prewarm = Prewarm(engine.root)
        LOGGER.info("CPU camera localizer ready, resident engine")
    while True:
        job = lease = None
        try:
            expire_and_clean(storage)
            job = claim()
            if job is None:
                if prewarm:
                    prewarm.tick()
                time.sleep(3)
                continue
            if prewarm:
                prewarm.stop()
            lease = AlignmentLease(job)
            if engine:
                lease.budget(engine.cold_seconds)
            with lease:
                process_alignment(storage, job, lease, engine)
            LOGGER.info("Camera alignment completed")
        except Exception as error:
            coded = isinstance(error, LocalizationError)
            if coded:
                LOGGER.warning("Camera alignment stopped (%s): %s", error.code, error)
            else:
                LOGGER.warning("Camera alignment stopped (%s)", type(error).__name__)
            if job:
                try:
                    fail(job, error.code if coded else "WORKER_ERROR", str(error) if coded else WORKER_ERROR_MESSAGE,
                         error.diagnostics if coded else None, lease.close() if lease else None)
                except Exception:
                    LOGGER.warning("Alignment failure will be recovered after its lease expires")
            time.sleep(3)
        finally:
            if job:
                remove_frame(storage, job)


if __name__ == "__main__":
    if len(sys.argv) == 4 and sys.argv[1] == "--solve-pose":
        try:
            solve_pose(sys.argv[2], sys.argv[3])
        except Exception as failure:
            write_error(failure)
            raise
    else:
        main()
