"""Camera-pose evaluation against independently measured ground truth (assignment section 7).

ground_truth.csv (one row per query image, contract frame: right-handed, Z up, metres; lines starting with '#' are comments):
  query_id          unique id, joins results.jsonl
  image             file name of the query frame (relative to the images folder)
  camera_id         physical camera; poses are keyed by (camera_id, pose_id)
  scene             room | negative (negative = a different space, must never be accepted)
  split             reference | validation | test (reference frames are never scored)
  C_x, C_y, C_z     measured optical centre in metres (empty for negatives)
  R                 9 numbers, row-major, separated by spaces or ';': OpenCV camera->world rotation (world_from_camera),
                    so a camera point X_c maps to R @ X_c + C (empty for negatives)
  gt_sigma_pos_m    1-sigma uncertainty of the measured centre, metres (how it was measured goes into the report text)
  gt_sigma_rot_deg  1-sigma uncertainty of the measured orientation, degrees
  lighting, occlusion, persons  free-text condition labels used for the group breakdown
  pose_id           aimed pose/preset; repetitions of one pose share it and are NOT independent scenes
  repetition        1, 2, 3 ... for repeated captures of the same pose
results.jsonl (one line per attempt, written by the runner):
  {query_id, method, run, cache: warm|cold, accepted, error_code, T_world_from_camera: 4x4 (nested or 16 row-major) | null,
   inliers, inlier_ratio, rmse_px, latency_ms, timings: {stage: ms}}
Success = accepted AND e_pos <= success_pos_m AND e_rot <= success_rot_deg on a known-scene attempt; the rate is over ALL
scored known-scene attempts (failures included). The criterion is fixed before the run and written into summary.json.
"""
import argparse
import csv
import json
import math
from pathlib import Path

import numpy as np

GT_COLUMNS = ("query_id", "image", "camera_id", "scene", "split", "C_x", "C_y", "C_z", "R", "gt_sigma_pos_m", "gt_sigma_rot_deg", "lighting", "occlusion", "persons", "pose_id", "repetition")
PER_ATTEMPT_COLUMNS = ("query_id", "method", "run", "cache", "camera_id", "scene", "split", "pose_id", "repetition", "lighting", "occlusion", "persons", "accepted", "error_code", "e_pos_m", "e_rot_deg", "success", "false_accept", "inliers", "inlier_ratio", "rmse_px", "latency_ms", "gt_sigma_pos_m", "gt_sigma_rot_deg")
BY_GROUP_COLUMNS = ("method", "group", "value", "attempts", "poses", "accepted", "successes", "success_rate", "success_rate_per_pose", "e_pos_median_m", "e_pos_p95_m", "e_rot_median_deg", "e_rot_p95_deg", "rmse_px_median", "latency_median_ms", "latency_p95_ms", "negatives", "false_accepts")
GROUPS = ("cache", "camera_id", "lighting", "occlusion", "persons", "split")
SCENES, SPLITS, CACHES = ("room", "negative"), ("reference", "validation", "test"), ("warm", "cold")
DEFAULT_SUCCESS_POS_M, DEFAULT_SUCCESS_ROT_DEG = 0.10, 3.0


def position_error(c_est, c_gt):
    return float(np.linalg.norm(np.asarray(c_est, float) - np.asarray(c_gt, float)))


def rotation_error_deg(r_gt, r_est):
    cos = (np.trace(np.asarray(r_gt, float).T @ np.asarray(r_est, float)) - 1) / 2
    return float(np.degrees(np.arccos(np.clip(cos, -1.0, 1.0))))


def reprojection_rmse(observed, projected):
    d = np.asarray(observed, float).reshape(-1, 2) - np.asarray(projected, float).reshape(-1, 2)
    if not len(d): return None
    return float(np.sqrt(np.mean(np.sum(d * d, axis=1))))


