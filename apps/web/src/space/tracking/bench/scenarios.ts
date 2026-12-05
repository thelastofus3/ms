import type { Navigation } from "../../types";
import { insideBoundary } from "../geometry";

/** Where a simulated person is at a moment: floor position, facing (radians, 0 = +z), speed and what the body does. */
export type ActorState = { x: number; z: number; heading: number; speed: number; mode: "stand" | "walk" | "sit";
  /** Just teleported or turned around: accuracy is not judged until the trackers had a moment to settle. */
  settling?: boolean;
  /** Index of the standing spot, for per-spot bias and jitter. */
  spot?: number };
export type Actor = (t: number) => ActorState | null;
export type Scenario = { name: string; duration: number; actors: Actor[] };
type P = { x: number; z: number };

const edgeDistance = (p: P, boundary: [number, number][]) => {
  let best = Infinity;
  for (let i = 0, j = boundary.length - 1; i < boundary.length; j = i++) {
    const [ax, az] = boundary[j], [bx, bz] = boundary[i], dx = bx - ax, dz = bz - az, squared = dx * dx + dz * dz;
    const t = squared > 0 ? Math.min(1, Math.max(0, ((p.x - ax) * dx + (p.z - az) * dz) / squared)) : 0;
    best = Math.min(best, Math.hypot(p.x - ax - t * dx, p.z - az - t * dz));
  }
  return best;
};
/** Spots spread over the walking area, at least `margin` from its edge; the same ones every run. */
export function standingSpots(navigation: Navigation, count: number, margin = 0.35, free: (p: P) => boolean = () => true): P[] {
  const xs = navigation.boundary.map(p => p[0]), zs = navigation.boundary.map(p => p[1]);
  const [x0, x1, z0, z1] = [Math.min(...xs), Math.max(...xs), Math.min(...zs), Math.max(...zs)];
  const candidates: P[] = [];
  for (let x = x0; x <= x1; x += 0.1) for (let z = z0; z <= z1; z += 0.1) { const p = { x, z }; if (insideBoundary(p, navigation.boundary) && edgeDistance(p, navigation.boundary) >= margin && free(p)) candidates.push(p); }
  if (!candidates.length) return [];
  // Farthest-point sampling from the most central candidate.
  const centre = candidates.reduce((a, b) => edgeDistance(b, navigation.boundary) > edgeDistance(a, navigation.boundary) ? b : a);
  const chosen: P[] = [centre];
  while (chosen.length < Math.min(count, candidates.length)) chosen.push(candidates.reduce((a, b) => Math.min(...chosen.map(c => Math.hypot(b.x - c.x, b.z - c.z))) > Math.min(...chosen.map(c => Math.hypot(a.x - c.x, a.z - c.z))) ? b : a));
  return chosen;
}
/**
 * A walk across the free floor: from spot to the farthest spot reachable in a straight free line, a few times, then the
 * same way back. Long straight legs and turns only at their ends, like someone pacing a room.
 */
export function patrol(navigation: Navigation, spots: P[], free: (p: P) => boolean = () => true, legs = 4): P[] {
  const clear = (a: P, b: P) => Array.from({ length: 31 }, (_, i) => ({ x: a.x + (b.x - a.x) * i / 30, z: a.z + (b.z - a.z) * i / 30 })).every(p => insideBoundary(p, navigation.boundary) && edgeDistance(p, navigation.boundary) >= 0.2 && free(p));
  const far = (a: P) => spots.filter(b => b !== a && clear(a, b)).sort((p, q) => Math.hypot(q.x - a.x, q.z - a.z) - Math.hypot(p.x - a.x, p.z - a.z));
  // Start at the spot with the longest free leg.
  const start = spots.reduce((best, a) => { const b = far(a)[0], d = b ? Math.hypot(b.x - a.x, b.z - a.z) : 0; return d > best.d ? { a, d } : best; }, { a: spots[0], d: 0 }).a;
  const chain = [start];
  while (chain.length <= legs) {
    const here = chain[chain.length - 1], next = far(here).find(b => !chain.includes(b) && Math.hypot(b.x - here.x, b.z - here.z) >= 1);
    if (!next) break;
    chain.push(next);
  }
  return [...chain, ...chain.slice(1, -1).reverse()];
}
function polyline(path: P[], speed: number, reverse: boolean, offset: number): Actor {
  const points = reverse ? [...path].reverse() : path, legs = points.map((p, i) => { const q = points[(i + 1) % points.length]; return { p, q, length: Math.hypot(q.x - p.x, q.z - p.z) }; });
  const total = legs.reduce((s, l) => s + l.length, 0);
  return t => {
    let d = ((t * speed + offset * total) % total + total) % total;
    for (const leg of legs) {
      if (d <= leg.length) { const k = d / leg.length; return { x: leg.p.x + (leg.q.x - leg.p.x) * k, z: leg.p.z + (leg.q.z - leg.p.z) * k, heading: Math.atan2(leg.q.x - leg.p.x, leg.q.z - leg.p.z), speed, mode: "walk", settling: t < 1.5 }; }
      d -= leg.length;
    }
    return null;
  };
}
const HOLD = 4, SETTLE = 1.4, PACE = 0.8;
/** One person walking from spot to spot and standing still at each for HOLD seconds, facing a different way each time. */
function tour(spots: P[], mode: "stand" | "sit"): { actor: Actor; duration: number } {
  const legs: { from: P; to: P; start: number; walk: number }[] = [];
  let time = 0;
  spots.forEach((to, i) => { const from = spots[Math.max(0, i - 1)], walk = i ? Math.hypot(to.x - from.x, to.z - from.z) / PACE : 0; legs.push({ from, to, start: time, walk }); time += walk + HOLD; });
  return { duration: time, actor: t => {
    const i = legs.findIndex((leg, k) => t >= leg.start && (k === legs.length - 1 || t < legs[k + 1].start)); if (i < 0 || t > time) return null;
    const leg = legs[i], local = t - leg.start, heading = Math.atan2(leg.to.x - leg.from.x, leg.to.z - leg.from.z);
    if (local < leg.walk) { const k = local / leg.walk; return { x: leg.from.x + (leg.to.x - leg.from.x) * k, z: leg.from.z + (leg.to.z - leg.from.z) * k, heading, speed: PACE, mode: "walk", settling: true }; }
    const still = local - leg.walk;
    return { ...leg.to, heading: i * 2.1 + (mode === "sit" ? 1 : 0), speed: 0, mode, settling: still < SETTLE, spot: i };
  } };
}

/** `free`: no furniture at this floor spot (the walking area of a scan may include a bed). */
export function scenarios(navigation: Navigation, free: (p: P) => boolean = () => true): Scenario[] {
  const spots = standingSpots(navigation, 8, 0.35, free), path = patrol(navigation, standingSpots(navigation, 16, 0.35, free), free), stand = tour(spots, "stand"), sit = tour(spots.slice(0, 5), "sit");
  return [
    { name: "stand", duration: stand.duration, actors: [stand.actor] },
    { name: "walk", duration: 24, actors: [polyline(path, 0.9, false, 0)] },
    { name: "two-cross", duration: 24, actors: [polyline(path, 0.8, false, 0), polyline(path, 0.8, true, 0.5)] },
    { name: "sit", duration: sit.duration, actors: [sit.actor] },
  ];
}
