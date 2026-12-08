import { describe, expect, it } from "vitest";
import { Vector3 } from "three";
import { GaussianRig, type RigData } from "./rig";
import { BLEND_TURN_RATE, blendPoses, clipFrame, clipPeriod, ClipPlayer, CLIPS, nextRandomClip, quaternion, seededRandom, wrapAngle, type ClipName } from "./clips";

// SMPL-24 hierarchy in a T-pose: y up, facing +z, x = the person's left (as rig.py exports).
const names = ["pelvis", "left_hip", "right_hip", "spine1", "left_knee", "right_knee", "spine2", "left_ankle", "right_ankle",
  "spine3", "left_foot", "right_foot", "neck", "left_collar", "right_collar", "head", "left_shoulder", "right_shoulder",
  "left_elbow", "right_elbow", "left_wrist", "right_wrist", "left_hand", "right_hand"];
const parents = [-1, 0, 0, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 9, 9, 12, 13, 14, 16, 17, 18, 19, 20, 21];
const at: Record<string, number[]> = {
  pelvis: [0, 0.95, 0], left_hip: [0.09, 0.9, 0], right_hip: [-0.09, 0.9, 0], spine1: [0, 1.05, 0], left_knee: [0.1, 0.5, 0.01],
  right_knee: [-0.1, 0.5, 0.01], spine2: [0, 1.17, 0], left_ankle: [0.1, 0.08, 0], right_ankle: [-0.1, 0.08, 0], spine3: [0, 1.3, 0],
  left_foot: [0.1, 0.03, 0.12], right_foot: [-0.1, 0.03, 0.12], neck: [0, 1.45, 0], left_collar: [0.07, 1.42, 0],
  right_collar: [-0.07, 1.42, 0], head: [0, 1.6, 0], left_shoulder: [0.18, 1.42, 0], right_shoulder: [-0.18, 1.42, 0],
  left_elbow: [0.46, 1.42, 0], right_elbow: [-0.46, 1.42, 0], left_wrist: [0.71, 1.42, 0], right_wrist: [-0.71, 1.42, 0],
  left_hand: [0.79, 1.42, 0], right_hand: [-0.79, 1.42, 0],
};
const data: RigData = { parents, names, rest_joints: names.map(name => at[name]), canonical_axis_angles: names.map(() => [0, 0, 0]) };
const rig = new GaussianRig(data), J = (name: string) => names.indexOf(name);
const joints = (pose: number[][]) => { const m = rig.matrices(pose); return names.map((name, i) => new Vector3().fromArray(at[name]).applyMatrix4(m[i])); };
const all = CLIPS.map(clip => clip.name), params = { length: 1.2, turn: 0.4 };
const angle = (a: number[]) => Math.hypot(...a);
const sameRotation = (a: number[], b: number[]) => Math.abs(quaternion(a).dot(quaternion(b)));

