"""Per-revision cache of a room's camera map for fast camera localization.

The reconstruction (database.db, sparse/0) is read in place and read-only; nothing is copied per request. A cache directory
`<root>/<job>/<attempt>/<key>/` holds the map arrays, per-view SIFT features with their 3D point ids, a retrieval summary and
(optionally, for a diverse subset of views, and lazily for the rest) ALIKED features. The key changes whenever any source file
changes; `ready.json` is written last, so a half-written cache is never used.
Usage: python -m room_worker.map_cache build <attempt dir> [--aliked] [--progress <file>] [--root <cache root>]
"""
import hashlib
import json
import logging
import math
import os
import shutil
import signal
import sqlite3
import struct
import sys
import tempfile
import time
from pathlib import Path

import numpy as np

LOGGER = logging.getLogger("room-camera-localizer")
MAP_CACHE_REVISION = 1
SOURCES = ("colmap/database.db", "colmap/sparse/0/cameras.bin", "colmap/sparse/0/images.bin", "colmap/sparse/0/points3D.bin")
CAMERA_MODELS = {0: ("SIMPLE_PINHOLE", 3), 1: ("PINHOLE", 4), 2: ("SIMPLE_RADIAL", 4), 3: ("RADIAL", 5), 4: ("OPENCV", 8),
                 5: ("OPENCV_FISHEYE", 8), 6: ("FULL_OPENCV", 12), 7: ("FOV", 5), 8: ("SIMPLE_RADIAL_FISHEYE", 4),
                 9: ("RADIAL_FISHEYE", 5), 10: ("THIN_PRISM_FISHEYE", 12)}
POINT2D = np.dtype([("x", "<f8"), ("y", "<f8"), ("id", "<i8")])
ALIKED_SUBSET = 240
ALIKED_KEYPOINTS = 2048
ALIKED_RESIZE = 1024


def aliked_resize():
    """Long side ALIKED runs at: 1024 px, or ROOM_LOCALIZER_ALIKED_RESIZE (the LHC processor fallback uses 512: at 1024 one
    forward pass alone needs ~1 GB on the processor, at 512 ~0.25 GB)."""
    try:
        value = int(os.environ.get("ROOM_LOCALIZER_ALIKED_RESIZE", ALIKED_RESIZE))
    except ValueError:
        return ALIKED_RESIZE
    return min(2048, max(320, value))


def aliked_name(resize=None):
    """Cache folder (and `<name>.json` completion marker) of ALIKED features at one size: features of different sizes never mix."""
    resize = resize or aliked_resize()
    return "aliked" if resize == ALIKED_RESIZE else f"aliked-{resize}"


def error(message, code="MAP_UNAVAILABLE"):
    from .localizer import LocalizationError
    return LocalizationError(message, code)


def default_root():
    return Path(os.environ.get("ROOM_LOCALIZER_CACHE") or Path(tempfile.gettempdir()) / "room-localizer-cache")


def cap_bytes():
    return int(float(os.environ.get("ROOM_LOCALIZER_CACHE_GIB", "8")) * 1024 ** 3)


def source_files(attempt):
    dataset = Path(attempt) / "dataset"
    files = [dataset / name for name in SOURCES]
    if not all(path.is_file() for path in files):
        raise error("The original room camera map is no longer available. Use manual floor matching, or reconstruct the room again.")
    return files


def cache_key(attempt):
    """sha256 of the attempt path, (size, mtime_ns) of every source file (and a non-empty WAL) and the cache revision."""
    files = source_files(attempt)
    wal = Path(str(files[0]) + "-wal")
    stats = [(path.name, path.stat().st_size, path.stat().st_mtime_ns) for path in files + ([wal] if wal.is_file() and wal.stat().st_size else [])]
    return hashlib.sha256(json.dumps([str(Path(attempt)), stats, MAP_CACHE_REVISION]).encode()).hexdigest()[:24]


def directory(root, attempt, key):
    attempt = Path(attempt)
    return Path(root) / attempt.parent.name / attempt.name / key


def write_json(path, value):
    temporary = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    temporary.write_text(json.dumps(value))
    os.replace(temporary, path)


def save_npz(path, **arrays):
    temporary = path.with_name(f".{path.stem}.{os.getpid()}.tmp.npz")
    np.savez(temporary, **arrays)
    os.replace(temporary, path)


