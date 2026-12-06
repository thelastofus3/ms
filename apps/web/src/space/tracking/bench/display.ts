import { PeopleFusion, type CameraObservation } from "../fusion";
import { PoseInterpolator, type DisplayMode } from "../interpolation";
import type { WorldPerson } from "../types";
import type { Reported } from "./metrics";

/** One analysed camera frame: taken at `shot`, its result usable from `ready` (seconds into the scenario). */
export type Finished = { camera: number; shot: number; ready: number; observation: CameraObservation };
export type DisplayRates = {
  mode: DisplayMode | "chase";
  /** Analysed frames per second, per camera. */
  cameraHz: number[];
  /** New combined positions per second while someone is shown (the room viewer re-fuses on every camera result). */
  fixHz: number;
  /** Frames drawn per second in this emulation. */
  renderHz: number;
  /** Per shown person: drawn frames per second in which the marker moved by more than 2 mm (0.12 m/s at 60 Hz). */
  displayHz: number;
  /** While someone walks: spread of the marker's per-frame step over its mean (0 = glides evenly, about 1 = stop-and-go).
   * Snaps (a step over 0.25 m in one frame: a marker re-placed, not moving) are counted apart. */
  stepCv?: number; snaps: number;
  /** Mean age of the newest measurement behind a drawn frame, plus the interpolation delay: capture to screen, without exposure. */
  displayLagMs: number;
};
const spread = (values: number[]) => { const mean = values.reduce((a, b) => a + b, 0) / values.length; return mean > 0 ? Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / values.length) / mean : NaN; };
const RENDER_HZ = 60, MOVED = 2e-3;

/**
 * Emulates the room viewer: every finished camera result is fused at once (as for cameras in this browser) and handed
 * to the renderer, which draws `RENDER_HZ` frames a second. "chase" is the renderer before interpolation: the marker eased
 * towards each new fix (1 − e^(−12 dt)) and then waited. Returns what was on screen at each `judge` time and the rates.
 */
export function drawRoom(finished: Finished[], cameras: number, mode: DisplayMode | "chase", duration: number, base: number, judge: number[], walking: (t: number) => boolean = () => false): { judged: Reported[][]; rates: DisplayRates } {
  const events = [...finished].sort((a, b) => a.ready - b.ready), fusion = new PeopleFusion(), interpolator = new PoseInterpolator(mode === "chase" ? "off" : mode);
  const current: (Finished | undefined)[] = Array.from({ length: cameras }, () => undefined), drawn = new Map<string, { x: number; z: number }>();
  let next = 0, people: WorldPerson[] = [], fixes = 0, fixTime = 0, moved = 0, shownTime = 0, lag = 0, lagFrames = 0;
  const steps: number[] = []; let snaps = 0;
  const frames = Math.floor(duration * RENDER_HZ), judgedAt = new Map(judge.map((t, i) => [Math.min(frames, Math.floor(t * RENDER_HZ + 1e-6)), i])), judged: Reported[][] = judge.map(() => []);
  for (let f = 0; f <= frames; f++) {
    const T = f / RENDER_HZ, now = base + Math.round(T * 1000);
    while (next < events.length && events[next].ready <= T) {
      const done = events[next++], at = base + Math.round(done.ready * 1000); current[done.camera] = done;
      people = fusion.update(current.flatMap(d => d && d.observation.expiresAt > at ? [d.observation] : []), at);
      interpolator.push(people, at);
      if (people.length) fixes++;
    }
    const visible = people.filter(p => p.expiresAt > now), seen = new Set(visible.map(p => p.id));
    for (const id of [...drawn.keys()]) if (!seen.has(id)) drawn.delete(id);
    const output: Reported[] = [];
    for (const person of visible) {
      const target = interpolator.sample(person.id, now) ?? person.position, before = drawn.get(person.id);
      const position = mode === "chase" && before ? { x: before.x + (target.x - before.x) * (1 - Math.exp(-12 / RENDER_HZ)), z: before.z + (target.z - before.z) * (1 - Math.exp(-12 / RENDER_HZ)) } : { x: target.x, z: target.z };
      if (before) { const step = Math.hypot(position.x - before.x, position.z - before.z); shownTime += 1 / RENDER_HZ; if (step > MOVED) moved++; if (step > 0.25) snaps++; else if (walking(T)) steps.push(step); }
      drawn.set(person.id, position); output.push({ id: person.id, x: position.x, z: position.z, method: person.positionMethod });
    }
    if (visible.length) {
      fixTime += 1 / RENDER_HZ;
      const newest = Math.max(...current.flatMap(d => d ? [d.shot] : [])), delay = mode === "interpolate" ? visible.reduce((sum, p) => sum + interpolator.delay(p.id), 0) / visible.length : 0;
      if (Number.isFinite(newest)) { lag += (T - newest) * 1000 + delay; lagFrames++; }
    }
    const index = judgedAt.get(f); if (index !== undefined) judged[index] = output;
  }
  const cameraHz = Array.from({ length: cameras }, (_, c) => finished.filter(d => d.camera === c).length / Math.max(1e-9, duration));
  return { judged, rates: { mode, cameraHz, fixHz: fixTime ? fixes / fixTime : 0, renderHz: RENDER_HZ, displayHz: shownTime ? moved / shownTime : 0, displayLagMs: lagFrames ? lag / lagFrames : NaN, stepCv: steps.length > 10 ? spread(steps) : undefined, snaps } };
}
