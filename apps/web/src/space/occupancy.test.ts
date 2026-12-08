import { describe, expect, it } from "vitest";
import { buildOccupancy, freeLength, FREE, FURNITURE, OBSTACLE, occupancyAt, OUTSIDE, rayToFloor, sightBlocked } from "./occupancy";

const n = { floorY: 0, boundary: [[-2, -2], [-2, 2], [2, 2], [2, -2]] as [number, number][], obstacles: [{ center: [1.5, 0.5, 1.5] as [number, number, number], size: [0.4, 1, 0.4] as [number, number, number] }] };
// Floor quad (below the band), a table top 0.75 m high over x 0..1, z -1..-0.5, and a wall at x = -1.5 (z -2..0).
const triangles = [
  -2, 0, -2, -2, 0, 2, 2, 0, 2, -2, 0, -2, 2, 0, 2, 2, 0, -2,
  0, 0.75, -1, 1, 0.75, -1, 1, 0.75, -0.5, 0, 0.75, -1, 1, 0.75, -0.5, 0, 0.75, -0.5,
  -1.5, 0, -2, -1.5, 2.5, -2, -1.5, 2.5, 0, -1.5, 0, -2, -1.5, 2.5, 0, -1.5, 0, 0,
];

describe("occupancy grid", () => {
  const grid = buildOccupancy(n, triangles);
  it("marks the walking area, obstacle boxes and surfaces at body height, not the floor", () => {
    expect(occupancyAt(grid, 0, 1)).toBe(FREE);
    expect(occupancyAt(grid, 3, 0)).toBe(OUTSIDE);
    expect(occupancyAt(grid, 1.5, 1.5)).toBe(OBSTACLE);
    expect(occupancyAt(grid, 0.5, -0.75)).toBe(FURNITURE);
    expect(occupancyAt(grid, -1.5, -1)).toBe(FURNITURE);
    expect(occupancyAt(grid, -1.5, 1)).toBe(FREE);
  });
  it("measures free floor ahead with a body margin", () => {
    // From (0.5, 1) towards -z: the table edge is at z = -0.5, 1.5 m minus the 0.25 m margin, to one grid cell.
    const ahead = freeLength(grid, 0.5, 1, Math.PI); expect(ahead).toBeGreaterThan(1.05); expect(ahead).toBeLessThanOrEqual(1.25);
    expect(freeLength(grid, 0, 0, Math.PI / 2, 1.5)).toBeCloseTo(1.5, 6);
    expect(freeLength(grid, 1.7, 0, Math.PI / 2)).toBe(0);
  });
  it("uses splat columns of an imported PLY room the same way", () => {
    const ply = buildOccupancy(n, undefined, [[0, 0, 3]]);
    expect(occupancyAt(ply, 0.25, 0.05)).toBe(FURNITURE);
    expect(occupancyAt(ply, 0.35, 0.05)).toBe(FREE);
  });
  it("stops a view ray at a table top instead of the floor behind it", () => {
    // Camera at 1.6 m in front of the table (z = 1), looking down at the table top's middle (0.5, 0.75, -0.75).
    const origin = { x: 0.5, y: 1.6, z: 1 }, at = { x: 0.5, y: 0.75, z: -0.75 }, length = Math.hypot(0, at.y - origin.y, at.z - origin.z);
    const direction = { x: 0, y: (at.y - origin.y) / length, z: (at.z - origin.z) / length };
    const hit = rayToFloor(grid, origin, direction)!;
    expect(hit.blocked).toBe(true);
    expect(hit.z).toBeGreaterThan(-1.05); expect(hit.z).toBeLessThan(-0.4);
    // Aimed at open floor in front of the table, the ray reaches the floor.
    const free = rayToFloor(grid, origin, { x: 0, y: -0.8, z: -0.6 })!;
    expect(free.blocked).toBe(false); expect(free.z).toBeCloseTo(1 - 1.6 * 0.6 / 0.8, 6);
    expect(rayToFloor(grid, origin, { x: 0, y: 0.1, z: -1 })).toBeUndefined();
  });
  it("knows when furniture hides a floor point from the camera", () => {
    expect(sightBlocked(grid, { x: 0.5, y: 1.2, z: 1 }, { x: 0.5, y: 0, z: -1.5 })).toBe(true);
    expect(sightBlocked(grid, { x: 0.5, y: 1.2, z: 1 }, { x: 0.5, y: 0, z: 0 })).toBe(false);
    // Over the table from high above, a point behind it is seen.
    expect(sightBlocked(grid, { x: 0.5, y: 6, z: -0.75 }, { x: 0.5, y: 0, z: -1.5 })).toBe(false);
    // An imported PLY's columns take their height from the splats: a 0.5 m high box does not hide what is behind it from 1.6 m.
    const ply = buildOccupancy(n, undefined, [[0, 0, 3]], 0.1, 0.1, [0.3, 1.8], [0.05, 0.5, 0.05, 0.15, 0.45, 0.05]);
    expect(rayToFloor(ply, { x: 0.15, y: 1.6, z: -1 }, { x: 0, y: -0.6, z: 0.8 })!.blocked).toBe(false);
    expect(rayToFloor(ply, { x: 0.15, y: 1.6, z: -1 }, { x: 0, y: -0.8, z: 0.6 })!.blocked).toBe(true);
  });
});