def read_cameras(path):
    data = Path(path).read_bytes()
    count, offset, cameras = struct.unpack_from("<Q", data, 0)[0], 8, {}
    for _ in range(count):
        camera_id, model_id, width, height = struct.unpack_from("<iiQQ", data, offset)
        offset += 24
        if model_id not in CAMERA_MODELS:
            raise error("The room camera map uses an unknown lens model. Reconstruct the room again.")
        size = CAMERA_MODELS[model_id][1]
        cameras[camera_id] = (model_id, width, height, struct.unpack_from(f"<{size}d", data, offset))
        offset += 8 * size
    return cameras


def quaternion_matrix(w, x, y, z):
    norm = math.sqrt(w * w + x * x + y * y + z * z)
    w, x, y, z = w / norm, x / norm, y / norm, z / norm
    return np.array([[1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y)],
                     [2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x)],
                     [2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y)]])


def read_images(path):
    """[(image_id, name, camera_id, rotation 3x3, translation 3, points2D structured array)] of a COLMAP images.bin."""
    data = Path(path).read_bytes()
    count, offset, images = struct.unpack_from("<Q", data, 0)[0], 8, []
    for _ in range(count):
        image_id, qw, qx, qy, qz, tx, ty, tz, camera_id = struct.unpack_from("<i7di", data, offset)
        offset += 64
        end = data.index(b"\0", offset)
        name = data[offset:end].decode()
        offset = end + 1
        points = struct.unpack_from("<Q", data, offset)[0]
        offset += 8
        images.append((image_id, name, camera_id, quaternion_matrix(qw, qx, qy, qz), np.array([tx, ty, tz]), np.frombuffer(data, POINT2D, points, offset)))
        offset += POINT2D.itemsize * points
    return images


def read_points(path):
    data = Path(path).read_bytes()
    count, offset = struct.unpack_from("<Q", data, 0)[0], 8
    head = struct.Struct("<Q3d3BdQ")
    ids, xyz = np.empty(count, np.int64), np.empty((count, 3))
    for index in range(count):
        values = head.unpack_from(data, offset)
        ids[index], xyz[index] = values[0], values[1:4]
        offset += head.size + 8 * values[8]
    order = np.argsort(ids)
    return ids[order], xyz[order]


def open_database(path, folder):
    """Read-only, in place. A non-empty WAL (never left by a finished reconstruction) is recovered once into the build folder."""
    wal = Path(str(path) + "-wal")
    if not wal.is_file() or wal.stat().st_size == 0:
        return sqlite3.connect(f"file:{Path(path).as_posix()}?mode=ro&immutable=1", uri=True)
    copy = folder / "private-source.db"
    shutil.copyfile(path, copy)
    shutil.copyfile(wal, Path(str(copy) + "-wal"))
    return sqlite3.connect(copy)


def normalized(descriptors):
    values = np.asarray(descriptors, dtype=np.float32)
    return values / np.maximum(np.linalg.norm(values, axis=1, keepdims=True), 1e-12)


def pooled(descriptors):
    if not len(descriptors):
        return np.zeros(128, np.float32)
    value = normalized(descriptors).mean(axis=0)
    length = float(np.linalg.norm(value))
    return (value / length if length > 1e-8 else value).astype(np.float32)


def diverse_subset(centers, forwards, count=ALIKED_SUBSET):
    """Deterministic farthest-point sampling over camera centre (scaled to the capture spread) and viewing direction."""
    centers, forwards = np.asarray(centers, dtype=float).reshape(-1, 3), np.asarray(forwards, dtype=float).reshape(-1, 3)
    if len(centers) <= count:
        return list(range(len(centers)))
    middle = np.median(centers, axis=0)
    spread = max(float(np.median(np.linalg.norm(centers - middle, axis=1))), 1e-9)
    features = np.hstack((centers / spread, forwards))
    chosen = [int(np.argmin(np.linalg.norm(centers - middle, axis=1)))]
    distance = np.linalg.norm(features - features[chosen[0]], axis=1)
    while len(chosen) < count:
        index = int(np.argmax(distance))
        chosen.append(index)
        distance = np.minimum(distance, np.linalg.norm(features - features[index], axis=1))
    return sorted(chosen)


