import csv
import json
import math
import tempfile
import unittest
from pathlib import Path

import numpy as np

from room_worker.evaluation import BY_GROUP_COLUMNS, PER_ATTEMPT_COLUMNS, position_error, read_ground_truth, reprojection_rmse, rotation_error_deg, stats, summarize

FIXTURES = Path(__file__).parent / "fixtures" / "eval"


def rz(deg):
    c, s = math.cos(math.radians(deg)), math.sin(math.radians(deg))
    return np.array([[c, -s, 0], [s, c, 0], [0, 0, 1]])


def rx(deg):
    c, s = math.cos(math.radians(deg)), math.sin(math.radians(deg))
    return np.array([[1, 0, 0], [0, c, -s], [0, s, c]])


class MetricTests(unittest.TestCase):
    def test_rotation_error_hand_values(self):
        self.assertEqual(rotation_error_deg(np.eye(3), np.eye(3)), 0.0)
        self.assertAlmostEqual(rotation_error_deg(np.eye(3), [[0, -1, 0], [1, 0, 0], [0, 0, 1]]), 90.0, places=9)
        self.assertAlmostEqual(rotation_error_deg(np.eye(3), rx(1)), 1.0, places=6)
        self.assertAlmostEqual(rotation_error_deg(rz(30), rz(30) @ rx(1)), 1.0, places=6)
        self.assertAlmostEqual(rotation_error_deg(rz(10), rz(-10)), 20.0, places=6)

    def test_rotation_error_clamps_numerical_edges(self):
        self.assertEqual(rotation_error_deg(np.eye(3), np.eye(3) * (1 + 1e-12)), 0.0)  # cos slightly above 1 -> not NaN
        flip = np.diag([1.0, -1.0, -1.0]) * (1 + 1e-12)  # 180 degrees, cos slightly below -1
        self.assertEqual(rotation_error_deg(np.eye(3), flip), 180.0)

    def test_position_and_reprojection(self):
        self.assertAlmostEqual(position_error([1.03, 2.04, 1.5], [1, 2, 1.5]), 0.05, places=12)
        self.assertAlmostEqual(reprojection_rmse([[0, 0], [10, 10]], [[3, 4], [10, 10]]), math.sqrt(25 / 2), places=12)
        self.assertIsNone(reprojection_rmse([], []))

    def test_median_and_p95_on_known_list(self):
        s = stats(range(1, 21))  # rank 0.95 * 19 = 18.05 -> 19 + 0.05 * (20 - 19)
        self.assertEqual((s["n"], s["median"]), (20, 10.5)); self.assertAlmostEqual(s["p95"], 19.05, places=9)
        self.assertEqual(stats([None, 4.0]), {"n": 1, "median": 4.0, "p95": 4.0})
        self.assertEqual(stats([]), {"n": 0, "median": None, "p95": None})


class GroundTruthTests(unittest.TestCase):
    def write(self, folder, text):
        path = Path(folder) / "gt.csv"
        path.write_text(text, encoding="utf-8")
        return path

    def test_example_parses_with_negatives_and_comments(self):
        truth = read_ground_truth(FIXTURES / "ground_truth.example.csv")
        self.assertEqual(sorted(truth), ["n1", "n2", "q1", "q2", "q3", "r1"])
        self.assertIsNone(truth["n1"]["rotation"])
        self.assertEqual(truth["n1"]["pose_id"], "n1")
        np.testing.assert_array_equal(truth["q3"]["rotation"], [[0, -1, 0], [1, 0, 0], [0, 0, 1]])
        self.assertEqual(truth["q3"]["gt_sigma_pos_m"], 0.02)

    def test_rejects_bad_rows(self):
        header = "query_id,image,camera_id,scene,split,C_x,C_y,C_z,R,gt_sigma_pos_m,gt_sigma_rot_deg,lighting,occlusion,persons,pose_id,repetition\n"
        with tempfile.TemporaryDirectory() as folder:
            for row, message in (("q,a,c,room,test,0,0,0,2 0 0 0 1 0 0 0 1,,,,,,p,1", "not a rotation"),
                                 ("q,a,c,room,test,0,0,0,-1 0 0 0 1 0 0 0 1,,,,,,p,1", "not a rotation"),
                                 ("q,a,c,room,test,0,0,,1 0 0 0 1 0 0 0 1,,,,,,p,1", "C_z is required"),
                                 ("q,a,c,room,test,0,0,0,1 0 0,,,,,,p,1", "9 numbers"),
                                 ("q,a,c,lab,test,,,,,,,,,,,", "scene"),
                                 ("q,a,c,room,train,,,,,,,,,,,", "split")):
                with self.assertRaisesRegex(ValueError, message): read_ground_truth(self.write(folder, header + row + "\n"))
            with self.assertRaisesRegex(ValueError, "missing columns: R"): read_ground_truth(self.write(folder, header.replace(",R,", ",Rot,")))


