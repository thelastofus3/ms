import copy
import json
import math
import unittest
from pathlib import Path

import cv2
import numpy as np

from room_worker.evaluation import position_error, rotation_error_deg
from room_worker.localizer import LocalizationError
from room_worker.markers import camera_intrinsics, contract_pose, detect, load_marker_map, localize, to_internal

SIZE = (1280, 720)
K = np.array([[900., 0, 639.5], [0, 900., 359.5], [0, 0, 1]])
FLOOR_Y = .2
MANIFEST = {"worldFromReconstruction": np.eye(4).flatten(order="F").tolist(),
            "navigation": {"floorY": FLOOR_Y, "boundary": [[0, 0], [4, 0], [4, -4], [0, -4]]}}
FIXTURES = next((path for path in (folder / "contracts" / "space" / "fixtures" / "localization-frames.json" for folder in Path(__file__).resolve().parents) if path.exists()), Path("missing"))


def wall_tag(tag_id, x, z, size):
    """Upright tag on the far wall Y' = 4 (Z-up contract frame), printed side facing -Y' (into the room)."""
    return {"id": tag_id, "size_m": size, "sigma_m": .002,
            "corners": [[x, 4, z + size], [x + size, 4, z + size], [x + size, 4, z], [x, 4, z]]}


def floor_tag(tag_id, x, y, size):
    return {"id": tag_id, "size_m": size, "sigma_m": .002,
            "corners": [[x, y + size, 0], [x + size, y + size, 0], [x + size, y, 0], [x, y, 0]]}


def side_tag(tag_id, y, z, size):
    """Upright tag on the left wall X' = 0 facing +X'."""
    return {"id": tag_id, "size_m": size, "sigma_m": .002,
            "corners": [[0, y, z + size], [0, y + size, z + size], [0, y + size, z], [0, y, z]]}


def marker_map(tags, family="apriltag_36h11"):
    return {"schema_version": 1, "family": family, "frame": "room_rh_z_up_meters", "tags": tags, "measured_at": "2026-12-06", "notes": "synthetic"}


def look_at(center, target):
    """Contract-frame camera->world rotation (OpenCV axes) of a level camera at `center` looking at `target`."""
    forward = np.subtract(target, center, dtype=float)
    forward /= np.linalg.norm(forward)
    right = np.cross(forward, [0, 0, 1.])
    right /= np.linalg.norm(right)
    return np.column_stack((right, np.cross(forward, right), forward))


def render(tags, center, rotation, family="apriltag_36h11", dist=None, size=SIZE, supersample=4):
    """Projects each printed tag (black square + white quiet zone) through the known pose at 4x resolution, area-downsampled
    (anti-aliased edges); optional lens distortion by remapping the ideal image."""
    dictionary = cv2.aruco.getPredefinedDictionary({"apriltag_36h11": cv2.aruco.DICT_APRILTAG_36h11, "aruco_4x4_50": cv2.aruco.DICT_4X4_50}[family])
    big = (size[0] * supersample, size[1] * supersample)
    lens = np.array([[K[0, 0] * supersample, 0, (K[0, 2] + .5) * supersample - .5], [0, K[1, 1] * supersample, (K[1, 2] + .5) * supersample - .5], [0, 0, 1]])
    yy, xx = np.mgrid[0:big[1], 0:big[0]] / supersample
    image = (110 + 40 * np.sin(xx / 97.) * np.cos(yy / 61.) + 25 * (xx / size[0])).astype(np.float32)
    rvec = cv2.Rodrigues(rotation.T)[0]
    tvec = -rotation.T @ np.asarray(center, float)
    for tag in tags:
        side, pad = 400, 100
        sheet = np.full((side + 2 * pad, side + 2 * pad), 255, np.float32)
        sheet[pad:pad + side, pad:pad + side] = cv2.aruco.generateImageMarker(dictionary, tag["id"], side, borderBits=1)
        corners = np.asarray(tag["corners"], float)
        middle = corners.mean(axis=0)
        outer = middle + (corners - middle) * (side + 2 * pad) / side
        projected = cv2.projectPoints(outer, rvec, tvec, lens, None)[0].reshape(4, 2).astype(np.float32)
        warp = cv2.getPerspectiveTransform(np.float32([[0, 0], [1, 0], [1, 1], [0, 1]]) * (side + 2 * pad) - .5, projected)
        warped = cv2.warpPerspective(sheet, warp, big, flags=cv2.INTER_LINEAR)
        coverage = cv2.warpPerspective(np.ones_like(sheet), warp, big, flags=cv2.INTER_LINEAR)
        image = image * (1 - coverage) + warped
    image = cv2.resize(image, size, interpolation=cv2.INTER_AREA)
    if dist is not None:
        # Each distorted pixel samples the ideal image where its undistorted ray lands.
        grid = np.stack(np.meshgrid(np.arange(size[0]), np.arange(size[1])), axis=-1).reshape(-1, 1, 2).astype(np.float64)
        ideal = cv2.undistortPoints(grid, K, dist, P=K).reshape(size[1], size[0], 2).astype(np.float32)
        image = cv2.remap(image, ideal[..., 0], ideal[..., 1], cv2.INTER_LINEAR)
    return np.clip(image, 0, 255).astype(np.uint8)