def status(root, attempt):
    """None (no cache), "sift" (SIFT + retrieval ready) or "full" (the ALIKED subset is ready too)."""
    try:
        folder = directory(root, attempt, cache_key(attempt))
    except Exception:
        return None
    if not (folder / "ready.json").is_file():
        return None
    return "full" if (folder / f"{aliked_name()}.json").is_file() else "sift"


def build(attempt, root=None, progress=None, check=None, with_aliked=False, models=None):
    """Build (or complete) the cache of one attempt and return its folder. `progress(completed, total, unit, activity)`."""
    root, attempt = Path(root or default_root()), Path(attempt)
    files = source_files(attempt)
    key = cache_key(attempt)
    final = directory(root, attempt, key)
    progress = progress or (lambda *_: None)
    check = check or (lambda: None)
    if not (final / "ready.json").is_file():
        final.parent.mkdir(parents=True, exist_ok=True)
        building = Path(tempfile.mkdtemp(prefix=f"{key}.building-", dir=final.parent))
        try:
            build_sift(attempt, files, building, key, progress, check)
            (building / "private-source.db").unlink(missing_ok=True)
            Path(str(building / "private-source.db") + "-wal").unlink(missing_ok=True)
            try:
                os.rename(building, final)
            except OSError:
                if not (final / "ready.json").is_file():
                    raise
        finally:
            shutil.rmtree(building, ignore_errors=True)
        for stale in final.parent.iterdir():
            # Older revisions of this attempt can never be used again.
            if stale.name != key and not stale.name.startswith("."):
                shutil.rmtree(stale, ignore_errors=True)
        LOGGER.info("Room map cache ready for %s/%s", attempt.parent.name, attempt.name)
    if with_aliked and not (final / f"{aliked_name()}.json").is_file():
        build_aliked(MapCache(final, attempt), models, progress, check)
    evict(root, cap_bytes(), keep={attempt.parent.name})
    return final


def build_sift(attempt, files, folder, key, progress, check):
    database, cameras_path, images_path, points_path = files
    cameras, images = read_cameras(cameras_path), read_images(images_path)
    point_ids, xyz = read_points(points_path)
    if len(images) < 3 or len(point_ids) < 100:
        raise error("This room does not retain enough stable background features. Use manual floor matching or a better room capture.")
    (folder / "sift").mkdir()
    rows = []
    with open_database(database, folder) as db:
        names = {row[1]: row[0] for row in db.execute("SELECT image_id,name FROM images")}
        if any(names.get(name) != image_id for image_id, name, *_ in images):
            raise error("The saved room feature database and camera map disagree. Use manual matching or reconstruct the room again.")
        for index, (image_id, name, camera_id, rotation, translation, points) in enumerate(images):
            check()
            keypoints = db.execute("SELECT rows,cols,data FROM keypoints WHERE image_id=?", (image_id,)).fetchone()
            descriptors = db.execute("SELECT rows,cols,data FROM descriptors WHERE image_id=?", (image_id,)).fetchone()
            if camera_id not in cameras or not keypoints or not descriptors or keypoints[0] != len(points) or descriptors[0] != keypoints[0] \
                    or descriptors[1] != 128 or keypoints[1] < 2:
                raise error("The saved room feature database and camera map disagree. Use manual matching or reconstruct the room again.")
            pixels = np.frombuffer(keypoints[2], np.float32).reshape(keypoints[0], keypoints[1])[:, :2]
            values = np.frombuffer(descriptors[2], np.uint8).reshape(descriptors[0], 128)
            ids = points["id"].astype(np.int64)
            found = np.searchsorted(point_ids, ids).clip(0, len(point_ids) - 1)
            ids = np.where((ids >= 0) & (point_ids[found] == ids), ids, -1)
            save_npz(folder / "sift" / f"{image_id}.npz", keypoints=np.ascontiguousarray(pixels), descriptors=values, point3D=ids)
            rows.append((image_id, name, camera_id, rotation, translation, pooled(values)))
            progress(index + 1, len(images), "room views", "Preparing the room map for fast camera matching")
    rotations = np.asarray([row[3] for row in rows])
    translations = np.asarray([row[4] for row in rows])
    centers = -np.einsum("nji,nj->ni", rotations, translations)
    forwards = rotations[:, 2, :]
    camera_ids = sorted(cameras)
    params = np.zeros((len(camera_ids), 12))
    for index, camera_id in enumerate(camera_ids):
        params[index, :len(cameras[camera_id][3])] = cameras[camera_id][3]
    save_npz(folder / "model.npz", image_ids=np.asarray([row[0] for row in rows], np.int64), names=np.asarray([row[1] for row in rows]),
             camera_ids=np.asarray([row[2] for row in rows], np.int64), rotations=rotations, translations=translations,
             cameras=np.asarray(camera_ids, np.int64), models=np.asarray([cameras[c][0] for c in camera_ids], np.int64),
             widths=np.asarray([cameras[c][1] for c in camera_ids], np.int64), heights=np.asarray([cameras[c][2] for c in camera_ids], np.int64),
             params=params, point_ids=point_ids, points=xyz)
    save_npz(folder / "retrieval.npz", pooled=np.asarray([row[5] for row in rows], np.float32), centers=centers, forwards=forwards)
    focal = float(np.median([cameras[c][3][0] / max(cameras[c][1], cameras[c][2]) for c in camera_ids]))
    write_json(folder / "ready.json", {"revision": MAP_CACHE_REVISION, "key": key, "images": len(rows), "points": int(len(point_ids)),
                                        "focalPrior": focal, "builtAt": int(time.time() * 1000)})


