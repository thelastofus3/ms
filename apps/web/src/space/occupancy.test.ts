import { describe, expect, it } from "vitest";
import { buildOccupancy, freeLength, FREE, FURNITURE, OBSTACLE, occupancyAt, OUTSIDE } from "./occupancy";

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
});
