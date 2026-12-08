/**
 * Where a person can stand in a room, as a coarse floor grid built once per room: every later question ("can an avatar
 * stand here?", "how far can it walk?", "does this view ray hit furniture first?") is a lookup instead of a raycast
 * against the collision mesh.
 */
export const FREE = 0, OUTSIDE = 1, OBSTACLE = 2, FURNITURE = 3;
/** `tops`: height above the floor of the highest surface seen in each cell's band (0 = nothing), for rays over furniture. */
export type Occupancy = { x0: number; z0: number; cell: number; cols: number; rows: number; cells: Uint8Array; tops: Float32Array; floorY: number; ceiling: number };
type Navigation = { floorY: number; boundary: [number, number][]; obstacles: { center: [number, number, number]; size: [number, number, number] }[] };
type Point = { x: number; y: number; z: number };

export const insideBoundary = (boundary: [number, number][], x: number, z: number) => boundary.reduce((result, a, i) => { const b = boundary[(i + 1) % boundary.length]; return (a[1] > z) !== (b[1] > z) && x < (b[0] - a[0]) * (z - a[1]) / (b[1] - a[1]) + a[0] ? !result : result; }, false);
/** The grid reaches this far past the walking area, so walls standing on its edge are in it. */
const PAD = 0.5;

/**
 * `triangles`: world-space collision triangles (9 numbers each); `columns`: `obstacleRuns` of an imported PLY (x, z, cells
 * of `columnSize`), with `points` (its splat centres, xyz) giving their heights. A cell is furniture when any surface
 * passes through it between `band` metres above the floor: lower things (a rug, shoes) are walked over, as the visitor's
 * capsule does.
 */