def remove_partial_files(folder):
    """Temporary files of an interrupted writer (another process); finished per-view files stay and are reused."""
    for partial in Path(folder).glob(".*.tmp*"):
        if f".{os.getpid()}.tmp" not in partial.name:
            partial.unlink(missing_ok=True)


def build_aliked(cache, models, progress, check):
    """Resumable: views already extracted by an earlier (preempted) build or by requests are read, not extracted again."""
    remove_partial_files(cache.folder / aliked_name())
    subset = [int(cache.image_ids[i]) for i in diverse_subset(cache.centers, cache.forwards)]
    missing = [image_id for image_id in subset if not (cache.folder / aliked_name() / f"{image_id}.npz").is_file()]
    if missing and models is None:
        from .localizer_engine import load_models
        models = load_models()
    done = len(subset) - len(missing)
    for index, image_id in enumerate(missing):
        check()
        cache.aliked(image_id, models)
        progress(done + index + 1, len(subset), "room views", "Preparing learned room features")
    write_json(cache.folder / f"{aliked_name()}.json", {"views": len(subset), "builtAt": int(time.time() * 1000)})


class MapCache:
    """A ready cache folder: small map arrays in memory, per-view features read on demand."""
    def __init__(self, folder, attempt):
        self.folder, self.attempt = Path(folder), Path(attempt)
        self.meta = json.loads((self.folder / "ready.json").read_text())
        with np.load(self.folder / "model.npz", allow_pickle=False) as model:
            for name in model.files:
                setattr(self, name, model[name])
        with np.load(self.folder / "retrieval.npz", allow_pickle=False) as retrieval:
            self.pooled, self.centers, self.forwards = retrieval["pooled"], retrieval["centers"], retrieval["forwards"]
        self.index = {int(image_id): i for i, image_id in enumerate(self.image_ids)}
        self.by_name = {str(name): int(image_id) for name, image_id in zip(self.names, self.image_ids)}
        self.camera_index = {int(camera_id): i for i, camera_id in enumerate(self.cameras)}
        self.focal_prior = float(self.meta["focalPrior"])
        self.touch()

    def touch(self):
        try:
            (self.folder / "used").touch()
        except OSError:
            pass

    def rank(self, query_descriptors):
        """Reference image ids, most similar pooled descriptor first (ties by name)."""
        scores = self.pooled @ pooled(query_descriptors)
        return [int(self.image_ids[i]) for i in sorted(range(len(scores)), key=lambda i: (-float(scores[i]), str(self.names[i])))]

    def sift(self, image_id):
        with np.load(self.folder / "sift" / f"{image_id}.npz", allow_pickle=False) as data:
            return data["keypoints"], data["descriptors"], data["point3D"]

    def points3D(self, ids):
        found = np.searchsorted(self.point_ids, ids)
        return self.points[found]

    def camera(self, image_id):
        import pycolmap
        index = self.camera_index[int(self.camera_ids[self.index[image_id]])]
        name, size = CAMERA_MODELS[int(self.models[index])]
        return pycolmap.Camera(model=name, width=int(self.widths[index]), height=int(self.heights[index]), params=self.params[index, :size].tolist())

    def matrix(self, image_id):
        index = self.index[image_id]
        return np.column_stack((self.rotations[index], self.translations[index]))

    def aliked(self, image_id, models):
        """Cached ALIKED features of one reference view; extracted (and cached) on first use."""
        path = self.folder / aliked_name() / f"{image_id}.npz"
        if path.is_file():
            try:
                with np.load(path, allow_pickle=False) as data:
                    return data["keypoints"], data["descriptors"].astype(np.float32), data["image_size"], data["static"]
            except (OSError, ValueError, KeyError):
                path.unlink(missing_ok=True)
        root = (self.attempt / "dataset/images").resolve()
        name = str(self.names[self.index[image_id]])
        source = (root / name).resolve()
        if not source.is_relative_to(root) or not source.is_file():
            raise error("The room source images are unavailable. Reconstruct the room or use floor matching.")
        keypoints, descriptors, size = models.extract(source)
        camera = self.camera(image_id)
        if not np.allclose(size, [camera.width, camera.height], atol=1):
            raise error("Room source image dimensions disagree with its camera map.")
        mask_path = self.attempt / "dataset/masks" / Path(name).with_suffix(".png")
        static = np.ones(len(keypoints), bool)
        if mask_path.is_file():
            from PIL import Image
            with Image.open(mask_path) as image:
                mask = np.asarray(image.convert("L")) > 127
            x, y = np.rint(keypoints).astype(int).T
            inside = (x >= 0) & (y >= 0) & (x < mask.shape[1]) & (y < mask.shape[0])
            static = inside.copy()
            static[inside] = mask[y[inside], x[inside]]
        path.parent.mkdir(exist_ok=True)
        try:
            save_npz(path, keypoints=keypoints.astype(np.float32), descriptors=descriptors.astype(np.float16), image_size=np.asarray(size, np.float32), static=static)
        except OSError:
            LOGGER.warning("Learned room features could not be cached")
        return keypoints.astype(np.float32), descriptors.astype(np.float16).astype(np.float32), np.asarray(size, np.float32), static


