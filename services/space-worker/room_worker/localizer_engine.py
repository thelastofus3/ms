"""Resident camera localization: models loaded once per process, room maps read from the per-revision cache.

Method A (sift_pnp): query SIFT -> pooled-descriptor retrieval -> cross-checked ratio matching against cached reference SIFT ->
per-pair fundamental-matrix check -> 3D point voting -> PnP. Method B (aliked_lightglue_pnp): query ALIKED -> LightGlue against
cached reference ALIKED -> triangulation from fixed room cameras -> PnP. PnP RANSAC always runs in a one-process pool that is
killed and recreated when a request's deadline or cancellation arrives. Acceptance gates are `localizer.validated_registration`.
"""
import collections
import concurrent.futures
import logging
import math
import multiprocessing
import os
import sys
import tempfile
import time
from concurrent.futures.process import BrokenProcessPool
from pathlib import Path

import numpy as np
import pycolmap
from PIL import Image

from . import learned_localizer as learned
from . import localizer as loc
from . import map_cache
from .localizer_models import DEFAULT_TORCH_HOME, ensure_localizer_models

LOGGER = logging.getLogger("room-camera-localizer")
MODEL_LOADS = 0
RETRIEVAL_K = 20
CLASSIC_BATCHES = 3
LEARNED_LIMIT = 48
METHODS = ("sift_pnp", "aliked_lightglue_pnp")
POSE_ERROR = "The camera pose could not be estimated reliably. Show a wider room view and retry."


def device_name(torch):
    """ROOM_LOCALIZER_DEVICE: cpu (default), cuda (or gpu), or auto (the card when one is visible, as in an LHC batch job)."""
    wanted = os.environ.get("ROOM_LOCALIZER_DEVICE", "cpu").strip().lower()
    wanted = "cuda" if wanted == "gpu" else wanted
    if wanted == "auto":
        return "cuda" if torch.cuda.is_available() else "cpu"
    return wanted if wanted in ("cpu", "cuda") else "cpu"


class Models:
    """ALIKED + LightGlue, loaded once (CPU unless ROOM_LOCALIZER_DEVICE selects the card)."""
    def __init__(self, threads):
        global MODEL_LOADS
        os.environ["TORCH_HOME"] = os.environ.get("ROOM_LOCALIZER_TORCH_HOME", DEFAULT_TORCH_HOME)
        weights = ensure_localizer_models()
        import torch
        from lightglue import ALIKED, LightGlue
        from lightglue.utils import load_image
        torch.set_num_threads(threads)
        if threads == 1:
            # The LHC processor fallback: one core and a task limit, so no inter-op pool either.
            try:
                torch.set_num_interop_threads(1)
            except RuntimeError:
                pass
        torch.hub.set_dir(str(weights["aliked"].parent.parent))
        self.torch, self.load_image, self.device = torch, load_image, torch.device(device_name(torch))
        self.extractor = ALIKED(max_num_keypoints=map_cache.ALIKED_KEYPOINTS).eval().to(self.device)
        # The camera frame keeps its strongest keypoints, not those above ALIKED's 0.2 score: a dim 1280x720 LHC camera frame at the
        # processor's 512 px gave 138 keypoints, top-k 2048 (2026-12-10). Room views keep the cached threshold features.
        self.query_extractor = query_extractor(ALIKED, self.device)
        self.matcher = LightGlue(features="aliked", flash=False).eval().to(self.device)
        MODEL_LOADS += 1
        LOGGER.info("Camera localizer models loaded (ALIKED + LightGlue on %s, %s CPU threads)", self.device, threads)

    def features(self, path, extractor=None):
        # The extractor works at aliked_resize() (1024 px; 512 on the processor fallback), keypoints come back in the frame's own pixels.
        with self.torch.inference_mode():
            return (extractor or self.extractor).extract(self.load_image(path).to(self.device), resize=map_cache.aliked_resize())

    def query(self, path):
        return self.features(path, self.query_extractor)

    def extract(self, path):
        features = self.features(path)
        return tuple(features[name][0].cpu().numpy() for name in ("keypoints", "descriptors", "image_size"))

    def match(self, query, keypoints, descriptors, size):
        torch = self.torch
        reference = {"keypoints": torch.from_numpy(np.ascontiguousarray(keypoints, np.float32))[None].to(self.device),
                     "descriptors": torch.from_numpy(np.ascontiguousarray(descriptors, np.float32))[None].to(self.device),
                     "image_size": torch.from_numpy(np.asarray(size, np.float32))[None].to(self.device)}
        with torch.inference_mode():
            return self.matcher({"image0": query, "image1": reference})["matches"][0].cpu().numpy()