def stats(values):
    """Median and p95 (linear interpolation between order statistics, numpy default) of the non-missing values."""
    v = np.asarray([x for x in values if x is not None], float)
    if not len(v): return {"n": 0, "median": None, "p95": None}
    return {"n": int(len(v)), "median": float(np.median(v)), "p95": float(np.percentile(v, 95))}


def _number(row, key, line, required=True):
    text = (row.get(key) or "").strip()
    if not text:
        if required: raise ValueError(f"ground truth line {line}: {key} is required")
        return None
    try: value = float(text)
    except ValueError: raise ValueError(f"ground truth line {line}: {key} is not a number: {text!r}") from None
    if not math.isfinite(value): raise ValueError(f"ground truth line {line}: {key} is not finite")
    return value


def read_ground_truth(path):
    with open(path, newline="", encoding="utf-8") as f:
        lines = [(n, l) for n, l in enumerate(f, 1) if l.strip() and not l.lstrip().startswith("#")]
    reader = csv.DictReader([l for _, l in lines])
    missing = [c for c in GT_COLUMNS if c not in (reader.fieldnames or ())]
    if missing: raise ValueError(f"ground truth is missing columns: {', '.join(missing)}")
    truth = {}
    for (line, _), row in zip(lines[1:], reader):
        query = (row["query_id"] or "").strip()
        if not query: raise ValueError(f"ground truth line {line}: query_id is required")
        if query in truth: raise ValueError(f"ground truth line {line}: duplicate query_id {query}")
        scene, split = row["scene"].strip(), row["split"].strip()
        if scene not in SCENES: raise ValueError(f"ground truth line {line}: scene must be room or negative")
        if split not in SPLITS: raise ValueError(f"ground truth line {line}: split must be reference, validation or test")
        item = {k: (row[k] or "").strip() for k in ("image", "camera_id", "lighting", "occlusion", "persons", "repetition")}
        item.update(query_id=query, scene=scene, split=split, pose_id=(row["pose_id"] or "").strip() or query, center=None, rotation=None,
                    gt_sigma_pos_m=_number(row, "gt_sigma_pos_m", line, False), gt_sigma_rot_deg=_number(row, "gt_sigma_rot_deg", line, False))
        if scene == "room":
            item["center"] = np.array([_number(row, k, line) for k in ("C_x", "C_y", "C_z")])
            numbers = (row["R"] or "").replace(";", " ").split()
            if len(numbers) != 9: raise ValueError(f"ground truth line {line}: R needs 9 numbers, got {len(numbers)}")
            r = np.array([float(x) for x in numbers]).reshape(3, 3)
            if not np.all(np.isfinite(r)) or np.abs(r.T @ r - np.eye(3)).max() > 1e-3 or np.linalg.det(r) <= 0:
                raise ValueError(f"ground truth line {line}: R is not a rotation (orthonormal, det +1)")
            item["rotation"] = r
        truth[query] = item
    return truth


def read_results(path):
    attempts = []
    with open(path, encoding="utf-8") as f:
        for line, text in enumerate(f, 1):
            if not text.strip(): continue
            a = json.loads(text)
            for k in ("query_id", "method", "accepted"):
                if k not in a: raise ValueError(f"results line {line}: {k} is required")
            if a.get("cache") not in CACHES: raise ValueError(f"results line {line}: cache must be warm or cold")
            if a["accepted"] and a.get("T_world_from_camera") is not None:
                try: t = np.asarray(a["T_world_from_camera"], float).reshape(4, 4)
                except (TypeError, ValueError): raise ValueError(f"results line {line}: T_world_from_camera must be a 4x4 matrix") from None
                r = t[:3, :3]
                if not np.all(np.isfinite(t)) or np.abs(r.T @ r - np.eye(3)).max() > 1e-3 or np.linalg.det(r) <= 0:
                    raise ValueError(f"results line {line}: accepted rotation is not a finite rotation (orthonormal, det +1)")
            attempts.append(a)
    return attempts


def _pose(transform):
    if transform is None: return None, None
    t = np.asarray(transform, float).reshape(4, 4)
    return t[:3, 3], t[:3, :3]