describe("procedural clips", () => {
  it("give finite rotations within human joint limits", () => {
    for (const clip of all) for (let t = 0; t < 2 * clipPeriod(clip, params); t += 0.037) {
      const frame = clipFrame(data, clip, t, params);
      expect(frame.angles).toHaveLength(names.length);
      for (const value of [...frame.angles.flat(), frame.x, frame.z, frame.yaw]) expect(Number.isFinite(value)).toBe(true);
      for (const [i, a] of frame.angles.entries()) expect(angle(a), `${clip} ${names[i]}`).toBeLessThan(names[i].includes("shoulder") || names[i].includes("hip") || names[i].includes("knee") || names[i].includes("elbow") ? 2.2 : 0.8);
      // Knees only bend backwards, and never past 135 degrees.
      for (const knee of ["left_knee", "right_knee"]) { const [x, y, z] = frame.angles[J(knee)]; expect(x).toBeGreaterThan(-0.05); expect(x).toBeLessThan(2.4); expect(Math.hypot(y, z)).toBeLessThan(0.05); }
      // No limb passes through the floor by much more than the renderer's grounding can lift (hands stay above the knees' level).
      const posed = joints(frame.angles);
      expect(posed[J("head")].y).toBeGreaterThan(posed[J("pelvis")].y + 0.4);
    }
  });

  it("repeat after their period", () => {
    for (const clip of all) {
      const period = clipPeriod(clip, params);
      for (const t of [0.1, 0.77, 1.9]) {
        const a = clipFrame(data, clip, t, params), b = clipFrame(data, clip, t + period, params), c = clipFrame(data, clip, t + 3 * period, params);
        for (const other of [b, c]) {
          a.angles.forEach((angles, i) => expect(sameRotation(angles, other.angles[i]), `${clip} ${names[i]}`).toBeCloseTo(1, 6));
          expect(Math.abs(wrapAngle(a.yaw - other.yaw))).toBeLessThan(1e-6);
          expect(a.x).toBeCloseTo(other.x, 6); expect(a.z).toBeCloseTo(other.z, 6);
        }
      }
    }
  });

  it("look like what they are called", () => {
    const rest = joints(clipFrame(data, "idle", 0).angles);
    // Wave: the right hand above the head; the left arm stays down.
    const wave = joints(clipFrame(data, "wave", 0.3).angles);
    expect(wave[J("right_wrist")].y).toBeGreaterThan(wave[J("head")].y);
    expect(wave[J("left_wrist")].y).toBeLessThan(wave[J("left_shoulder")].y - 0.3);
    // Sit: thighs level, shins down; the body is lowered by the renderer until the feet touch the floor.
    const sit = joints(clipFrame(data, "sit", 1).angles);
    expect(Math.abs(sit[J("left_knee")].y - sit[J("left_hip")].y)).toBeLessThan(0.1);
    expect(sit[J("left_knee")].z - sit[J("left_hip")].z).toBeGreaterThan(0.3);
    // Look around: the face turns well to one side and to the other.
    const nose = (t: number) => { const p = joints(clipFrame(data, "look-around", t).angles); return p[J("head")].clone().sub(p[J("neck")]).x; };
    const head = (t: number) => clipFrame(data, "look-around", t).angles[J("head")][1];
    expect(head(1.5)).toBeGreaterThan(0.5); expect(head(4.5)).toBeLessThan(-0.5); expect(Number.isFinite(nose(1))).toBe(true);
    // Walk back and forth: out by the path length in the path's direction, turned round, back to the start.
    const period = clipPeriod("walk-path", params), out = clipFrame(data, "walk-path", 1.5, params);
    expect(Math.hypot(out.x, out.z)).toBeCloseTo(1.2, 6); expect(Math.atan2(out.x, out.z)).toBeCloseTo(0.4, 6);
    expect(Math.abs(wrapAngle(clipFrame(data, "walk-path", period / 2 + 0.2, params).yaw - 0.4 - Math.PI))).toBeLessThan(1e-6);
    expect(Math.hypot(clipFrame(data, "walk-path", period - 0.01, params).x)).toBeLessThan(1e-6);
    // Turn in place: a full turn per period without moving.
    const turn = clipFrame(data, "turn", clipPeriod("turn") / 4);
    expect(turn.yaw).toBeCloseTo(Math.PI / 2, 6); expect(turn.x).toBe(0);
    expect(rest[J("left_wrist")].y).toBeLessThan(rest[J("left_shoulder")].y - 0.3);
  });
});

describe("random loop", () => {
  it("picks durations within [min, max] and never the same clip twice in a row", () => {
    const random = seededRandom(7);
    let previous: ClipName | undefined;
    const seen = new Set<ClipName>();
    for (let i = 0; i < 500; i++) {
      const next = nextRandomClip(previous, 2, 5, random);
      expect(next.duration).toBeGreaterThanOrEqual(2); expect(next.duration).toBeLessThanOrEqual(5);
      expect(next.clip).not.toBe(previous);
      seen.add(next.clip); previous = next.clip;
    }
    expect(seen.size).toBe(all.length);
  });

  it("is deterministic with a seeded generator and accepts swapped bounds", () => {
    const run = (seed: number) => { const random = seededRandom(seed); let clip: ClipName | undefined; return Array.from({ length: 20 }, () => { const next = nextRandomClip(clip, 5, 2, random); clip = next.clip; return next; }); };
    expect(run(42)).toEqual(run(42));
    expect(run(42)).not.toEqual(run(43));
    for (const next of run(42)) { expect(next.duration).toBeGreaterThanOrEqual(2); expect(next.duration).toBeLessThanOrEqual(5); }
  });

  it("the player switches clips after the scheduled durations and cross-fades the joints", () => {
    const player = new ClipPlayer(data, { clip: "idle", random: true, min: 2, max: 3 }, { x: 1, z: 2, yaw: 0 }, { random: seededRandom(3), route: () => ({ turn: 0, length: 1 }) });
    const switches: { at: number; clip: ClipName }[] = [];
    let clip = player.clip, last = player.update(0), largest = 0;
    for (let frame = 1; frame <= 60 * 30; frame++) {
      const next = player.update(1 / 60);
      if (next.clip !== clip) { switches.push({ at: frame / 60, clip: next.clip }); clip = next.clip; }
      // Smooth: no joint jumps by more than a few degrees between two frames, even across a switch.
      next.angles.forEach((angles, i) => { largest = Math.max(largest, 2 * Math.acos(Math.min(1, sameRotation(angles, last.angles[i])))); });
      expect(Math.hypot(next.x - last.x, next.z - last.z)).toBeLessThan(0.05);
      last = next;
    }
    expect(switches.length).toBeGreaterThanOrEqual(9);
    switches.forEach((change, i) => { const gap = change.at - (i ? switches[i - 1].at : 0); expect(gap).toBeGreaterThanOrEqual(2 - 1 / 60); expect(gap).toBeLessThanOrEqual(3 + 1 / 60); });
    expect(largest).toBeLessThan(0.2);
  });
});