def intrinsics(dist=(0, 0, 0, 0, 0), **extra):
    return {"model": "opencv_pinhole", "width": SIZE[0], "height": SIZE[1], "fx": 900., "fy": 900., "cx": 639.5, "cy": 359.5,
            "distortion": list(dist), "distortion_order": "k1,k2,p1,p2,k3", **extra}


TAGS = [wall_tag(0, 1.0, 1.1, .2), wall_tag(1, 2.6, 1.4, .2), wall_tag(2, 1.8, .4, .2), floor_tag(3, 1.5, 3.0, .25), side_tag(4, 2.8, .9, .2)]
CENTER = np.array([2.4, .6, 1.9])
ROTATION = look_at(CENTER, (1.6, 3.6, .8))


class MarkerLocalizationTest(unittest.TestCase):
    def code(self, call):
        with self.assertRaises(LocalizationError) as caught:
            call()
        return caught.exception

    def assertPose(self, result, center=CENTER, rotation=ROTATION, position_m=.01, rotation_deg=.2):
        pose = contract_pose(result["geometry"], FLOOR_Y)
        e_pos, e_rot = position_error(pose[:3, 3], center), rotation_error_deg(rotation, pose[:3, :3])
        self.assertLess(e_pos, position_m)
        self.assertLess(e_rot, rotation_deg)
        return e_pos, e_rot

    def test_recovers_known_pose_from_several_tags(self):
        image = render(TAGS, CENTER, ROTATION)
        result = localize(image, marker_map(TAGS), intrinsics(), MANIFEST)
        e_pos, e_rot = self.assertPose(result)
        geometry, diagnostics = result["geometry"], result["diagnostics"]
        print(f"\nmulti-tag: {len(diagnostics['markersUsed'])} tags, e_pos {e_pos * 1000:.2f} mm, e_rot {e_rot:.3f} deg, rmse {diagnostics['reprojectionRmsePx']} px")
        self.assertEqual((geometry["method"], geometry["source"], geometry["intrinsicsSource"]), ("apriltag_pnp", "sfm", "supplied"))
        self.assertEqual(diagnostics["markersUsed"], [0, 1, 2, 3, 4])
        self.assertEqual((diagnostics["inliers"], diagnostics["matches"], diagnostics["inlierRatio"]), (20, 20, 1.))
        self.assertLess(diagnostics["reprojectionRmsePx"], .5)
        self.assertFalse(diagnostics["groundTruth"])
        self.assertIn("not independent ground truth", diagnostics["note"])
        self.assertEqual(len(diagnostics["overlay"]), 20)
        self.assertTrue(all(0 <= value <= 1 for row in diagnostics["overlay"] for value in row))
        self.assertEqual(set(diagnostics["coverage"]), {"spanX", "spanY", "cells"})
        self.assertEqual(len(result["homography"]), 9)
        self.assertAlmostEqual(geometry["center"]["y"] - FLOOR_Y, CENTER[2], delta=.01)
        rotation = np.asarray(geometry["worldFromCamera"]).reshape(3, 3)
        self.assertTrue(np.allclose(rotation.T @ rotation, np.eye(3), atol=1e-9))
        self.assertAlmostEqual(np.linalg.det(rotation), 1, places=9)
        self.assertEqual(set(geometry["intrinsics"]), {"fx", "fy", "cx", "cy", "k1", "k2", "p1", "p2", "k3"})
        self.assertTrue(geometry["localizedAt"].endswith("Z"))
        json.dumps(result)

    def test_aruco_family_and_lens_distortion(self):
        dist = np.array([-.28, .09, .0005, -.0003, 0.])
        image = render(TAGS, CENTER, ROTATION, family="aruco_4x4_50", dist=dist)
        result = localize(image, marker_map(TAGS, "aruco_4x4_50"), intrinsics(dist), MANIFEST)
        e_pos, e_rot = self.assertPose(result)
        print(f"\naruco + distortion: e_pos {e_pos * 1000:.2f} mm, e_rot {e_rot:.3f} deg, rmse {result['diagnostics']['reprojectionRmsePx']} px")
        self.assertAlmostEqual(result["geometry"]["intrinsics"]["k1"], -.28)
        try:  # the same image with the distortion ignored fits clearly worse, or is refused
            ignored = localize(image, marker_map(TAGS, "aruco_4x4_50"), intrinsics(), MANIFEST)["diagnostics"]["reprojectionRmsePx"]
        except LocalizationError:
            ignored = math.inf
        self.assertGreater(ignored, 2 * result["diagnostics"]["reprojectionRmsePx"])

    def test_rescaled_intrinsics_and_changed_crop(self):
        image = render(TAGS, CENTER, ROTATION)
        half = {**intrinsics(), "width": 640, "height": 360, "fx": 450., "fy": 450., "cx": 319.25, "cy": 179.25}
        self.assertPose(localize(image, marker_map(TAGS), half, MANIFEST))
        cropped = {**intrinsics(), "width": 1280, "height": 960}
        self.assertEqual(self.code(lambda: localize(image, marker_map(TAGS), cropped, MANIFEST)).code, "INVALID_FRAME")
        self.assertEqual(self.code(lambda: localize(image, marker_map(TAGS), {**intrinsics(), "model": "fisheye"}, MANIFEST)).code, "INTRINSICS_MISSING")

    def test_two_coplanar_tags_seen_obliquely(self):
        tags = TAGS[:2]
        result = localize(render(tags, CENTER, ROTATION), marker_map(tags), intrinsics(), MANIFEST)
        e_pos, e_rot = self.assertPose(result, position_m=.05, rotation_deg=1.)  # one plane 3.4 m away: its tilt and the depth are weak
        print(f"\ntwo wall tags: e_pos {e_pos * 1000:.2f} mm, e_rot {e_rot:.3f} deg, ippe ratio {result['diagnostics'].get('ippeErrorRatio')}")
        self.assertGreaterEqual(result["diagnostics"]["ippeErrorRatio"], 3)

    def test_single_distant_tag_is_ambiguous(self):
        center = np.array([1.1, 1.2, 1.2])
        rotation = look_at(center, (1.1, 4, 1.2))
        tags = [wall_tag(0, 1.0, 1.1, .2)]
        error = self.code(lambda: localize(render(tags, center, rotation), marker_map(tags), intrinsics(), MANIFEST))
        self.assertEqual(error.code, "AMBIGUOUS_POSE")
        self.assertLess(error.diagnostics["ippeErrorRatio"], 3)
        self.assertEqual(error.diagnostics["markersUsed"], [0])
        side = self.code(lambda: localize(render([TAGS[4]], CENTER, ROTATION), marker_map([TAGS[4]]), intrinsics(), MANIFEST))
        self.assertEqual(side.code, "AMBIGUOUS_POSE")

    def test_single_oblique_tag_is_accepted_when_unambiguous(self):
        result = localize(render([TAGS[3]], CENTER, ROTATION), marker_map([TAGS[3]]), intrinsics(), MANIFEST)
        e_pos, e_rot = self.assertPose(result, position_m=.03, rotation_deg=.5)
        print(f"\none oblique floor tag: e_pos {e_pos * 1000:.2f} mm, e_rot {e_rot:.3f} deg, ippe ratio {result['diagnostics']['ippeErrorRatio']}")
        self.assertGreaterEqual(result["diagnostics"]["ippeErrorRatio"], 3)

    def test_missing_or_estimated_intrinsics(self):
        image = render(TAGS, CENTER, ROTATION)
        self.assertEqual(self.code(lambda: localize(image, marker_map(TAGS), None, MANIFEST)).code, "INTRINSICS_MISSING")
        self.assertEqual(self.code(lambda: localize(image, marker_map(TAGS), {"fx": 900}, MANIFEST)).code, "INTRINSICS_MISSING")
        tags = TAGS[:2]
        two = render(tags, CENTER, ROTATION)
        error = self.code(lambda: localize(two, marker_map(tags), intrinsics(), MANIFEST, intrinsics_source="self_fitted"))
        self.assertEqual(error.code, "INTRINSICS_MISSING")
        result = localize(image, marker_map(TAGS), intrinsics(), MANIFEST, intrinsics_source="self_fitted")
        self.assertEqual(result["geometry"]["intrinsicsSource"], "self_fitted")

    def test_no_known_tags(self):
        blank = render([], CENTER, ROTATION)
        self.assertEqual(self.code(lambda: localize(blank, marker_map(TAGS), intrinsics(), MANIFEST)).code, "NO_MATCH")
        other = [dict(tag, id=tag["id"] + 20) for tag in TAGS]
        error = self.code(lambda: localize(render(other, CENTER, ROTATION), marker_map(TAGS), intrinsics(), MANIFEST))
        self.assertEqual(error.code, "NO_MATCH")
        self.assertEqual(error.diagnostics["markersUnknown"], [20, 21, 22, 23, 24])

    def test_moved_tag_is_dropped_or_refused(self):
        image = render(TAGS, CENTER, ROTATION)
        moved = copy.deepcopy(TAGS)
        for corner in moved[1]["corners"]:
            corner[0] += .3
        result = localize(image, marker_map(moved), intrinsics(), MANIFEST)
        self.assertEqual(result["diagnostics"]["markersRejected"], [1])
        self.assertPose(result)
        two = render(TAGS[:2], CENTER, ROTATION)
        error = self.code(lambda: localize(two, marker_map(moved[:2]), intrinsics(), MANIFEST))
        self.assertEqual(error.code, "INSUFFICIENT_INLIERS")

    def test_wrong_lens_is_refused(self):
        image = render(TAGS, CENTER, ROTATION)
        for focal in (800., 1000., 1150.):
            error = self.code(lambda: localize(image, marker_map(TAGS), {**intrinsics(), "fx": focal, "fy": focal}, MANIFEST))
            self.assertEqual(error.code, "INSUFFICIENT_INLIERS")
            self.assertGreaterEqual(len(error.diagnostics["markersRejected"]), 2)

    def test_room_plausibility(self):
        image = render(TAGS, CENTER, ROTATION)
        flooded = copy.deepcopy(MANIFEST)
        flooded["navigation"]["boundary"] = [[20, 20], [24, 20], [24, 24]]
        self.assertEqual(self.code(lambda: localize(image, marker_map(TAGS), intrinsics(), flooded)).code, "AMBIGUOUS_POSE")
        # A map whose tags were entered back to front (mirrored corner order) would be seen from behind.
        mirrored = copy.deepcopy(TAGS)
        for tag in mirrored:
            tag["corners"] = [tag["corners"][i] for i in (1, 0, 3, 2)]
        error = self.code(lambda: localize(image, marker_map(mirrored), intrinsics(), MANIFEST))
        self.assertIn(error.code, ("AMBIGUOUS_POSE", "INSUFFICIENT_INLIERS"))

    def test_duplicate_ids_in_image_are_ignored(self):
        tags = TAGS[:3] + [dict(wall_tag(0, 3.2, .5, .2))]
        detected, duplicates = detect(render(tags, CENTER, ROTATION), cv2.aruco.getPredefinedDictionary(cv2.aruco.DICT_APRILTAG_36h11))
        self.assertEqual(duplicates, [0])
        self.assertEqual(sorted(detected), [1, 2])

    def test_map_validation(self):
        good = marker_map(TAGS)
        load_marker_map(good)
        bad = [{**good, "schema_version": 2}, {**good, "family": "apriltag_16h5"}, {**good, "frame": "room_y_up"}, {**good, "tags": []},
               {**good, "tags": TAGS + [TAGS[0]]}, {**good, "tags": [dict(TAGS[0], size_m=.25)]}, {**good, "tags": [dict(TAGS[0], id=999)]},
               {**good, "tags": [dict(TAGS[0], corners=TAGS[0]["corners"][:3])]}, {**good, "tags": [dict(TAGS[0], corners=[[0, 0, 0]] * 4)]},
               {**good, "tags": [dict(TAGS[0], id=True)]}, {**good, "tags": [dict(TAGS[0], corners=[TAGS[0]["corners"][i] for i in (0, 2, 1, 3)])]}]
        for value in bad:
            with self.subTest(value=value):
                self.assertEqual(self.code(lambda: load_marker_map(value)).code, "MAP_UNAVAILABLE")

    def test_frame_conversion_round_trip(self):
        points = np.array([[1., 2., 3.], [0, 0, 0]])
        internal = to_internal(points, FLOOR_Y)
        self.assertTrue(np.allclose(internal, [[1, 3.2, -2], [0, .2, 0]]))
        rotation = look_at(CENTER, (1, 3, 1))
        internal_rotation = np.array([[1., 0, 0], [0, 0, 1], [0, -1, 0]]) @ rotation
        geometry = {"worldFromCamera": internal_rotation.flatten().tolist(), "center": dict(zip("xyz", to_internal([CENTER], FLOOR_Y)[0]))}
        pose = contract_pose(geometry, FLOOR_Y)
        self.assertTrue(np.allclose(pose[:3, :3], rotation) and np.allclose(pose[:3, 3], CENTER))

    @unittest.skipUnless(FIXTURES.exists(), "contracts/space fixtures not mounted")
    def test_contract_pose_matches_shared_fixtures(self):
        for case in json.loads(FIXTURES.read_text())["cases"]:
            with self.subTest(case=case["name"]):
                self.assertTrue(np.allclose(contract_pose(case, case["floorY"]), case["T_world_from_camera"], atol=1e-9))

    def test_intrinsics_forms(self):
        K, dist = camera_intrinsics({"width": SIZE[0], "height": SIZE[1], "fx": 900, "fy": 900, "cx": 640, "cy": 360, "k1": -.1, "k2": .01}, SIZE)
        self.assertTrue(np.allclose(dist, [-.1, .01, 0, 0, 0]))
        for missing in ("width", "height"):
            sized = {key: value for key, value in intrinsics().items() if key != missing}
            self.assertEqual(self.code(lambda: camera_intrinsics(sized, SIZE)).code, "INTRINSICS_MISSING")
        # x and y scale separately within the 0.5 % aspect tolerance: 1282x721 -> 1280x720.
        K, _ = camera_intrinsics({**intrinsics(), "width": 1282, "height": 721, "fx": 900., "fy": 901., "cx": 640.5, "cy": 360.}, SIZE)
        sx, sy = 1280 / 1282, 720 / 721
        self.assertTrue(np.allclose([K[0, 0], K[0, 2], K[1, 1], K[1, 2]], [900 * sx, 641 * sx - .5, 901 * sy, 360.5 * sy - .5]))
        self.assertEqual(self.code(lambda: camera_intrinsics({**intrinsics(), "distortion": [0, 0, 0]}, SIZE)).code, "INTRINSICS_MISSING")
        self.assertEqual(self.code(lambda: camera_intrinsics({**intrinsics(), "fx": math.nan}, SIZE)).code, "INTRINSICS_MISSING")


if __name__ == "__main__":
    unittest.main()