def score(truth, attempts, success_pos_m=DEFAULT_SUCCESS_POS_M, success_rot_deg=DEFAULT_SUCCESS_ROT_DEG):
    rows = []
    for a in attempts:
        gt = truth.get(a["query_id"])
        if gt is None: raise ValueError(f"result for unknown query_id {a['query_id']}")
        accepted, center, rotation = bool(a["accepted"]), *_pose(a.get("T_world_from_camera"))
        if accepted and center is None: raise ValueError(f"accepted result without a pose for {a['query_id']} ({a['method']})")
        e_pos = e_rot = None
        if gt["scene"] == "room" and accepted:
            e_pos, e_rot = position_error(center, gt["center"]), rotation_error_deg(gt["rotation"], rotation)
        room = gt["scene"] == "room"
        rows.append({**{k: gt[k] for k in ("query_id", "camera_id", "scene", "split", "pose_id", "repetition", "lighting", "occlusion", "persons", "gt_sigma_pos_m", "gt_sigma_rot_deg")},
                     "method": a["method"], "run": a.get("run", 0), "cache": a["cache"], "accepted": accepted, "error_code": a.get("error_code") or "",
                     "e_pos_m": e_pos, "e_rot_deg": e_rot, "success": bool(room and accepted and e_pos <= success_pos_m and e_rot <= success_rot_deg) if room else None,
                     "false_accept": accepted if not room else None, "inliers": a.get("inliers"), "inlier_ratio": a.get("inlier_ratio"), "rmse_px": a.get("rmse_px"),
                     "latency_ms": a.get("latency_ms"), "timings": a.get("timings") or {}})
    return rows


def aggregate(rows):
    room = [r for r in rows if r["scene"] == "room"]
    negatives = [r for r in rows if r["scene"] == "negative"]
    accepted = [r for r in room if r["accepted"]]
    poses = {}
    for r in room: poses.setdefault((r["camera_id"], r["pose_id"]), []).append(r["success"])
    e_pos, e_rot = stats(r["e_pos_m"] for r in accepted), stats(r["e_rot_deg"] for r in accepted)
    latency = stats(r["latency_ms"] for r in accepted)  # known-scene results only: an accepted negative is a false accept, not a result
    return {"attempts": len(room), "poses": len(poses), "accepted": len(accepted), "successes": sum(r["success"] for r in room),
            "success_rate": sum(r["success"] for r in room) / len(room) if room else None,
            "success_rate_per_pose": float(np.mean([np.mean(s) for s in poses.values()])) if poses else None,
            "e_pos_median_m": e_pos["median"], "e_pos_p95_m": e_pos["p95"], "e_rot_median_deg": e_rot["median"], "e_rot_p95_deg": e_rot["p95"],
            "rmse_px_median": stats(r["rmse_px"] for r in accepted)["median"], "latency_median_ms": latency["median"], "latency_p95_ms": latency["p95"],
            "negatives": len(negatives), "false_accepts": sum(r["false_accept"] for r in negatives)}


def summarize_rows(rows, criterion):
    """Headline per method, warm/cold latency (accepted known-scene results only: request to valid result) and per-stage medians."""
    methods = {}
    for method in sorted({r["method"] for r in rows}):
        mine = [r for r in rows if r["method"] == method]
        stages = sorted({s for r in mine for s in r["timings"]})
        failures = {}
        for r in mine:
            if not r["accepted"]: failures[r["error_code"] or "UNKNOWN"] = failures.get(r["error_code"] or "UNKNOWN", 0) + 1
        methods[method] = {**aggregate(mine), "failures": failures,
                           "latency_ms": {c: stats(r["latency_ms"] for r in mine if r["cache"] == c and r["accepted"] and r["scene"] == "room") for c in CACHES},
                           "latency_all_attempts_ms": {c: stats(r["latency_ms"] for r in mine if r["cache"] == c) for c in CACHES},
                           "stage_median_ms": {s: stats(r["timings"].get(s) for r in mine)["median"] for s in stages}}
    truth_sigma = {k: stats(r[k] for r in rows if r["scene"] == "room") for k in ("gt_sigma_pos_m", "gt_sigma_rot_deg")}
    return {"criterion": criterion, "ground_truth_uncertainty": truth_sigma, "methods": methods}