class SummaryTests(unittest.TestCase):
    def run_example(self, **kwargs):
        self.folder = tempfile.TemporaryDirectory(); self.addCleanup(self.folder.cleanup)
        out = Path(self.folder.name)
        summary = summarize(FIXTURES / "ground_truth.example.csv", FIXTURES / "results.example.jsonl", out, environment={"cpu": "test"}, **kwargs)
        read = lambda name: list(csv.DictReader((out / name).read_text(encoding="utf-8").splitlines()))
        return summary, out, read("per_attempt.csv"), read("by_group.csv")

    def test_headline_hand_computed(self):
        summary, out, per_attempt, _ = self.run_example()
        self.assertEqual(json.loads((out / "summary.json").read_text())["criterion"]["success_pos_m"], 0.10)
        self.assertEqual(summary["criterion"]["success_rot_deg"], 3.0)
        self.assertEqual(summary["environment"], {"cpu": "test"})
        a = summary["methods"]["sift_pnp"]
        # q1: 5 cm, 0 deg -> success; q2: 0 cm, 5 deg -> fails the 3 deg criterion; q3: NO_MATCH. Pose p01 = q1+q2 (0.5), p02 = q3 (0).
        self.assertEqual((a["attempts"], a["poses"], a["accepted"], a["successes"]), (3, 2, 2, 1))
        self.assertAlmostEqual(a["success_rate"], 1 / 3); self.assertAlmostEqual(a["success_rate_per_pose"], 0.25)
        self.assertAlmostEqual(a["e_pos_median_m"], 0.025); self.assertAlmostEqual(a["e_pos_p95_m"], 0.0475)
        self.assertAlmostEqual(a["e_rot_median_deg"], 2.5, places=6); self.assertAlmostEqual(a["e_rot_p95_deg"], 4.75, places=6)
        self.assertEqual(a["rmse_px_median"], 2.0)
        self.assertEqual((a["negatives"], a["false_accepts"]), (2, 1))
        self.assertEqual(a["failures"], {"NO_MATCH": 1, "SCENE_MISMATCH": 1})
        warm = a["latency_ms"]["warm"]  # q2 only: accepted known-scene results (n1 is an accepted negative, a false accept)
        self.assertEqual(warm, {"n": 1, "median": 2000.0, "p95": 2000.0})
        self.assertEqual((a["latency_median_ms"], a["latency_p95_ms"]), (3000.0, 3900.0))  # q1 4000, q2 2000
        self.assertEqual(a["latency_ms"]["cold"], {"n": 1, "median": 4000.0, "p95": 4000.0})
        self.assertEqual(a["latency_all_attempts_ms"]["warm"]["n"], 4)
        self.assertEqual(a["stage_median_ms"], {"extract_features": 700.0, "match_room": 1500.0})
        b = summary["methods"]["aliked_lightglue_pnp"]
        self.assertEqual((b["success_rate"], b["success_rate_per_pose"], b["e_rot_median_deg"], b["false_accepts"], b["negatives"]), (1.0, 1.0, 0.0, 0, 2))
        self.assertEqual(b["queries_without_attempt"], [])
        self.assertNotIn("r1", {r["query_id"] for r in per_attempt})  # reference frames are never scored
        q2 = next(r for r in per_attempt if r["query_id"] == "q2" and r["method"] == "sift_pnp")
        self.assertEqual((q2["success"], q2["e_pos_m"], q2["e_rot_deg"]), ("false", "0", "5"))
        n1 = next(r for r in per_attempt if r["query_id"] == "n1" and r["method"] == "sift_pnp")
        self.assertEqual((n1["false_accept"], n1["success"], n1["e_pos_m"]), ("true", "", ""))

    def test_criterion_is_applied(self):
        summary, *_ = self.run_example(success_pos_m=0.04, success_rot_deg=6)
        self.assertAlmostEqual(summary["methods"]["sift_pnp"]["success_rate"], 1 / 3)  # q1 now fails (5 cm), q2 passes (5 deg)
        self.assertEqual(summary["criterion"]["success_pos_m"], 0.04)

    def test_groups(self):
        _, _, _, groups = self.run_example()
        row = lambda m, g, v: next(r for r in groups if (r["method"], r["group"], r["value"]) == (m, g, v))
        day, night = row("sift_pnp", "lighting", "day"), row("sift_pnp", "lighting", "night")
        self.assertEqual((day["attempts"], day["successes"], day["success_rate"], day["negatives"], day["false_accepts"]), ("2", "1", "0.5", "1", "1"))
        self.assertEqual((night["attempts"], night["success_rate"], night["negatives"], night["false_accepts"]), ("1", "0", "1", "0"))
        self.assertEqual(row("sift_pnp", "cache", "cold")["success_rate"], "1")
        self.assertEqual(row("sift_pnp", "all", "all")["poses"], "2")
        self.assertEqual({r["group"] for r in groups}, {"all", "cache", "camera_id", "lighting", "occlusion", "persons", "split"})

    def test_splits_and_missing_queries(self):
        summary, _, per_attempt, _ = self.run_example(splits=("validation",))
        self.assertEqual((per_attempt, summary["methods"]), ([], {}))
        with self.assertRaisesRegex(ValueError, "reference"): self.run_example(splits=("reference",))

    def test_csv_headers_stable(self):
        _, out, *_ = self.run_example()
        self.assertEqual(PER_ATTEMPT_COLUMNS, ("query_id", "method", "run", "cache", "camera_id", "scene", "split", "pose_id", "repetition", "lighting", "occlusion", "persons", "accepted", "error_code", "e_pos_m", "e_rot_deg", "success", "false_accept", "inliers", "inlier_ratio", "rmse_px", "latency_ms", "gt_sigma_pos_m", "gt_sigma_rot_deg"))
        self.assertEqual(BY_GROUP_COLUMNS, ("method", "group", "value", "attempts", "poses", "accepted", "successes", "success_rate", "success_rate_per_pose", "e_pos_median_m", "e_pos_p95_m", "e_rot_median_deg", "e_rot_p95_deg", "rmse_px_median", "latency_median_ms", "latency_p95_ms", "negatives", "false_accepts"))
        for name, columns in (("per_attempt.csv", PER_ATTEMPT_COLUMNS), ("by_group.csv", BY_GROUP_COLUMNS)):
            self.assertEqual(tuple(next(csv.reader((out / name).read_text(encoding="utf-8").splitlines()))), columns)

    def test_results_need_a_cache_state_and_a_real_rotation(self):
        good = {"query_id": "q1", "method": "m", "cache": "warm", "accepted": True, "T_world_from_camera": [[1, 0, 0, 1], [0, 1, 0, 2], [0, 0, 1, 1.5], [0, 0, 0, 1]]}
        with tempfile.TemporaryDirectory() as folder:
            results = Path(folder) / "r.jsonl"
            for change, message in (({"cache": None}, "line 2: cache must be warm or cold"), ({"cache": "hot"}, "line 2: cache"),
                                    ({"T_world_from_camera": [[2, 0, 0, 1], [0, 1, 0, 2], [0, 0, 1, 1.5], [0, 0, 0, 1]]}, "line 2: accepted rotation"),
                                    ({"T_world_from_camera": [[-1, 0, 0, 1], [0, 1, 0, 2], [0, 0, 1, 1.5], [0, 0, 0, 1]]}, "line 2: accepted rotation"),
                                    ({"T_world_from_camera": [[float("nan"), 0, 0, 1], [0, 1, 0, 2], [0, 0, 1, 1.5], [0, 0, 0, 1]]}, "line 2: accepted rotation"),
                                    ({"T_world_from_camera": [1, 2, 3]}, "line 2: T_world_from_camera must be a 4x4")):
                bad = {k: v for k, v in {**good, **change}.items() if v is not None}
                results.write_text(json.dumps(good) + "\n" + json.dumps(bad) + "\n", encoding="utf-8")
                with self.assertRaisesRegex(ValueError, message): summarize(FIXTURES / "ground_truth.example.csv", results, folder)
            # A rejected attempt may carry anything (or nothing) as a pose.
            results.write_text(json.dumps({**good, "accepted": False, "T_world_from_camera": [[2, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]]}) + "\n", encoding="utf-8")
            summarize(FIXTURES / "ground_truth.example.csv", results, folder)

    def test_unknown_query_fails_loudly(self):
        with tempfile.TemporaryDirectory() as folder:
            results = Path(folder) / "r.jsonl"
            results.write_text(json.dumps({"query_id": "zz", "method": "sift_pnp", "cache": "warm", "accepted": False}) + "\n", encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "unknown query_id zz"): summarize(FIXTURES / "ground_truth.example.csv", results, folder)


if __name__ == "__main__":
    unittest.main()
