"""AprilTag/ArUco camera localization against physically measured markers (comparison method C, `apriltag_pnp`).

Marker map (JSON, contracts/space/marker-map.schema.json):
  {schema_version: 1, family: "apriltag_36h11" | "aruco_4x4_50", frame: "room_rh_z_up_meters",
   tags: [{id, size_m, corners: [[x,y,z] x4] (TL, TR, BR, BL of the black square as printed, seen from the front), sigma_m}],
   measured_at, notes}
Corners are in the contract room frame (right-handed, Z up, metres, floor Z = 0) and are converted to the internal Y-up frame
with the inverse of T9's M: X = X', Y = Z' + floorY, Z = -Y'. The pose is solved in the internal frame and returned as the
same {geometry, homography, points, fitErrorMeters, diagnostics} object the feature localizer produces.

Refuses rather than guesses: intrinsics are required (self_fitted only with >= 3 tags), >= 2 tags agreeing on one pose or a
single tag / coplanar set whose two IPPE solutions differ >= 3x in reprojection error, at most one tag (a quarter when
more are seen) disagreeing, RMSE <= 2 px, every corner in front of
the camera, every tag seen from its printed side, camera 0.1-6 m above the floor and near the room. When markers are the method
under test, their pose is not ground truth (stated in the diagnostics).
"""
import datetime as dt
import math

import cv2
import numpy as np

from .localizer import LocalizationError, floor_homography

METHOD = "apriltag_pnp"
FRAME = "room_rh_z_up_meters"
FAMILIES = {"apriltag_36h11": cv2.aruco.DICT_APRILTAG_36h11, "aruco_4x4_50": cv2.aruco.DICT_4X4_50}
MAX_TAGS = 200
MAX_RMSE_PX, RANSAC_PX, AMBIGUITY_RATIO, NOISE_FLOOR_PX = 2., 3., 3., .5
M3 = np.array([[1., 0, 0], [0, 0, -1], [0, 1, 0]])
NOT_GROUND_TRUTH = "Marker pose is the method under test (apriltag_pnp), not independent ground truth."


def _map_error(message):
    return LocalizationError(f"The room's marker map is invalid: {message}. Fix the measured tag positions and upload it again.", "MAP_UNAVAILABLE")


def load_marker_map(value):
    """Validate a marker map (dict). Returns {family, dictionary, tags: {id: {size, sigma, corners (4,3) Z-up}}}."""
    if not isinstance(value, dict) or value.get("schema_version") != 1:
        raise _map_error("schema_version must be 1")
    if value.get("family") not in FAMILIES:
        raise _map_error(f"family must be one of {', '.join(FAMILIES)}")
    if value.get("frame") != FRAME:
        raise _map_error(f"frame must be {FRAME}")
    tags = value.get("tags")
    if not isinstance(tags, list) or not 1 <= len(tags) <= MAX_TAGS:
        raise _map_error(f"it needs 1-{MAX_TAGS} tags")
    dictionary = cv2.aruco.getPredefinedDictionary(FAMILIES[value["family"]])
    result = {}
    for tag in tags:
        if not isinstance(tag, dict):
            raise _map_error("every tag must be an object")
        tag_id, size, sigma = tag.get("id"), tag.get("size_m"), tag.get("sigma_m", 0.)
        if not isinstance(tag_id, int) or isinstance(tag_id, bool) or not 0 <= tag_id < dictionary.bytesList.shape[0]:
            raise _map_error(f"tag id {tag_id!r} is not in the {value['family']} family")
        if tag_id in result:
            raise _map_error(f"tag {tag_id} is listed twice")
        if not isinstance(size, (int, float)) or isinstance(size, bool) or not .01 <= size <= 2:
            raise _map_error(f"tag {tag_id} size_m must be 0.01-2 m")
        if not isinstance(sigma, (int, float)) or isinstance(sigma, bool) or not 0 <= sigma <= .1:
            raise _map_error(f"tag {tag_id} sigma_m must be 0-0.1 m")
        try:
            corners = np.asarray(tag.get("corners"), dtype=float)
        except (TypeError, ValueError):
            corners = np.zeros(0)
        if corners.shape != (4, 3) or not np.isfinite(corners).all() or np.abs(corners).max() > 1000:
            raise _map_error(f"tag {tag_id} needs four finite [x, y, z] corners")
        # Measured corners must form the printed square: sides and diagonals within tolerance, flat, not mirrored.
        tolerance = max(3 * sigma, .01 * size, .003)
        sides = np.linalg.norm(corners - np.roll(corners, -1, axis=0), axis=1)
        diagonals = np.linalg.norm(corners[[0, 1]] - corners[[2, 3]], axis=1)
        normal = np.cross(corners[3] - corners[0], corners[1] - corners[0])
        flatness = abs(np.dot(corners[2] - corners[0], normal / max(np.linalg.norm(normal), 1e-12)))
        if np.abs(sides - size).max() > tolerance or np.abs(diagonals - size * math.sqrt(2)).max() > tolerance * math.sqrt(2) or flatness > tolerance:
            raise _map_error(f"tag {tag_id} corners do not form a {size} m square (TL, TR, BR, BL as printed)")
        result[tag_id] = {"size": float(size), "sigma": float(sigma), "corners": corners}
    return {"family": value["family"], "dictionary": dictionary, "tags": result}