def by_group(rows):
    out = []
    for method in sorted({r["method"] for r in rows}):
        mine = [r for r in rows if r["method"] == method]
        out.append({"method": method, "group": "all", "value": "all", **aggregate(mine)})
        for group in GROUPS:
            for value in sorted({str(r[group]) for r in mine}):
                out.append({"method": method, "group": group, "value": value, **aggregate([r for r in mine if str(r[group]) == value])})
    return out


def _cell(v):
    if v is None: return ""
    if isinstance(v, bool): return "true" if v else "false"
    if isinstance(v, float): return f"{v:.6g}"
    return str(v)


def write_csv(path, columns, rows):
    with open(path, "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(columns)
        for r in rows: w.writerow([_cell(r.get(c)) for c in columns])


def summarize(gt_path, results_path, out_dir, success_pos_m=DEFAULT_SUCCESS_POS_M, success_rot_deg=DEFAULT_SUCCESS_ROT_DEG, splits=("test",), environment=None):
    truth, attempts = read_ground_truth(gt_path), read_results(results_path)
    splits = tuple(splits)
    if "reference" in splits: raise ValueError("reference frames build the map and are never scored")
    rows = [r for r in score(truth, attempts, success_pos_m, success_rot_deg) if r["split"] in splits]
    criterion = {"success_pos_m": success_pos_m, "success_rot_deg": success_rot_deg, "splits": list(splits),
                 "definition": "success = accepted and e_pos <= success_pos_m and e_rot <= success_rot_deg; rate over all scored known-scene attempts",
                 "per_pose": "success_rate_per_pose = mean over (camera_id, pose_id) of the success fraction of its repetitions and runs"}
    summary = summarize_rows(rows, criterion)
    scored = {q for q, t in truth.items() if t["split"] in splits}
    for method, item in summary["methods"].items():
        item["queries_without_attempt"] = sorted(scored - {r["query_id"] for r in rows if r["method"] == method})
    summary.update(environment=environment or {}, ground_truth=str(gt_path), results=str(results_path))
    out = Path(out_dir); out.mkdir(parents=True, exist_ok=True)
    (out / "summary.json").write_text(json.dumps(summary, indent=2, sort_keys=True), encoding="utf-8")
    write_csv(out / "per_attempt.csv", PER_ATTEMPT_COLUMNS, rows)
    write_csv(out / "by_group.csv", BY_GROUP_COLUMNS, by_group(rows))
    return summary


def main(argv=None):
    p = argparse.ArgumentParser(description="Score camera-pose results against ground_truth.csv")
    p.add_argument("--gt", required=True); p.add_argument("--results", required=True); p.add_argument("--out", required=True)
    p.add_argument("--success-pos", type=float, default=DEFAULT_SUCCESS_POS_M, help="metres")
    p.add_argument("--success-rot", type=float, default=DEFAULT_SUCCESS_ROT_DEG, help="degrees")
    p.add_argument("--splits", default="test", help="comma separated: validation,test")
    p.add_argument("--environment", help="JSON file with hardware/version info recorded by the runner")
    a = p.parse_args(argv)
    environment = json.loads(Path(a.environment).read_text(encoding="utf-8")) if a.environment else None
    s = summarize(a.gt, a.results, a.out, a.success_pos, a.success_rot, [x.strip() for x in a.splits.split(",") if x.strip()], environment)
    print(json.dumps({m: {k: v[k] for k in ("attempts", "success_rate", "e_pos_median_m", "e_rot_median_deg", "false_accepts", "negatives")} for m, v in s["methods"].items()}, indent=2))


if __name__ == "__main__":
    main()