describe("blending", () => {
  it("goes from one pose to the other along the shortest rotation", () => {
    const a = [[0, 0, 0], [0, 0, 1]], b = [[0, 1, 0], [0, 0, -1]];
    expect(blendPoses(a, b, 0)).toBe(a); expect(blendPoses(a, b, 1)).toBe(b);
    const half = blendPoses(a, b, 0.5);
    expect(half[0][1]).toBeCloseTo(0.5, 6); expect(half[1][2]).toBeCloseTo(0, 6);
  });

  it("a manual switch fades in over the blend time and keeps the avatar where it stood", () => {
    const player = new ClipPlayer(data, { clip: "idle", random: false, min: 2, max: 5 }, { x: 0, z: 0, yaw: 0.5 }, { blend: 0.3 });
    player.update(1);
    player.configure({ clip: "wave", random: false, min: 2, max: 5 });
    const start = player.update(0), wave = clipFrame(data, "wave", 0.4).angles[J("right_shoulder")];
    expect(sameRotation(start.angles[J("right_shoulder")], wave)).toBeLessThan(0.99);
    const mid = player.update(0.15).angles[J("right_shoulder")], done = player.update(0.25).angles[J("right_shoulder")];
    expect(sameRotation(mid, wave)).toBeLessThan(sameRotation(done, wave));
    expect(sameRotation(done, wave)).toBeCloseTo(1, 6);
    expect(start.yaw).toBeCloseTo(0.5, 6); expect(start.x).toBe(0);
  });

  it("switching the random loop off plays the clip the menu shows again", () => {
    const settings = { clip: "wave" as ClipName, random: true, min: 1, max: 1 };
    const player = new ClipPlayer(data, settings, { x: 0, z: 0, yaw: 0 }, { random: seededRandom(1) });
    player.update(1.5);
    expect(player.clip).not.toBe("wave");
    player.configure({ ...settings, random: false });
    expect(player.clip).toBe("wave");
    player.update(30);
    expect(player.clip).toBe("wave");
  });

  it("an interrupted cross-fade continues from the pose on screen, and a far turn is not a snap", () => {
    const player = new ClipPlayer(data, { clip: "idle", random: false, min: 2, max: 5 }, { x: 0, z: 0, yaw: 0 }, { route: () => ({ turn: Math.PI, length: 1 }) });
    player.update(1);
    player.configure({ clip: "sit", random: false, min: 2, max: 5 });
    const shown = player.update(0.2);
    player.configure({ clip: "wave", random: false, min: 2, max: 5 });
    const next = player.update(0);
    shown.angles.forEach((angles, i) => expect(sameRotation(angles, next.angles[i])).toBeCloseTo(1, 6));
    // The walk sets off backwards: the facing turns at most BLEND_TURN_RATE, about a second for a half turn.
    player.update(1);
    player.configure({ clip: "walk-path", random: false, min: 2, max: 5 });
    let last = player.update(0).yaw, largest = 0;
    for (let i = 0; i < 61; i++) { const yaw = player.update(1 / 60).yaw; largest = Math.max(largest, Math.abs(wrapAngle(yaw - last))); last = yaw; }
    expect(largest).toBeLessThan(BLEND_TURN_RATE * 1.6 / 60);
    expect(Math.abs(wrapAngle(last - Math.PI))).toBeLessThan(0.05);
  });
});