def to_internal(points, floor_y):
    """Contract Z-up points (N,3) -> internal Y-up frame (X = X', Y = Z' + floorY, Z = -Y')."""
    return (np.asarray(points, dtype=float) + [0., 0., floor_y]) @ M3


def contract_pose(geometry, floor_y):
    """Internal geometry (worldFromCamera row-major, center) -> contract row-major 4x4 T_world_from_camera (Z-up, floor Z = 0)."""
    transform = np.eye(4)
    transform[:3, :3] = M3 @ np.asarray(geometry["worldFromCamera"], dtype=float).reshape(3, 3)
    transform[:3, 3] = M3 @ np.array([geometry["center"][axis] for axis in "xyz"], dtype=float) - [0., 0., floor_y]
    return transform


def detect(image, dictionary):
    """{id: (4,2) TL, TR, BR, BL pixel corners} with subpixel refinement; ids seen more than once are dropped (ambiguous)."""
    gray = image if image.ndim == 2 else cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    parameters = cv2.aruco.DetectorParameters()
    parameters.cornerRefinementMethod = cv2.aruco.CORNER_REFINE_SUBPIX
    parameters.cornerRefinementWinSize = 3
    parameters.cornerRefinementMinAccuracy = .01
    corners, ids, _ = cv2.aruco.ArucoDetector(dictionary, parameters).detectMarkers(gray)
    found, duplicates = {}, set()
    for tag_id, points in zip(([] if ids is None else ids.flatten().tolist()), corners):
        if tag_id in found:
            duplicates.add(tag_id)
        found[tag_id] = np.asarray(points, dtype=float).reshape(4, 2)
    return {key: value for key, value in found.items() if key not in duplicates}, sorted(duplicates)


def camera_intrinsics(intrinsics, size):
    """K, distortion (k1,k2,p1,p2,k3) at the image size. Contract form (model, width, height, distortion list) or k1/k2 keys; width and
    height are required (K means nothing without the image size it was measured at). Same aspect within 0.5 %: fx,cx scale by
    sx and fy,cy by sy; another aspect is another crop (INVALID_FRAME)."""
    if not isinstance(intrinsics, dict):
        raise LocalizationError("Marker localization needs this camera's calibrated lens (intrinsics). Calibrate it first.", "INTRINSICS_MISSING")
    if intrinsics.get("model", "opencv_pinhole") != "opencv_pinhole":
        raise LocalizationError("Only the opencv_pinhole lens model is supported for marker localization.", "INTRINSICS_MISSING")
    try:
        fx, fy, cx, cy = (float(intrinsics[key]) for key in ("fx", "fy", "cx", "cy"))
        distortion = intrinsics.get("distortion")
        distortion = [float(intrinsics.get(key, 0.)) for key in ("k1", "k2", "p1", "p2", "k3")] if distortion is None else [float(x) for x in distortion]
    except (KeyError, TypeError, ValueError):
        raise LocalizationError("This camera's lens calibration is incomplete. Calibrate it again.", "INTRINSICS_MISSING") from None
    distortion = (distortion + [0.] * 5)[:5] if len(distortion) in (4, 5) or not distortion else None
    if distortion is None or not all(math.isfinite(x) for x in (fx, fy, cx, cy, *distortion)) or fx <= 0 or fy <= 0:
        raise LocalizationError("This camera's lens calibration is invalid. Calibrate it again.", "INTRINSICS_MISSING")
    try:
        width, height = float(intrinsics["width"]), float(intrinsics["height"])
    except (KeyError, TypeError, ValueError):
        raise LocalizationError("This camera's lens calibration has no image size. Calibrate it again.", "INTRINSICS_MISSING") from None
    if not (math.isfinite(width) and math.isfinite(height) and width > 0 and height > 0):
        raise LocalizationError("This camera's lens calibration has no image size. Calibrate it again.", "INTRINSICS_MISSING")
    if (width, height) != tuple(size):
        sx, sy = size[0] / width, size[1] / height
        if abs(sx - sy) > .005 * sx:
            raise LocalizationError("The camera intrinsics are for another crop of this camera. Calibrate this video mode.", "INVALID_FRAME")
        fx, cx, fy, cy = fx * sx, (cx + .5) * sx - .5, fy * sy, (cy + .5) * sy - .5
    if not .1 * size[0] <= fx <= 20 * size[0] or not .1 * size[1] <= fy <= 20 * size[1] or not -.1 * size[0] <= cx <= 1.1 * size[0] or not -.1 * size[1] <= cy <= 1.1 * size[1]:
        raise LocalizationError("This camera's lens calibration does not match its image. Calibrate it again.", "INTRINSICS_MISSING")
    return np.array([[fx, 0, cx], [0, fy, cy], [0, 0, 1]]), np.array(distortion)


