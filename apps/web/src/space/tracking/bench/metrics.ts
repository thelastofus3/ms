import type { ActorState } from "./scenarios";

/** What a tracker or the fusion reported at one moment. */
export type Reported = { id: string; x: number; z: number; method?: string; held?: boolean; vx?: number; vz?: number };
/** Per camera, per true person: whether the head and the feet fall inside the image (occlusion by furniture is not known). */
export type InView = { head: boolean; feet: boolean };
export type Frame = { t: number; truth: (ActorState & { actor: number; view?: Record<string, InView> })[]; outputs: Record<string, Reported[]>;
  /** Per camera: what the detector and positioning said about this frame before tracking. */
  raw?: Record<string, { truth?: { x: number; z: number; mode: string }[]; feet?: (number[] | null)[][]; torso?: ({ x: number; z: number; reason?: string } | null)[]; hips?: number[][]; poses: number; boxes: number; located: { x: number; z: number; method?: string; uncertainty?: number; source?: string }[]; reasons: string[] }> };
export type Summary = {
  frames: number;
  /** Person-frames judged (not settling). */
  judged: number;
  /** Share of judged person-frames with a reported position within the match radius. */
  found: number;
  meanError: number; medianError: number; p90Error: number;
  /** Standing only: distance of the average reported position from the truth (systematic error), metres. */
  bias?: number;
  /** Standing only: spread of reported positions around their own average (wobble), metres. */
  jitter?: number;
  /** Walking only: error along the walking direction as shown (detection time included), negative = behind the person. */
  lag?: number;
  /** Share of judged person-frames measured in this very frame (not a held position). */
  fresh: number;
  /** Share of judged person-frames with nothing within 1 m: missed or placed grossly wrong. */
  gross: number;
  /** Reported people with no true person nearby, per frame. */
  extra: number;
  /** Times a true person's reported id changed. */
  idSwitches: number;
  /** Share of matched reports placed by the feet on the floor. */
  floorShare: number;
};
const MATCH = 1.5;
const quantile = (values: number[], q: number) => { if (!values.length) return NaN; const s = [...values].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(q * s.length))]; };
const mean = (values: number[]) => values.length ? values.reduce((a, b) => a + b, 0) / values.length : NaN;

/** Pairs truths and reports with the smallest total distance (few people: exhaustive). */
export function match(truth: { x: number; z: number }[], reported: { x: number; z: number }[]): (number | -1)[] {
  let best: (number | -1)[] = truth.map(() => -1), bestCost = Infinity;
  const used = new Set<number>(), current: (number | -1)[] = [];
  const walk = (i: number, cost: number) => {
    if (cost >= bestCost) return;
    if (i === truth.length) { bestCost = cost; best = [...current]; return; }
    for (let j = 0; j < reported.length; j++) {
      const d = Math.hypot(truth[i].x - reported[j].x, truth[i].z - reported[j].z);
      if (used.has(j) || d > MATCH) continue;
      used.add(j); current.push(j); walk(i + 1, cost + d); current.pop(); used.delete(j);
    }
    current.push(-1); walk(i + 1, cost + MATCH * 1.01); current.pop();
  };
  walk(0, 0);
  return best;
}

export function summarize(frames: Frame[], output: string): Summary {
  const errors: number[] = [], along: number[] = [], spots = new Map<string, { truth: { x: number; z: number }; seen: { x: number; z: number }[] }>();
  let judged = 0, found = 0, extra = 0, switches = 0, floor = 0, matched = 0, fresh = 0, gross = 0;
  const lastId = new Map<number, string>();
  for (const frame of frames) {
    const reported = frame.outputs[output] ?? [], pairs = match(frame.truth, reported);
    extra += reported.filter((_, j) => !pairs.includes(j)).length;
    frame.truth.forEach((truth, i) => {
      const j = pairs[i], report = j >= 0 ? reported[j] : undefined;
      if (report) {
        const previous = lastId.get(truth.actor);
        if (previous !== undefined && previous !== report.id) switches++;
        lastId.set(truth.actor, report.id);
      }
      const views = truth.view && (output === "fused" ? Object.values(truth.view) : truth.view[output] ? [truth.view[output]] : undefined);
      // Nobody can be found outside every camera's picture.
      if (truth.settling || views && !views.some(v => v.head || v.feet)) return;
      judged++;
      if (!reported.some(p => Math.hypot(p.x - truth.x, p.z - truth.z) <= 1)) gross++;
      if (!report) return;
      if (!report.held) fresh++;
      found++; matched++; if (report.method === "floor") floor++;
      const dx = report.x - truth.x, dz = report.z - truth.z; errors.push(Math.hypot(dx, dz));
      if (truth.mode === "walk") along.push(dx * Math.sin(truth.heading) + dz * Math.cos(truth.heading));
      if (truth.spot !== undefined) { const key = `${truth.actor}:${truth.spot}`, spot = spots.get(key) ?? { truth, seen: [] }; spot.seen.push(report); spots.set(key, spot); }
    });
  }
  const standing = [...spots.values()].filter(spot => spot.seen.length >= 3).map(spot => {
    const mx = mean(spot.seen.map(p => p.x)), mz = mean(spot.seen.map(p => p.z));
    return { bias: Math.hypot(mx - spot.truth.x, mz - spot.truth.z), jitter: Math.sqrt(mean(spot.seen.map(p => (p.x - mx) ** 2 + (p.z - mz) ** 2))) };
  });
  return {
    frames: frames.length, judged, found: judged ? found / judged : NaN,
    meanError: mean(errors), medianError: quantile(errors, 0.5), p90Error: quantile(errors, 0.9),
    bias: standing.length ? mean(standing.map(s => s.bias)) : undefined, jitter: standing.length ? mean(standing.map(s => s.jitter)) : undefined,
    lag: along.length ? mean(along) : undefined,
    fresh: judged ? fresh / judged : NaN, gross: judged ? gross / judged : NaN,
    extra: frames.length ? extra / frames.length : 0, idSwitches: switches, floorShare: matched ? floor / matched : NaN,
  };
}