def query_extractor(aliked, device):
    """ALIKED for the camera frame: top-k mode (detection_threshold 0) keeps ALIKED_KEYPOINTS keypoints whatever the contrast."""
    return aliked(max_num_keypoints=map_cache.ALIKED_KEYPOINTS, detection_threshold=0.).eval().to(device)


def default_threads():
    return max(1, min(8, int(os.environ.get("ROOM_LOCALIZER_TORCH_THREADS", "4"))))


def load_models(threads=None):
    return Models(threads or default_threads())


def match_sift(query, reference, usable, ratio=.8, max_angle=.7, chunk=1024):
    """Cross-checked nearest neighbours of unit descriptors with COLMAP's angle ratio test, only into `usable` reference rows.

    Returns (query indices, reference indices). The forward ratio test sees every reference keypoint, like COLMAP.
    """
    empty = np.empty(0, np.int64), np.empty(0, np.int64)
    candidates = np.flatnonzero(usable)
    if not len(query) or len(reference) < 2 or not len(candidates):
        return empty
    transposed = np.ascontiguousarray(reference.T)
    best, passed = np.empty(len(query), np.int64), np.empty(len(query), bool)
    for start in range(0, len(query), chunk):
        similarity = query[start:start + chunk] @ transposed
        rows = np.arange(len(similarity))
        index = similarity.argmax(axis=1)
        first = similarity[rows, index].copy()
        similarity[rows, index] = -2
        second = similarity.max(axis=1)
        angle, other = np.arccos(np.clip(first, -1, 1)), np.arccos(np.clip(second, -1, 1))
        best[start:start + chunk], passed[start:start + chunk] = index, (angle <= max_angle) & (angle < ratio * other)
    similarity = reference[candidates] @ query.T
    rows = np.arange(len(similarity))
    index = similarity.argmax(axis=1)
    first = similarity[rows, index].copy()
    similarity[rows, index] = -2
    second = similarity.max(axis=1) if similarity.shape[1] > 1 else np.full(len(rows), -1.)
    angle, other = np.arccos(np.clip(first, -1, 1)), np.arccos(np.clip(second, -1, 1))
    keep = (angle <= max_angle) & (angle < ratio * other) & passed[index] & (best[index] == candidates)
    return index[keep].astype(np.int64), candidates[keep].astype(np.int64)


def verified_mask(query_points, reference_points):
    """Two-view geometry check (fundamental matrix, 4 px, >= 15 inliers) like the room's own matching."""
    if len(query_points) < 15:
        return np.zeros(len(query_points), bool)
    options = pycolmap.RANSACOptions(max_error=4.)
    options.max_num_trials = 2000
    result = pycolmap.estimate_fundamental_matrix(np.asarray(query_points, float), np.asarray(reference_points, float), options)
    if not result or int(result["num_inliers"]) < 15:
        return np.zeros(len(query_points), bool)
    return np.asarray(result["inlier_mask"], bool)