def _errors(world, pixels, rvec, tvec, K, dist):
    projected = cv2.projectPoints(world, rvec, tvec, K, dist)[0].reshape(-1, 2)
    return np.linalg.norm(projected - pixels, axis=1), projected


def _ippe(world, pixels, K, dist):
    """Both IPPE solutions for coplanar points, solved in the points' own plane frame (OpenCV's IPPE is only reliable for z = 0)."""
    middle = world.mean(axis=0)
    basis = np.linalg.svd(world - middle)[2].T
    if np.linalg.det(basis) < 0:
        basis[:, 2] *= -1
    local = (world - middle) @ basis
    local[:, 2] = 0.
    count, rvecs, tvecs, _ = cv2.solvePnPGeneric(local, pixels, K, dist, flags=cv2.SOLVEPNP_IPPE)
    poses = []
    for rvec, tvec in zip(rvecs[:count], tvecs[:count]):
        rotation = cv2.Rodrigues(rvec)[0] @ basis.T
        poses.append((cv2.Rodrigues(rotation)[0], np.asarray(tvec, float).reshape(3, 1) - rotation @ middle.reshape(3, 1)))
    return poses


def _sqpnp(world, pixels, K, dist):
    ok, rvec, tvec = cv2.solvePnP(world, pixels, K, dist, flags=cv2.SOLVEPNP_SQPNP)
    return [(rvec, tvec)] if ok else []


def _planar_ambiguity(world, pixels, K, dist):
    """Second / best reprojection RMSE of the two LM-refined IPPE poses (best floored at the corner noise); inf when IPPE finds
    only one. A frontal view, where both refine into one poorly constrained pose, has ratio ~1 and is refused."""
    refined = []
    for rvec, tvec in _ippe(world, pixels, K, dist):
        rvec, tvec = cv2.solvePnPRefineLM(world, pixels, K, dist, rvec.copy(), tvec.copy())
        refined.append(math.sqrt(float(np.mean(_errors(world, pixels, rvec, tvec, K, dist)[0] ** 2))))
    if len(refined) < 2:
        return float("inf")
    best, second = sorted(refined)
    return second / max(best, NOISE_FLOOR_PX)


