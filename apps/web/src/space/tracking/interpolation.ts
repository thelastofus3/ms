import { COAST, Motion } from "./motion";

/**
 * How a person's marker moves between measurements (a new position arrives 2-7 times a second, the room is drawn 30-60):
 * - "off": jumps to each new fix (the renderer's own easing then chases it, stopping until the next one);
 * - "interpolate": drawn a little in the past, between the last two fixes (adds up to `MAX_DELAY_MS` of lag);
 * - "predict": the last fix carried forward by the person's velocity (the tracker's Kalman filter run on the fixes), never
 *   longer than about one frame interval nor beyond the tracker's coast limit; a new fix is blended in, or snapped to when
 *   it disagrees by more than `SNAP_METERS`.
 */
export type DisplayMode = "off" | "interpolate" | "predict";
export const DISPLAY_MODES: DisplayMode[] = ["off", "interpolate", "predict"];
/**
 * Tracking bench 2026-12-06 (same camera results replayed, compare.py score, lower is better): the old renderer easing
 * 2.840, "interpolate" 2.877 (+140 ms on screen), "predict" 2.821; walking lag about -0.40 m in all (it is the 0.27 s
 * analysis plus waiting for the frame, which prediction from the moment a fix arrives does not undo).
 */
export const DEFAULT_DISPLAY_MODE: DisplayMode = "predict";
export const MAX_DELAY_MS = 150;
/** A new fix this far from where the marker is drawn is a different place (fusion also calls 1 m "clearly moved"), not a
 * correction to ease into. At 0.5 m two cameras' disagreement on a walking person snapped the marker back and forth. */
export const SNAP_METERS = 1;
/** Time constant of easing a correction away, ms: the old renderer's 1/12 s. 120 ms scored worse on the bench. */
export const BLEND_MS = 83;
/** Prediction runs at most this many frame intervals past the last fix. */
const HORIZON_INTERVALS = 1.5;
/** Measurement error given to the Kalman filter for a fused fix, metres. */
const FIX_SIGMA = 0.12;

type Fix = { x: number; z: number; t: number };
type Track = { fixes: Fix[]; intervals: number[]; motion: Motion; offset: { x: number; z: number }; measuredAt?: number };
const median = (values: number[]) => { if (!values.length) return NaN; const s = [...values].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };

/** Per person: where to draw them at any moment from the fixes received so far. Times in ms, positions on the floor plan. */
export class PoseInterpolator {
  private tracks = new Map<string, Track>();
  constructor(public mode: DisplayMode = DEFAULT_DISPLAY_MODE) {}
  /**
   * The people shown now; returns how many got a new fix. `fresh` false means no camera measured anything new since the
   * last call (the same snapshot polled again): positions then stay as they are, only people who are gone are dropped.
   * A person whose `measuredAt` has not advanced is not a new fix either: with several cameras, one camera's frame
   * re-fuses everybody, also people only another camera sees.
   */
  push(people: { id: string; position: { x: number; z: number }; measuredAt?: number }[], now: number, fresh = true): number {
    const present = new Set(people.map(person => person.id));
    for (const id of this.tracks.keys()) if (!present.has(id)) this.tracks.delete(id);
    let updated = 0;
    for (const person of people) {
      const { x, z } = person.position; if (![x, z].every(Number.isFinite)) continue;
      const track = this.tracks.get(person.id), measuredAt = person.measuredAt;
      if (!track) { this.tracks.set(person.id, { fixes: [{ x, z, t: now }], intervals: [], motion: new Motion(x, z, FIX_SIGMA), offset: { x: 0, z: 0 }, measuredAt }); updated++; continue; }
      if (!fresh || measuredAt !== undefined && track.measuredAt !== undefined && measuredAt <= track.measuredAt) continue;
      track.measuredAt = measuredAt; updated++;
      const last = track.fixes[track.fixes.length - 1], gap = now - last.t;
      if (gap <= 0) { Object.assign(last, { x, z }); track.motion.reset(x, z, FIX_SIGMA); continue; }
      const shown = this.sample(person.id, now)!, jump = Math.hypot(x - shown.x, z - shown.z) > SNAP_METERS;
      track.intervals = [...track.intervals, gap].slice(-8);
      if (jump || gap > COAST * 1000) track.motion.reset(x, z, FIX_SIGMA);
      else { track.motion.predict(gap / 1000); track.motion.update(x, z, FIX_SIGMA); }
      // Prediction draws from the fix itself; what it showed until now fades into it instead of jumping.
      track.offset = jump ? { x: 0, z: 0 } : { x: shown.x - x, z: shown.z - z };
      track.fixes = [last, { x, z, t: now }];
    }
    return updated;
  }
  /** Median time between fixes of this person, ms. */
  interval(id: string): number { return median(this.tracks.get(id)?.intervals ?? []); }
  /** How far in the past "interpolate" draws, ms. */
  delay(id: string): number { const interval = this.interval(id); return Number.isFinite(interval) ? Math.min(MAX_DELAY_MS, interval) : 0; }
  sample(id: string, now: number): { x: number; z: number } | undefined {
    const track = this.tracks.get(id); if (!track) return undefined;
    const last = track.fixes[track.fixes.length - 1];
    if (this.mode === "off") return { x: last.x, z: last.z };
    if (this.mode === "interpolate") {
      const at = now - this.delay(id), previous = track.fixes.length > 1 ? track.fixes[0] : undefined;
      if (!previous || at >= last.t) return { x: last.x, z: last.z };
      if (at <= previous.t) return { x: previous.x, z: previous.z };
      const k = (at - previous.t) / (last.t - previous.t);
      return { x: previous.x + k * (last.x - previous.x), z: previous.z + k * (last.z - previous.z) };
    }
    const interval = this.interval(id), horizon = Math.min(COAST, Number.isFinite(interval) ? HORIZON_INTERVALS * interval / 1000 : 0);
    const dt = Math.min(Math.max(0, now - last.t) / 1000, horizon), fade = Math.exp(-Math.max(0, now - last.t) / BLEND_MS), { vx, vz } = track.motion;
    return { x: last.x + vx * dt + track.offset.x * fade, z: last.z + vz * dt + track.offset.z * fade };
  }
  ids(): string[] { return [...this.tracks.keys()]; }
  clear(): void { this.tracks.clear(); }
}

/** Events per second over the last `windowMs` (render frames, camera results, fixes). */
export class RateMeter {
  private times: number[] = [];
  private start?: number;
  constructor(private windowMs = 3000) {}
  tick(now: number): void { this.start ??= now; this.times.push(now); this.trim(now); }
  hz(now: number): number {
    this.trim(now);
    const span = this.start === undefined ? 0 : Math.min(this.windowMs, now - this.start);
    return span > 0 ? this.times.length / span * 1000 : 0;
  }
  reset(): void { this.times = []; this.start = undefined; }
  private trim(now: number) { while (this.times.length && now - this.times[0] > this.windowMs) this.times.shift(); }
}