def folder_size(path):
    total = 0
    for base, _, names in os.walk(path):
        for name in names:
            try:
                total += os.lstat(os.path.join(base, name)).st_size
            except OSError:
                pass
    return total


def last_used(path):
    times = [0.]
    for marker in Path(path).glob("*/*/used"):
        try:
            times.append(marker.stat().st_mtime)
        except OSError:
            pass
    for marker in Path(path).glob("*/*/ready.json"):
        try:
            times.append(marker.stat().st_mtime)
        except OSError:
            pass
    return max(times)


def evict(root, cap, keep=()):
    """Remove abandoned partial builds, then whole rooms, least recently used first, until the cache fits `cap` bytes."""
    root = Path(root)
    if not root.is_dir():
        return
    now = time.time()
    for partial in root.glob("*/*/*.building-*"):
        try:
            if now - partial.stat().st_mtime > 3 * 3600:
                shutil.rmtree(partial, ignore_errors=True)
        except OSError:
            pass
    rooms = [(last_used(path), path.name, folder_size(path), path) for path in root.iterdir() if path.is_dir()]
    total = sum(size for _, _, size, _ in rooms)
    for _, name, size, path in sorted(rooms):
        if total <= cap:
            break
        if name in keep:
            continue
        shutil.rmtree(path, ignore_errors=True)
        total -= size
        LOGGER.info("Room map cache evicted a least recently used room")


def main(arguments):
    import argparse
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=["build"])
    parser.add_argument("attempt")
    parser.add_argument("--aliked", action="store_true")
    parser.add_argument("--progress")
    parser.add_argument("--root")
    options = parser.parse_args(arguments)
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    progress_path = Path(options.progress) if options.progress else None
    last = [0.]

    def progress(completed, total, unit, activity):
        if progress_path and (completed == total or time.monotonic() - last[0] >= .5):
            last[0] = time.monotonic()
            write_json(progress_path, {"stage": "load_room_map", "completed": completed, "total": total, "unit": unit, "activity": activity})
    # Preemption (SIGTERM) unwinds normally, so `finally` removes the partial build folder.
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
    try:
        build(options.attempt, options.root, progress=progress, with_aliked=options.aliked)
    except Exception as failure:
        from .localizer import write_error
        print(f"Room map cache build stopped: {type(failure).__name__}", file=sys.stderr)
        write_error(failure)
        sys.exit(1)


if __name__ == "__main__":
    main(sys.argv[1:])