def localize(image, marker_map, intrinsics, manifest, intrinsics_source="supplied"):
    """Camera pose from the marker map; returns the localizer's result shape or raises a coded LocalizationError."""
    if image is None or image.ndim not in (2, 3) or min(image.shape[:2]) < 16:
        raise LocalizationError("The camera frame could not be read.", "INVALID_FRAME")
    size = (image.shape[1], image.shape[0])
    if intrinsics is None:
        raise LocalizationError("Marker localization needs this camera's calibrated lens (intrinsics). Calibrate it first.", "INTRINSICS_MISSING")
    K, dist = camera_intrinsics(intrinsics, size)
    markers = marker_map if isinstance(marker_map, dict) and "dictionary" in marker_map else load_marker_map(marker_map)
    navigation = manifest.get("navigation", {})
    floor_y = float(navigation.get("floorY", 0))
    detected, duplicates = detect(image, markers["dictionary"])
    known = sorted(tag for tag in detected if tag in markers["tags"])
    diagnostics = {"method": METHOD, "intrinsicsSource": intrinsics_source, "family": markers["family"], "markersDetected": sorted(detected),
                   "markersUnknown": sorted(tag for tag in detected if tag not in markers["tags"]), "markersDuplicated": duplicates,
                   "markersUsed": [], "markersRejected": [], "inliers": 0, "matches": 4 * len(known), "inlierRatio": 0.,
                   "reprojectionRmsePx": None, "groundTruth": False, "note": NOT_GROUND_TRUTH}
    if not known:
        raise LocalizationError("No tag from this room's marker map is visible. Point the camera at the measured tags and retry.", "NO_MATCH", diagnostics)
    world = np.concatenate([to_internal(markers["tags"][tag]["corners"], floor_y) for tag in known])
    pixels = np.concatenate([detected[tag] for tag in known])
    tag_of = np.repeat(known, 4)
    # Tag-level RANSAC: every IPPE solution of every single tag, plus SQPnP on all corners, is a hypothesis; a tag agrees only
    # when all four corners reproject within RANSAC_PX, so a moved or misprinted tag is dropped as a whole. (cv2.solvePnPRansac
    # samples 5 corners and fails on small coplanar sets such as two tags on one wall.)
    hypotheses = [pose for tag in known for pose in _ippe(world[tag_of == tag], pixels[tag_of == tag], K, dist)] + _sqpnp(world, pixels, K, dist)
    best = None
    for rvec, tvec in hypotheses:
        errors = _errors(world, pixels, rvec, tvec, K, dist)[0]
        agree = [tag for tag in known if (errors[tag_of == tag] <= RANSAC_PX).all()]
        if agree:
            score = (len(agree), -float(np.mean(errors[np.isin(tag_of, agree)] ** 2)))
            best = max(best, (score, agree, rvec, tvec), key=lambda item: item[0]) if best else (score, agree, rvec, tvec)
    for _ in range(5 if best else 0):  # local optimisation: refit on the agreeing tags, recount, until stable
        rvec, tvec = cv2.solvePnPRefineLM(world[np.isin(tag_of, best[1])], pixels[np.isin(tag_of, best[1])], K, dist, best[2].copy(), best[3].copy())
        errors = _errors(world, pixels, rvec, tvec, K, dist)[0]
        agree = [tag for tag in known if (errors[tag_of == tag] <= RANSAC_PX).all()]
        if len(agree) <= len(best[1]):
            break
        best = ((len(agree), 0.), agree, rvec, tvec)
    kept = best[1] if best else []
    diagnostics["markersRejected"] = [tag for tag in known if tag not in kept]
    if not kept:
        raise LocalizationError("The visible tags disagree with their measured positions. Check the marker map and retry.", "INSUFFICIENT_INLIERS", diagnostics)
    use = np.isin(tag_of, kept)
    world_used, pixels_used = world[use], pixels[use]
    refined = []
    for rvec, tvec in [best[2:]] + (_sqpnp(world_used, pixels_used, K, dist) if len(kept) > 1 else []):
        rvec, tvec = cv2.solvePnPRefineLM(world_used, pixels_used, K, dist, rvec.copy(), tvec.copy())
        refined.append((float(np.mean(_errors(world_used, pixels_used, rvec, tvec, K, dist)[0] ** 2)), rvec, tvec))
    _, rvec, tvec = min(refined, key=lambda item: item[0])
    errors, projected = _errors(world_used, pixels_used, rvec, tvec, K, dist)
    rms = float(np.sqrt(np.mean(errors ** 2)))
    diagnostics.update(markersUsed=kept, inliers=int(use.sum()), inlierRatio=round(float(use.sum()) / len(world), 4),
                       reprojectionRmsePx=round(rms, 3) if math.isfinite(rms) else None, cornerErrorMaxPx=round(float(errors.max()), 3))
    normalized = pixels_used / size
    diagnostics["coverage"] = {"spanX": round(float(np.ptp(normalized[:, 0])), 4), "spanY": round(float(np.ptp(normalized[:, 1])), 4),
                               "cells": len({tuple(np.minimum(3, np.floor(p * 4)).astype(int)) for p in normalized})}
    rows = np.column_stack((pixels_used, projected)) / [size[0], size[1], size[0], size[1]]
    diagnostics["overlay"] = [[round(float(v), 4) for v in row] for row in rows]
    if len(known) - len(kept) > max(1, len(known) // 4):
        raise LocalizationError("Several visible tags disagree with one camera pose. Check the marker map and the lens calibration.", "INSUFFICIENT_INLIERS", diagnostics)
    if len(kept) == 1 and len(known) > 1:
        raise LocalizationError("Only one visible tag agrees with the marker map. Show at least two measured tags and retry.", "INSUFFICIENT_INLIERS", diagnostics)
    if intrinsics_source == "self_fitted" and len(kept) < 3:
        raise LocalizationError("This camera's lens is only estimated; marker localization then needs at least three agreeing tags. Calibrate the lens or show more tags.",
                                "INTRINSICS_MISSING", diagnostics)
    if not math.isfinite(rms) or rms > MAX_RMSE_PX:
        raise LocalizationError("The tags do not fit one camera pose closely enough. Check the marker map and lens calibration.", "INSUFFICIENT_INLIERS", diagnostics)
    # Coplanar corners (one tag, or tags on one wall) admit a mirrored second pose; accept only when the data clearly rule it out.
    centred = world_used - world_used.mean(axis=0)
    if np.linalg.svd(centred, compute_uv=False)[-1] / math.sqrt(len(world_used)) < .005:
        ratio = _planar_ambiguity(world_used, pixels_used, K, dist)
        diagnostics["ippeErrorRatio"] = round(ratio, 2) if math.isfinite(ratio) else None
        if ratio < AMBIGUITY_RATIO:
            raise LocalizationError("The visible tags lie in one plane and two camera poses fit them equally well. Show more tags, in different places, or view them more obliquely.",
                                    "AMBIGUOUS_POSE", diagnostics)
    rotation = cv2.Rodrigues(rvec)[0]
    center = (-rotation.T @ tvec).flatten()
    depth = world_used @ rotation.T + tvec.flatten()
    if (depth[:, 2] <= .05).any():
        raise LocalizationError("The tag pose puts tags behind the camera. Check the marker map.", "AMBIGUOUS_POSE", diagnostics)
    for tag in kept:
        corners = to_internal(markers["tags"][tag]["corners"], floor_y)
        facing = np.cross(corners[3] - corners[0], corners[1] - corners[0])
        if np.dot(facing, center - corners.mean(axis=0)) <= 0:
            raise LocalizationError(f"Tag {tag} would be seen from behind. Check its corner order (TL, TR, BR, BL as printed) in the marker map.", "AMBIGUOUS_POSE", diagnostics)
    boundary = np.asarray(navigation.get("boundary", []), dtype=float)
    if not np.isfinite(center).all() or not .1 <= center[1] - floor_y <= 6 or boundary.ndim != 2 or boundary.shape[1:] != (2,) or len(boundary) < 3 \
            or np.any(center[[0, 2]] < boundary.min(axis=0) - 3) or np.any(center[[0, 2]] > boundary.max(axis=0) + 3):
        raise LocalizationError("The tag pose puts the camera outside this room or at an implausible height. Check the marker map and its floor/frame.", "AMBIGUOUS_POSE", diagnostics)
    k1, k2, p1, p2, k3 = map(float, dist)
    geometry = {"center": dict(zip("xyz", map(float, center))), "worldFromCamera": rotation.T.flatten().tolist(),
                "intrinsics": {"fx": float(K[0, 0]), "fy": float(K[1, 1]), "cx": float(K[0, 2]), "cy": float(K[1, 2]), "k1": k1, "k2": k2, "p1": p1, "p2": p2, "k3": k3},
                # The API accepts only "sfm" or "floor-points" here (AlignmentGeometry, tracking/types.ts); T11b adds "markers".
                "source": "sfm", "inliers": int(use.sum()), "reprojectionErrorPx": rms, "method": METHOD, "inlierRatio": diagnostics["inlierRatio"],
                "intrinsicsSource": intrinsics_source,
                "localizedAt": dt.datetime.now(dt.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")}
    homography = floor_homography(geometry, floor_y, *size)
    return {"geometry": geometry, "homography": homography, "points": [], "fitErrorMeters": 0., "diagnostics": diagnostics}
