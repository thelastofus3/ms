"""A small synthetic COLMAP room (database.db + sparse/0 binaries) whose features are random unique descriptors."""
import math
import sqlite3
import struct
from pathlib import Path

import numpy as np

WIDTH, HEIGHT, FOCAL = 640, 480, 500.
MANIFEST = {"worldFromReconstruction": np.eye(4).flatten(order="F").tolist(), "ready": True, "units": "meters", "version": 1,
            "navigation": {"floorY": 0., "boundary": [[-3, -3], [3, -3], [3, 9], [-3, 9]]}}


def yaw(degrees):
    angle = math.radians(degrees)
    return np.array([[math.cos(angle), 0, -math.sin(angle)], [0, 1, 0], [math.sin(angle), 0, math.cos(angle)]])


def quaternion(rotation):
    w = math.sqrt(max(0., 1 + np.trace(rotation))) / 2
    return w, (rotation[2, 1] - rotation[1, 2]) / (4 * w), (rotation[0, 2] - rotation[2, 0]) / (4 * w), (rotation[1, 0] - rotation[0, 1]) / (4 * w)


def project(rotation, center, points, focal=FOCAL):
    camera = (points - center) @ rotation.T
    pixels = focal * camera[:, :2] / camera[:, 2:3] + [WIDTH / 2, HEIGHT / 2]
    visible = (camera[:, 2] > .1) & (pixels[:, 0] >= 0) & (pixels[:, 0] < WIDTH) & (pixels[:, 1] >= 0) & (pixels[:, 1] < HEIGHT)
    return pixels, visible


def scene(seed=3, count=400):
    random = np.random.default_rng(seed)
    points = np.column_stack((random.uniform(-2.5, 2.5, count), random.uniform(.2, 2.8, count), random.uniform(4, 7, count)))
    descriptors = random.integers(0, 120, (count, 128), dtype=np.uint8)
    return points, descriptors


def write_attempt(root, seed=3, references=6, noise=60):
    """Writes <root>/<job>/<attempt>/dataset/colmap/... and returns (attempt dir, 3D points, point descriptors)."""
    attempt = Path(root) / "11111111-1111-1111-1111-111111111111" / "22222222-2222-2222-2222-222222222222"
    colmap = attempt / "dataset/colmap"
    model = colmap / "sparse/0"
    model.mkdir(parents=True)
    points, descriptors = scene(seed)
    random = np.random.default_rng(seed + 1)
    tracks = {i: [] for i in range(len(points))}
    images = []
    for index in range(references):
        rotation, center = yaw(-6 + 12 * index / max(1, references - 1)), np.array([-1. + 2 * index / max(1, references - 1), 1.5, 0.])
        pixels, visible = project(rotation, center, points)
        ids = np.flatnonzero(visible)
        extra = random.uniform([0, 0], [WIDTH, HEIGHT], (noise, 2))
        keypoints = np.vstack((pixels[ids], extra)).astype(np.float32)
        values = np.vstack((descriptors[ids], random.integers(0, 120, (noise, 128), dtype=np.uint8)))
        point_ids = np.concatenate((ids + 1, -np.ones(noise, np.int64)))
        for k, point in enumerate(ids):
            tracks[point].append((index + 1, k))
        images.append((index + 1, f"{index:05d}.jpg", rotation, -rotation @ center, keypoints, values, point_ids))
    with open(model / "cameras.bin", "wb") as stream:
        stream.write(struct.pack("<Q", 1) + struct.pack("<iiQQ", 1, 2, WIDTH, HEIGHT) + struct.pack("<4d", FOCAL, WIDTH / 2, HEIGHT / 2, 0.))
    with open(model / "images.bin", "wb") as stream:
        stream.write(struct.pack("<Q", len(images)))
        for image_id, name, rotation, translation, keypoints, _, point_ids in images:
            stream.write(struct.pack("<i7di", image_id, *quaternion(rotation), *translation, 1) + name.encode() + b"\0" + struct.pack("<Q", len(keypoints)))
            for (x, y), point in zip(keypoints, point_ids):
                stream.write(struct.pack("<ddq", x, y, point))
    with open(model / "points3D.bin", "wb") as stream:
        stream.write(struct.pack("<Q", len(points)))
        for index, xyz in enumerate(points):
            track = tracks[index]
            stream.write(struct.pack("<Q3d3BdQ", index + 1, *xyz, 0, 0, 0, .5, len(track)) + b"".join(struct.pack("<ii", *item) for item in track))
    with sqlite3.connect(colmap / "database.db") as db:
        db.execute("CREATE TABLE images (image_id INTEGER PRIMARY KEY, name TEXT, camera_id INTEGER)")
        db.execute("CREATE TABLE keypoints (image_id INTEGER PRIMARY KEY, rows INTEGER, cols INTEGER, data BLOB)")
        db.execute("CREATE TABLE descriptors (image_id INTEGER PRIMARY KEY, rows INTEGER, cols INTEGER, data BLOB)")
        for image_id, name, _, _, keypoints, values, _ in images:
            full = np.column_stack((keypoints, np.ones((len(keypoints), 4), np.float32))).astype(np.float32)
            db.execute("INSERT INTO images VALUES (?,?,1)", (image_id, name))
            db.execute("INSERT INTO keypoints VALUES (?,?,?,?)", (image_id, len(full), 6, full.tobytes()))
            db.execute("INSERT INTO descriptors VALUES (?,?,?,?)", (image_id, len(values), 128, values.tobytes()))
    return attempt, points, descriptors