export function buildOccupancy(n: Navigation, triangles?: ArrayLike<number>, columns?: [number, number, number][], columnSize = 0.1, cell = 0.1, band: [number, number] = [0.3, 1.8], points?: ArrayLike<number>): Occupancy {
  const xs = n.boundary.map(p => p[0]), zs = n.boundary.map(p => p[1]), x0 = Math.min(...xs) - PAD, z0 = Math.min(...zs) - PAD;
  const cols = Math.max(1, Math.min(2000, Math.ceil((Math.max(...xs) + PAD - x0) / cell))), rows = Math.max(1, Math.min(2000, Math.ceil((Math.max(...zs) + PAD - z0) / cell)));
  const cells = new Uint8Array(cols * rows), tops = new Float32Array(cols * rows), grid: Occupancy = { x0, z0, cell, cols, rows, cells, tops, floorY: n.floorY, ceiling: n.floorY };
  for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) {
    const x = x0 + (i + 0.5) * cell, z = z0 + (j + 0.5) * cell, box = n.obstacles.find(box => Math.abs(x - box.center[0]) <= box.size[0] / 2 && Math.abs(z - box.center[2]) <= box.size[2] / 2);
    cells[j * cols + i] = !insideBoundary(n.boundary, x, z) ? OUTSIDE : box ? OBSTACLE : FREE;
    if (box) tops[j * cols + i] = Math.max(0.01, box.center[1] + box.size[1] / 2 - n.floorY);
  }
  const index = (x: number, z: number) => { const i = Math.floor((x - x0) / cell), j = Math.floor((z - z0) / cell); return i >= 0 && j >= 0 && i < cols && j < rows ? j * cols + i : -1; };
  const mark = (x: number, z: number, top: number) => { const k = index(x, z); if (k < 0) return; if (cells[k] === FREE) cells[k] = FURNITURE; tops[k] = Math.max(tops[k], top); };
  const low = n.floorY + band[0], high = n.floorY + band[1], step = cell / 2;
  if (triangles) for (let t = 0; t + 8 < triangles.length; t += 9) {
    const ay = triangles[t + 1], by = triangles[t + 4], cy = triangles[t + 7];
    if (Math.max(ay, by, cy) < low || Math.min(ay, by, cy) > high) continue;
    // Points over the triangle no further apart than half a cell; those inside the band mark their cell.
    const ax = triangles[t], az = triangles[t + 2], ux = triangles[t + 3] - ax, uy = by - ay, uz = triangles[t + 5] - az, vx = triangles[t + 6] - ax, vy = cy - ay, vz = triangles[t + 8] - az;
    const parts = Math.min(400, Math.max(1, Math.ceil(Math.max(Math.hypot(ux, uy, uz), Math.hypot(vx, vy, vz), Math.hypot(ux - vx, uy - vy, uz - vz)) / step)));
    for (let a = 0; a <= parts; a++) for (let b = 0; a + b <= parts; b++) {
      const s = a / parts, r = b / parts, y = ay + uy * s + vy * r;
      if (y >= low && y <= high) mark(ax + ux * s + vx * r, az + uz * s + vz * r, y - n.floorY);
    }
  }
  if (columns) {
    const covered = new Uint8Array(cols * rows);
    for (const [x, z, count] of columns) for (let px = x + step / 2; px < x + count * columnSize; px += step) for (let pz = z + step / 2; pz < z + columnSize; pz += step) { const k = index(px, pz); if (k >= 0) { covered[k] = 1; mark(px, pz, 0.01); } }
    // The columns' own height: the highest splat centre in the band over each covered cell (else the whole band).
    if (points) for (let k = 0; k + 2 < points.length; k += 3) { const y = points[k + 1]; if (y < low || y > high) continue; const c = index(points[k], points[k + 2]); if (c >= 0 && covered[c]) tops[c] = Math.max(tops[c], y - n.floorY); }
    else covered.forEach((on, k) => { if (on) tops[k] = band[1]; });
  }
  for (const top of tops) grid.ceiling = Math.max(grid.ceiling, n.floorY + top);
  return grid;
}
export function occupancyAt(grid: Occupancy, x: number, z: number) {
  const i = Math.floor((x - grid.x0) / grid.cell), j = Math.floor((z - grid.z0) / grid.cell);
  return i >= 0 && j >= 0 && i < grid.cols && j < grid.rows ? grid.cells[j * grid.cols + i] : OUTSIDE;
}
const topAt = (grid: Occupancy, x: number, z: number) => {
  const i = Math.floor((x - grid.x0) / grid.cell), j = Math.floor((z - grid.z0) / grid.cell);
  return i >= 0 && j >= 0 && i < grid.cols && j < grid.rows ? grid.tops[j * grid.cols + i] : 0;
};
/** Free floor from (x, z) in direction `yaw` (0 = +z), keeping `margin` ahead of the body clear, at most `limit` metres. */
export function freeLength(grid: Occupancy, x: number, z: number, yaw: number, limit = 1.5, margin = 0.25, step = 0.05) {
  const dx = Math.sin(yaw), dz = Math.cos(yaw);
  for (let s = step; s <= limit + 1e-9; s += step) if (occupancyAt(grid, x + dx * (s + margin), z + dz * (s + margin)) !== FREE) return Math.max(0, s - step);
  return limit;
}
/**
 * First thing a view ray meets on its way down to the floor: furniture or a wall (a cell whose surface reaches the ray's
 * height there), or the floor point itself. Undefined when the ray never comes down to the floor.
 */
export function rayToFloor(grid: Occupancy, origin: Point, direction: Point): { x: number; z: number; blocked: boolean } | undefined {
  if (direction.y >= -1e-6 || origin.y <= grid.floorY) return;
  const ceiling = grid.ceiling, floorAt = (origin.y - grid.floorY) / -direction.y, step = grid.cell / 2;
  // Nothing in the grid is higher than `ceiling`: start where the ray comes down to it.
  for (let t = Math.max(0, (origin.y - ceiling) / -direction.y); t < floorAt; t += step) {
    const x = origin.x + direction.x * t, y = origin.y + direction.y * t, z = origin.z + direction.z * t;
    if (y - grid.floorY <= topAt(grid, x, z)) return { x, z, blocked: true };
  }
  return { x: origin.x + direction.x * floorAt, z: origin.z + direction.z * floorAt, blocked: false };
}
/** Whether furniture or a wall stands between `from` (the camera) and `to` (a point on the floor), ignoring the last `near` metres. */
export function sightBlocked(grid: Occupancy, from: Point, to: Point, near = 0.15) {
  const dx = to.x - from.x, dy = to.y - from.y, dz = to.z - from.z, length = Math.hypot(dx, dy, dz), step = grid.cell / 2;
  for (let s = step; s < length - near; s += step) {
    const x = from.x + dx * s / length, y = from.y + dy * s / length, z = from.z + dz * s / length;
    if (y - grid.floorY <= topAt(grid, x, z)) return true;
  }
  return false;
}
