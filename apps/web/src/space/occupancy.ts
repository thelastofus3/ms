/**
 * Where a person can stand in a room, as a coarse floor grid built once per room: every later question ("can an avatar
 * stand here?", "how far can it walk?") is a lookup instead of a raycast against the collision mesh.
 */
export const FREE = 0, OUTSIDE = 1, OBSTACLE = 2, FURNITURE = 3;
export type Occupancy = { x0: number; z0: number; cell: number; cols: number; rows: number; cells: Uint8Array };
type Navigation = { floorY: number; boundary: [number, number][]; obstacles: { center: [number, number, number]; size: [number, number, number] }[] };

export const insideBoundary = (boundary: [number, number][], x: number, z: number) => boundary.reduce((result, a, i) => { const b = boundary[(i + 1) % boundary.length]; return (a[1] > z) !== (b[1] > z) && x < (b[0] - a[0]) * (z - a[1]) / (b[1] - a[1]) + a[0] ? !result : result; }, false);

/**
 * `triangles`: world-space collision triangles (9 numbers each); `columns`: `obstacleRuns` of an imported PLY (x, z, cells
 * of `columnSize`). A cell is furniture when any surface passes through it between `band` metres above the floor: lower
 * things (a rug, shoes) are walked over, as the visitor's capsule does.
 */
export function buildOccupancy(n: Navigation, triangles?: ArrayLike<number>, columns?: [number, number, number][], columnSize = 0.1, cell = 0.1, band: [number, number] = [0.3, 1.8]): Occupancy {
  const xs = n.boundary.map(p => p[0]), zs = n.boundary.map(p => p[1]), x0 = Math.min(...xs), z0 = Math.min(...zs);
  const cols = Math.max(1, Math.min(2000, Math.ceil((Math.max(...xs) - x0) / cell))), rows = Math.max(1, Math.min(2000, Math.ceil((Math.max(...zs) - z0) / cell)));
  const cells = new Uint8Array(cols * rows), grid = { x0, z0, cell, cols, rows, cells };
  for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) {
    const x = x0 + (i + 0.5) * cell, z = z0 + (j + 0.5) * cell;
    cells[j * cols + i] = !insideBoundary(n.boundary, x, z) ? OUTSIDE : n.obstacles.some(box => Math.abs(x - box.center[0]) <= box.size[0] / 2 && Math.abs(z - box.center[2]) <= box.size[2] / 2) ? OBSTACLE : FREE;
  }
  const mark = (x: number, z: number) => { const i = Math.floor((x - x0) / cell), j = Math.floor((z - z0) / cell); if (i >= 0 && j >= 0 && i < cols && j < rows && cells[j * cols + i] === FREE) cells[j * cols + i] = FURNITURE; };
  const low = n.floorY + band[0], high = n.floorY + band[1], step = cell / 2;
  if (triangles) for (let t = 0; t + 8 < triangles.length; t += 9) {
    const ay = triangles[t + 1], by = triangles[t + 4], cy = triangles[t + 7];
    if (Math.max(ay, by, cy) < low || Math.min(ay, by, cy) > high) continue;
    // Points over the triangle no further apart than half a cell; those inside the band mark their cell.
    const ax = triangles[t], az = triangles[t + 2], ux = triangles[t + 3] - ax, uy = by - ay, uz = triangles[t + 5] - az, vx = triangles[t + 6] - ax, vy = cy - ay, vz = triangles[t + 8] - az;
    const parts = Math.min(400, Math.max(1, Math.ceil(Math.max(Math.hypot(ux, uy, uz), Math.hypot(vx, vy, vz), Math.hypot(ux - vx, uy - vy, uz - vz)) / step)));
    for (let a = 0; a <= parts; a++) for (let b = 0; a + b <= parts; b++) {
      const s = a / parts, r = b / parts, y = ay + uy * s + vy * r;
      if (y >= low && y <= high) mark(ax + ux * s + vx * r, az + uz * s + vz * r);
    }
  }
  if (columns) for (const [x, z, count] of columns) for (let px = x + step / 2; px < x + count * columnSize; px += step) for (let pz = z + step / 2; pz < z + columnSize; pz += step) mark(px, pz);
  return grid;
}
export function occupancyAt(grid: Occupancy, x: number, z: number) {
  const i = Math.floor((x - grid.x0) / grid.cell), j = Math.floor((z - grid.z0) / grid.cell);
  return i >= 0 && j >= 0 && i < grid.cols && j < grid.rows ? grid.cells[j * grid.cols + i] : OUTSIDE;
}
/** Free floor from (x, z) in direction `yaw` (0 = +z), keeping `margin` ahead of the body clear, at most `limit` metres. */
export function freeLength(grid: Occupancy, x: number, z: number, yaw: number, limit = 1.5, margin = 0.25, step = 0.05) {
  const dx = Math.sin(yaw), dz = Math.cos(yaw);
  for (let s = step; s <= limit + 1e-9; s += step) if (occupancyAt(grid, x + dx * (s + margin), z + dz * (s + margin)) !== FREE) return Math.max(0, s - step);
  return limit;
}