class DeadlineLease:
    """Stand-in lease for callers without a database row (probe, evaluation): a deadline and nothing to cancel."""
    def __init__(self, seconds=600):
        self.claimed = time.monotonic()
        self.deadline = self.expires = self.claimed + seconds
        self.timings, self.current = {}, None

    def budget(self, seconds):
        self.deadline = min(self.expires, self.claimed + seconds)

    def check(self):
        if time.monotonic() >= self.deadline:
            raise loc.LocalizationError("Automatic alignment did not finish in time. Show more of the room background and retry.", "WORKER_TIMEOUT")

    def stage(self, name):
        self.check()
        self.close()
        self.current = (name, time.monotonic())

    def close(self):
        if self.current:
            name, started = self.current
            self.timings[name] = self.timings.get(name, 0) + int(round((time.monotonic() - started) * 1000))
            self.current = None
        return dict(self.timings)

    def progress(self, completed, total, unit, activity, force=False):
        self.check()


class Engine:
    def __init__(self, root=None, models=None, load=True, threads=None):
        self.root = Path(root or map_cache.default_root())
        self.warm_seconds = float(os.environ.get("ROOM_LOCALIZER_WARM_TIMEOUT_S", "120"))
        self.cold_seconds = float(os.environ.get("ROOM_LOCALIZER_COLD_TIMEOUT_S", "300"))
        self.threads = threads or default_threads()
        self.models = models if models is not None else (load_models(self.threads) if load else None)
        self.maps = collections.OrderedDict()
        self.sift = None
        self.pool = None
        # ROOM_LOCALIZER_INLINE_SOLVER=1 (the LHC processor fallback): PnP runs in this process, no second interpreter
        # (~150 MB and more tasks against the tenant's limits); the dispatcher's own deadline kills the whole job instead.
        self.inline = os.environ.get("ROOM_LOCALIZER_INLINE_SOLVER") == "1"
        self.reset_pool()

    # Solver process -----------------------------------------------------------------------------------------------
    def reset_pool(self):
        if self.inline:
            return
        if self.pool is not None:
            for process in list(getattr(self.pool, "_processes", {}).values()):
                try:
                    process.kill()
                except Exception:
                    pass
            self.pool.shutdown(wait=False, cancel_futures=True)
        self.pool = concurrent.futures.ProcessPoolExecutor(max_workers=1, mp_context=multiprocessing.get_context("spawn"))
        # Start the child and import the solver now, not inside the next request.
        self.pool.submit(loc.vote, [])

    def solve(self, image_points, room_points, size, focal, max_error, lease, timeout):
        return self.call(loc.solve_pose_arrays, (np.asarray(image_points, float), np.asarray(room_points, float), [int(size[0]), int(size[1])],
                                                 float(focal), float(max_error)), lease, timeout)

    def call(self, function, arguments, lease, timeout):
        """Runs `function` in the solver process; deadline or cancellation kills the process (a fresh one replaces it)."""
        lease.check()
        if self.inline:
            try:
                result = function(*arguments)
            except loc.LocalizationError:
                raise
            except Exception as error:
                raise loc.LocalizationError(POSE_ERROR, "WORKER_ERROR") from error
            lease.check()
            return result
        limit = min(lease.deadline, time.monotonic() + timeout)
        future = self.pool.submit(function, *arguments)
        while True:
            try:
                return future.result(timeout=.1)
            except concurrent.futures.TimeoutError:
                pass
            except BrokenProcessPool as error:
                self.reset_pool()
                raise loc.LocalizationError(POSE_ERROR, "WORKER_ERROR") from error
            except loc.LocalizationError:
                raise
            except Exception as error:
                raise loc.LocalizationError(POSE_ERROR, "WORKER_ERROR") from error
            try:
                lease.check()
                if time.monotonic() >= limit:
                    raise loc.LocalizationError(POSE_ERROR, "WORKER_TIMEOUT")
            except loc.LocalizationError:
                self.reset_pool()
                raise

    # Room maps ----------------------------------------------------------------------------------------------------
    def open_map(self, attempt, lease, methods=METHODS):
        """(MapCache, "warm" | "cold"). A missing cache is built (SIFT + retrieval only) in a bounded child process.

        Warm (the short budget) needs everything the requested methods read: the learned matcher also needs the prewarmed ALIKED
        subset (`aliked.json`); without it the learned stage extracts reference features itself and gets the cold budget.
        """
        attempt = Path(attempt)
        key = map_cache.cache_key(attempt)
        folder = map_cache.directory(self.root, attempt, key)
        ready = (folder / "ready.json").is_file()
        state = "warm" if ready and (tuple(methods) == ("sift_pnp",) or (folder / f"{map_cache.aliked_name()}.json").is_file()) else "cold"
        self.budget(lease, self.warm_seconds if state == "warm" else self.cold_seconds)
        if folder in self.maps and ready:
            self.maps.move_to_end(folder)
            self.maps[folder].touch()
            return self.maps[folder], state
        if not ready:
            with tempfile.TemporaryDirectory(prefix="room-map-cache-") as temporary:
                temporary = Path(temporary)
                loc.run_command([sys.executable, "-m", "room_worker.map_cache", "build", attempt, "--root", self.root,
                                 "--progress", temporary / "progress.json"],
                                temporary, lease, max(1., lease.deadline - time.monotonic()),
                                "The room map could not be prepared in time. Retry automatic alignment; later attempts are faster.",
                                progress_path=temporary / "progress.json")
        cache = map_cache.MapCache(folder, attempt)
        self.maps[folder] = cache
        while len(self.maps) > 2:
            self.maps.popitem(last=False)
        return cache, state

    @staticmethod
    def budget(lease, seconds):
        if hasattr(lease, "budget"):
            lease.budget(seconds)
            lease.progress(0, 1, "room map", "Loading the room map", force=True)

    def query_sift(self, frame):
        if self.sift is None:
            options = pycolmap.SiftExtractionOptions()
            options.max_num_features, options.max_image_size, options.num_threads = 4096, 1280, self.threads
            self.sift = pycolmap.Sift(options, pycolmap.Device.cpu)
        with Image.open(frame) as image:
            gray = np.ascontiguousarray(np.asarray(image.convert("L"), np.float32) / 255)
        keypoints, descriptors = self.sift.extract(gray)
        if self.inline:
            # One alignment per process on the processor fallback: the extractor's buffers go before the learned stage needs memory.
            self.sift = None
        if len(keypoints) < 30:
            raise loc.LocalizationError("Too few camera background features are visible. Show more textured room surfaces and retry.", "NO_MATCH")
        return np.asarray(keypoints[:, :2], float), map_cache.normalized(descriptors)

    # Requests -----------------------------------------------------------------------------------------------------
    def localize(self, frame, manifest, live_size, methods=METHODS, *, attempt, lease=None):
        """Validated registration of one camera JPEG (the result dict of `localizer.validated_registration`)."""
        lease = lease or DeadlineLease(self.cold_seconds)
        methods = tuple(method for method in methods if method in METHODS)
        if not methods:
            raise ValueError("No supported localization method")
        lease.stage("load_room_map")
        size = loc.check_frame(frame, live_size)
        cache, state = self.open_map(attempt, lease, methods)
        try:
            result = self.run(cache, frame, size, live_size, manifest, lease, methods)
        except loc.LocalizationError as error:
            if error.diagnostics is not None:
                error.diagnostics = {**error.diagnostics, "cache": state}
            raise
        result["diagnostics"]["cache"] = state
        return result

    def run(self, cache, frame, size, live_size, manifest, lease, methods):
        lease.stage("extract_features")
        keypoints, descriptors = self.query_sift(frame)
        ranked = cache.rank(descriptors)
        remaining = lease.deadline - time.monotonic()
        classic_end = time.monotonic() + (remaining if methods == ("sift_pnp",) else max(5., .35 * remaining))
        lease.stage("match_room")
        total = min(len(ranked), RETRIEVAL_K * CLASSIC_BATCHES)
        activity = "Comparing camera background with room viewpoints"
        lease.progress(0, total, "reference views checked", activity, force=True)
        verified, raw, counts, classic_error, checked = [], [], {}, None, 0
        for batch in range(CLASSIC_BATCHES):
            for image_id in ranked[batch * RETRIEVAL_K:(batch + 1) * RETRIEVAL_K]:
                lease.check()
                reference_points, reference_descriptors, point_ids = cache.sift(image_id)
                query_indices, reference_indices = match_sift(descriptors, map_cache.normalized(reference_descriptors), point_ids >= 0)
                mask = verified_mask(keypoints[query_indices], reference_points[reference_indices])
                raw.append((query_indices, point_ids[reference_indices]))
                verified.append((query_indices[mask], point_ids[reference_indices][mask]))
                counts[image_id] = (int(mask.sum()), len(query_indices))
                checked += 1
            lease.progress(checked, total, "reference views checked", activity, force=True)
            last = batch == CLASSIC_BATCHES - 1 or checked >= len(ranked) or time.monotonic() >= classic_end
            if "sift_pnp" in methods:
                try:
                    return self.estimate(cache, keypoints, verified, raw, size, live_size, manifest, lease, strong=not last, checked=checked,
                                         timeout=max(3., classic_end - time.monotonic()) if last else 15)
                except loc.LocalizationError as error:
                    lease.check()
                    if last:
                        classic_error = error
                    else:
                        lease.stage("match_room")
                        lease.progress(checked, total, "reference views checked", "Checking more room views for a reliable camera pose", force=True)
            if last:
                break
        if "aliked_lightglue_pnp" not in methods:
            raise classic_error or loc.LocalizationError("This camera view could not be matched to the room.", "NO_MATCH")
        try:
            return self.learned(cache, frame, size, live_size, manifest, lease, verified, raw, keypoints, counts, ranked)
        except loc.LocalizationError as error:
            # The panel explains a rejection with the best numbers either matcher reached.
            classic = classic_error.diagnostics if classic_error else None
            if not error.diagnostics or classic and (classic.get("inliers") or 0) > (error.diagnostics.get("inliers") or 0):
                error.diagnostics = classic or error.diagnostics
            raise

    def landmarks(self, cache, keypoints, pairs):
        chosen = loc.vote(pairs)
        if not chosen:
            return np.empty((0, 2)), np.empty((0, 3))
        return keypoints[[q for q, _ in chosen]].reshape(-1, 2), cache.points3D(np.asarray([p for _, p in chosen])).reshape(-1, 3)

    def estimate(self, cache, keypoints, verified, raw, size, live_size, manifest, lease, strong, checked, timeout):
        image_points, room_points = self.landmarks(cache, keypoints, verified)
        loc.too_few_landmarks(len(image_points))
        if strong and len(image_points) < 100:
            raise loc.LocalizationError("More room matches are needed before early camera validation.", "NO_MATCH")
        lease.stage("estimate_pose")
        scaling = max(live_size[0] / size[0], live_size[1] / size[1])
        result = self.solve(image_points, room_points, size, cache.focal_prior * max(size), min(4., 5 / scaling), lease, timeout)
        lease.stage("validate_pose")
        accepted = loc.validated_registration(result, image_points, manifest, size, live_size, strong=strong, room_points=room_points, references_checked=checked)
        # Unverified matches that agree with the accepted camera (<= 4 px) join, as COLMAP's guided matching did; the larger set is
        # solved again and must pass the same gates, otherwise the first result stands.
        pixels, points = learned.distinct_union((image_points, room_points), learned.guided_raw(self.landmarks(cache, keypoints, raw), result, size))
        if len(pixels) <= len(image_points):
            return accepted
        try:
            lease.stage("estimate_pose")
            refined = self.solve(pixels, points, size, result["params"][0], min(4., 5 / scaling), lease, min(5., max(1., lease.deadline - time.monotonic())))
            lease.stage("validate_pose")
            better = loc.validated_registration(refined, pixels, manifest, size, live_size, strong=strong, room_points=points, references_checked=checked)
        except loc.LocalizationError as error:
            # Only the refinement's own (<= 5 s) limit ran out: the validated first pose stands. Cancellation or the request's
            # deadline still end the request.
            if error.code == "CANCELLED":
                raise
            lease.check()
            return accepted
        return better if better["diagnostics"]["inliers"] > accepted["diagnostics"]["inliers"] else accepted

    def learned_order(self, cache, counts, ranked):
        """Same evidence order as the subprocess matcher: best verified views, best raw views, a spread of the room, then retrieval."""
        name = lambda image_id: str(cache.names[cache.index[image_id]])
        by_verified = sorted(((c[0], name(i)) for i, c in counts.items() if c[0]), reverse=True)[:4]
        by_raw = sorted(((c[1], name(i)) for i, c in counts.items() if c[1]), reverse=True)[:16]
        # Only finished per-view files ("<image id>.npz"); hidden ".<id>.<pid>.tmp.npz" files are writes in progress or leftovers.
        cached = sorted(path.stem for path in (cache.folder / map_cache.aliked_name()).glob("[0-9]*.npz") if path.stem.isdigit()) \
            if (cache.folder / f"{map_cache.aliked_name()}.json").is_file() else []
        pool = sorted(name(int(i)) for i in cached if int(i) in cache.index) or sorted(str(value) for value in cache.names)
        spread = pool[::max(1, len(pool) // 32)]
        return list(dict.fromkeys([n for _, n in by_verified] + [n for _, n in by_raw] + spread + [name(i) for i in ranked]))[:LEARNED_LIMIT]

    def references(self, cache, scale):
        if getattr(cache, "_references", None) is None or cache._references[0] != scale:
            cameras = {}
            references = {}
            for image_id, value in zip(cache.image_ids, cache.names):
                camera_id = int(cache.camera_ids[cache.index[int(image_id)]])
                camera = cameras.setdefault(camera_id, cache.camera(int(image_id)))
                references[str(value)] = learned.make_reference(str(value), cache.matrix(int(image_id)), camera, scale)
            cache._references = (scale, references)
        return cache._references[1]

    def learned(self, cache, frame, size, live_size, manifest, lease, verified, raw, keypoints, counts, ranked):
        if self.models is None:
            raise loc.LocalizationError("Learned camera matching is unavailable in this localizer.", "WORKER_ERROR")
        lease.stage("match_room")
        if self.inline:
            import gc
            gc.collect()
        query = self.models.query(frame)
        query_pixels = query["keypoints"][0].cpu().numpy()
        scale = float(np.linalg.norm(np.asarray(manifest["worldFromReconstruction"], dtype=float).reshape(4, 4, order="F")[:3, 0]))
        names = self.learned_order(cache, counts, ranked)
        references = self.references(cache, scale)
        scaling = max(live_size[0] / size[0], live_size[1] / size[1])
        current = ["match_room"]

        def progress(stage, completed, total, unit, activity):
            if stage != current[0]:
                lease.stage(stage)
                current[0] = stage
            lease.progress(completed, total, unit, activity)

        def features(name):
            reference_points, reference_descriptors, reference_size, static = cache.aliked(cache.by_name[name], self.models)
            return reference_points, self.models.match(query, reference_points, reference_descriptors, reference_size), static

        def solve(pixels, points):
            if len(pixels) < 12:
                return None
            try:
                return self.solve(pixels, points, size, .9 * max(size), min(4., 5 / scaling), lease, max(1., lease.deadline - time.monotonic()))
            except loc.LocalizationError as error:
                if error.code in ("CANCELLED", "WORKER_TIMEOUT"):
                    raise
                lease.check()
                return None
        result = learned.search(query_pixels, names, references, features, self.landmarks(cache, keypoints, verified),
                                self.landmarks(cache, keypoints, raw), manifest, size, live_size, solve, progress, lease.deadline, scale, check=lease.check)
        if current[0] != "validate_pose":
            lease.stage("validate_pose")
        map_cache.evict(self.root, map_cache.cap_bytes(), keep={cache.attempt.parent.name})
        return loc.validated_registration(result["pose"], np.asarray(result["imagePoints"]), manifest, size, live_size, method="aliked_lightglue_pnp",
                                          room_points=np.asarray(result["roomPoints"]), references_checked=result["referencesChecked"])
