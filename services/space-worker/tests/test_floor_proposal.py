import unittest
import numpy as np
import open3d as o3d
from room_worker.geometry import propose_floor, fill_floor, trim_outline


def quad(corners, cells=12):
    a, b, d = (np.array(v, float) for v in corners)
    grid = [a + (b-a)*i/cells + (d-a)*j/cells for j in range(cells+1) for i in range(cells+1)]
    faces = [[j*(cells+1)+i, j*(cells+1)+i+1, (j+1)*(cells+1)+i] for j in range(cells) for i in range(cells)]
    faces += [[j*(cells+1)+i+1, (j+1)*(cells+1)+i+1, (j+1)*(cells+1)+i] for j in range(cells) for i in range(cells)]
    return np.array(grid), np.array(faces)


def room(rotation, parts):
    vertices, faces = [], []
    for corners in parts:
        v, f = quad(corners)
        faces.append(f + sum(map(len, vertices))); vertices.append(v)
    return o3d.geometry.TriangleMesh(o3d.utility.Vector3dVector(np.vstack(vertices) @ rotation.T), o3d.utility.Vector3iVector(np.vstack(faces)))


def cameras(rotation, pitch):
    # A person turning on the spot with the phone pitched down: right axes stay level, the mean "up" does not have to.
    poses = []
    for yaw in np.linspace(0, np.pi*1.2, 40):
        forward = np.array([np.sin(yaw)*np.cos(pitch), -np.sin(pitch), np.cos(yaw)*np.cos(pitch)])
        right = np.array([-np.cos(yaw), 0, np.sin(yaw)])
        pose = np.eye(4)
        pose[:3, 0], pose[:3, 1], pose[:3, 2], pose[:3, 3] = right, np.cross(forward, right), forward, [np.sin(yaw)*0.5, 1.5, np.cos(yaw)*0.5]
        pose[:3] = rotation @ pose[:3]
        poses.append(pose)
    return poses


class FloorProposal(unittest.TestCase):
    def setUp(self):
        axis = np.array([1, 0.3, -0.5]) / np.linalg.norm([1, 0.3, -0.5])
        k = np.array([[0, -axis[2], axis[1]], [axis[2], 0, -axis[0]], [-axis[1], axis[0], 0]])
        self.rotation = np.eye(3) + np.sin(0.9)*k + (1-np.cos(0.9))*k@k
        self.up = self.rotation @ [0, 1, 0]

    def test_slanted_surface_larger_than_the_floor_does_not_tilt_the_room(self):
        floor = [[-2, 0, -2], [2, 0, -2], [-2, 0, 2]]
        slanted = [[-3, 0.2, 2], [3, 0.2, 2], [-3, 2.0, 8]]
        table = [[-1, 0.75, -1], [1, 0.75, -1], [-1, 0.75, 1]]
        wall = [[-2, 0, -2], [2, 0, -2], [-2, 2.6, -2]]
        proposal = propose_floor(room(self.rotation, [floor, slanted, table, wall]), cameras(self.rotation, 0.5), 8)
        self.assertGreater(np.array(proposal["normal"]) @ self.up, np.cos(np.radians(2)))
        self.assertLess(abs(np.array(proposal["point"]) @ self.up), 0.05)
        self.assertGreaterEqual(len(proposal["boundary"]), 3)
        self.assertEqual(len(proposal["floorPoints"]), 3)
        # The cameras were carried 1.5 units above the floor: the capture's own ruler for an automatic room scale.
        self.assertAlmostEqual(proposal["captureHeight"], 1.5, delta=0.06)

    def test_room_without_a_visible_floor_is_still_level(self):
        wall = [[-2, 0.4, -2], [2, 0.4, -2], [-2, 2.6, -2]]
        proposal = propose_floor(room(self.rotation, [wall]), cameras(self.rotation, -0.2), 8)
        self.assertGreater(np.array(proposal["normal"]) @ self.up, np.cos(np.radians(2)))
        self.assertEqual(len(proposal["floorPoints"]), 3)
        self.assertNotIn("boundary", proposal)


class FloorFillTest(unittest.TestCase):
    def test_holes_in_the_floor_are_closed_on_the_floor_plane(self):
        # A 4 x 4 m floor of 0.5 m squares (a simplified mesh: big triangles) with a 2 m hole (plain floor without stereo
        # depth), plus a wall.
        floor_vertices, floor_faces = quad([[0, 0, 0], [4, 0, 0], [0, 0, 4]], cells=8)
        corners = floor_vertices[floor_faces]
        floor_faces = floor_faces[~np.all((np.abs(corners[..., 0]-2) <= 1) & (np.abs(corners[..., 2]-2) <= 1), axis=1)]
        wall_vertices, wall_faces = quad([[0, 0, 0], [4, 0, 0], [0, 2.5, 0]], cells=8)
        vertices = np.vstack([floor_vertices, wall_vertices])
        faces = np.vstack([floor_faces, wall_faces + len(floor_vertices)])
        floor = {"normal": [0., 1., 0.], "point": [0., 0., 0.], "supportPoints": 1000}
        filled_vertices, filled_faces, count = fill_floor(vertices, faces, floor, 0.12)
        added = filled_vertices[len(vertices):]
        self.assertGreater(count, 20)
        self.assertEqual(len(filled_faces), len(faces) + count*2)
        # Squares at the hole's edge that the floor already covers by a third or more stay out.
        self.assertGreater(count * 0.12**2, 2**2 * 0.8)
        self.assertTrue(np.allclose(added[:, 1], 0))
        # Only the hole is filled: every square's centre lies in it, nothing outside the floor's outline.
        centres = added.reshape(-1, 4, 3).mean(axis=1)
        self.assertTrue(np.all((np.abs(centres[:, 0]-2) < 1) & (np.abs(centres[:, 2]-2) < 1)))

    def test_no_reconstructed_floor_adds_nothing(self):
        vertices = np.random.default_rng(0).uniform(0, 3, (500, 3))
        floor = {"normal": [0., 1., 0.], "point": [0., 0., 0.], "supportPoints": 0}
        self.assertEqual(fill_floor(vertices, np.array([[0, 1, 2]]), floor, 0.1)[2], 0)


class OutlineTest(unittest.TestCase):
    def test_a_turned_room_keeps_its_corners(self):
        # An 8 x 4 m floor turned 30 degrees, plus a few stray samples far outside it.
        rng = np.random.default_rng(1)
        local = rng.uniform([-4, -2], [4, 2], (20000, 2))
        turn = np.radians(30)
        rotation = np.array([[np.cos(turn), -np.sin(turn)], [np.sin(turn), np.cos(turn)]])
        points = np.vstack([local @ rotation.T, rng.uniform(-9, 9, (40, 2))])
        kept = trim_outline(points) @ rotation
        # The outline still reaches (nearly) every corner of the room; axis-aligned trimming cut them off by a metre.
        for corner in ([-4, -2], [4, -2], [4, 2], [-4, 2]):
            self.assertLess(np.min(np.linalg.norm(kept - corner, axis=1)), 0.3)
        self.assertTrue(np.all(np.abs(kept) <= [4.2, 2.2]))


if __name__ == "__main__":
    unittest.main()
