import { Quaternion, Vector3 } from "three";
import { locomotionPose, type RigData } from "./rig";
import { seatedPose } from "./retarget";

/**
 * Procedural animations for test avatars, made on the gaussian-rig (SMPL-24) skeleton: pure functions of time, no motion
 * capture. Angles are T-pose relative axis-angles (as `locomotionPose`): y up, the avatar faces +z, x is its left; −x on a
 * hip swings the leg forward, +x on a knee bends it, z on a shoulder lowers/raises the arm. The rig has no finger bones.
 */
export type ClipName = "idle" | "walk-in-place" | "walk-path" | "sit" | "wave" | "look-around" | "turn";
export const CLIPS: { name: ClipName; label: string }[] = [
  { name: "idle", label: "Idle" }, { name: "walk-in-place", label: "Walk in place" }, { name: "walk-path", label: "Walk back and forth" },
  { name: "sit", label: "Sit" }, { name: "wave", label: "Wave" }, { name: "look-around", label: "Look around" }, { name: "turn", label: "Turn in place" },
];
export const clipLabel = (name: ClipName) => CLIPS.find(clip => clip.name === name)?.label ?? name;
/** `length`: metres walked before turning back (walk-path); `turn`: the path's direction relative to the avatar's facing. */
export type ClipParams = { length?: number; turn?: number };
/** Joint angles plus root motion in the clip's own frame (starts at the origin, facing +z, at time 0 without a `turn`). */
export type ClipFrame = { angles: number[][]; yaw: number; x: number; z: number };

const TAU = 2 * Math.PI, WALK_SPEED = 0.8, TURN_SECONDS = 1, STEP_SECONDS = 1.1;
const walkTiming = (length: number) => { const walk = length / WALK_SPEED, period = 2 * walk + 2 * TURN_SECONDS; return { walk, period, cycles: Math.max(1, Math.round(period / STEP_SECONDS)) }; };
export function clipPeriod(name: ClipName, params: ClipParams = {}): number {
  return name === "idle" ? 8 : name === "walk-in-place" ? STEP_SECONDS : name === "walk-path" ? walkTiming(Math.max(0, params.length ?? 0)).period : name === "sit" ? 8 : name === "wave" ? 1.2 : name === "look-around" ? 6 : 5;
}
const smooth = (t: number) => { const c = Math.min(1, Math.max(0, t)); return c * c * (3 - 2 * c); };
export const quaternion = (axis: number[]) => { const v = new Vector3().fromArray(axis), angle = v.length(); return angle > 1e-9 ? new Quaternion().setFromAxisAngle(v.divideScalar(angle), angle) : new Quaternion(); };
export const axisAngle = (q: Quaternion) => {
  const sign = q.w < 0 ? -1 : 1, w = Math.min(1, Math.abs(q.w)), angle = 2 * Math.acos(w), s = Math.sqrt(1 - w * w);
  return s < 1e-8 ? [0, 0, 0] : [sign * q.x / s * angle, sign * q.y / s * angle, sign * q.z / s * angle];
};
const seated = new WeakMap<RigData, (number[] | null)[] | undefined>();

export function clipFrame(rig: RigData, name: ClipName, seconds: number, params: ClipParams = {}): ClipFrame {
  const period = clipPeriod(name, params), t = ((seconds % period) + period) % period, phase = t / period;
  let yaw = 0, x = 0, z = 0, pose: number[][];
  if (name === "walk-in-place") pose = locomotionPose(rig, TAU * phase, 0.85);
  else if (name === "walk-path") {
    const length = Math.max(0, params.length ?? 0), turn = params.turn ?? 0, { walk, cycles } = walkTiming(length);
    // Out, turn round (left), back, turn round again; steps keep one rhythm, smaller while turning on the spot.
    let along = 0, walking = 0;
    // Strides shorten over the last and first quarter second of each walk, into and out of the turn.
    const stride = (into: number) => smooth(Math.min(into, walk - into) / 0.25);
    if (t < walk) { along = length * t / walk; walking = stride(t); }
    else if (t < walk + TURN_SECONDS) { along = length; yaw = Math.PI * smooth((t - walk) / TURN_SECONDS); }
    else if (t < 2 * walk + TURN_SECONDS) { along = length * (1 - (t - walk - TURN_SECONDS) / walk); yaw = Math.PI; walking = stride(t - walk - TURN_SECONDS); }
    else { yaw = Math.PI + Math.PI * smooth((t - 2 * walk - TURN_SECONDS) / TURN_SECONDS); }
    pose = locomotionPose(rig, TAU * cycles * phase, 0.35 + 0.65 * walking);
    yaw = (yaw + turn) % TAU; x = along * Math.sin(turn); z = along * Math.cos(turn);
  } else if (name === "turn") {
    yaw = TAU * phase;
    pose = locomotionPose(rig, TAU * 4 * phase, 0.35);
  } else pose = locomotionPose(rig, 0, 0);
  const index = (joint: string) => rig.names.indexOf(joint);
  const set = (joint: string, angles: number[]) => { const i = index(joint); if (i >= 0) pose[i] = angles; };
  // Adds a rotation in the parent's frame, before the joint's own (premultiplied), so it composes with the base pose.
  const turnJoint = (joint: string, axis: number[]) => { const i = index(joint); if (i >= 0) pose[i] = axisAngle(quaternion(axis).multiply(quaternion(pose[i]))); };
  const breath = Math.sin(TAU * t / 4);
  turnJoint("spine3", [0.02 * breath, 0, 0]);
  if (name === "idle") {
    // Breathing, a slow weight shift from one leg to the other (the hips keep the legs vertical), a glance aside.
    const shift = Math.sin(TAU * phase);
    set("pelvis", [0, 0, 0.035 * shift]);
    turnJoint("left_hip", [0, 0, -0.035 * shift]); turnJoint("right_hip", [0, 0, -0.035 * shift]);
    turnJoint("spine1", [0, 0, -0.05 * shift]);
    turnJoint("head", [0.03 * breath, 0.15 * Math.sin(TAU * phase + 1), 0]);
    turnJoint("left_shoulder", [0.04 * breath, 0, 0]); turnJoint("right_shoulder", [-0.04 * breath, 0, 0]);
  } else if (name === "walk-in-place") {
    turnJoint("spine2", [0.03, 0, 0]);
  } else if (name === "sit") {
    // Legs of a seated person (the renderer lowers the body until the feet reach the floor), forearms on the thighs.
    let legs = seated.get(rig);
    if (!seated.has(rig)) { legs = seatedPose(rig); seated.set(rig, legs); }
    legs?.forEach((angles, i) => { if (angles) pose[i] = [...angles]; });
    turnJoint("spine1", [0.12, 0, 0]);
    turnJoint("left_shoulder", [-0.35, 0, 0]); turnJoint("right_shoulder", [-0.35, 0, 0]);
    set("left_elbow", [0, -1.1, 0]); set("right_elbow", [0, 1.1, 0]);
    turnJoint("head", [0.04 * breath, 0.3 * Math.sin(TAU * phase), 0]);
  } else if (name === "wave") {
    // Right upper arm out and up, forearm upright, swinging side to side twice per cycle.
    const swing = Math.sin(2 * TAU * phase);
    set("right_shoulder", axisAngle(quaternion([0, 0.35, 0]).multiply(quaternion([0, 0, -0.5]))));
    set("right_elbow", [0, 0, -(1.3 + 0.35 * swing)]);
    set("right_wrist", [0, 0, -0.2 * swing]);
    turnJoint("spine3", [0, -0.08, 0.04]);
    turnJoint("head", [0, -0.15, 0.05]);
  } else if (name === "look-around") {
    // Head leads, neck and chest follow, with a slight nod at each side.
    const look = Math.sin(TAU * phase);
    turnJoint("spine2", [0, 0.1 * look, 0]); turnJoint("spine3", [0, 0.2 * look, 0]);
    turnJoint("neck", [0, 0.25 * look, 0]); turnJoint("head", [0.08 * Math.sin(2 * TAU * phase), 0.65 * look, 0]);
  } else if (name === "turn") {
    turnJoint("head", [0, 0.2, 0]);
  }
  return { angles: pose, yaw, x, z };
}

/** Per-joint spherical blend of two poses: `w` 0 gives `a`, 1 gives `b`. */
export function blendPoses(a: number[][], b: number[][], w: number): number[][] {
  if (w <= 0) return a; if (w >= 1) return b;
  return a.map((angles, i) => axisAngle(quaternion(angles).slerp(quaternion(b[i] ?? [0, 0, 0]), w)));
}
export const wrapAngle = (angle: number) => Math.atan2(Math.sin(angle), Math.cos(angle));

/** Small deterministic random generator (mulberry32) for tests and reproducible schedules. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
/** Random loop: each pick is a different clip than the one before, played for a random time in [min, max] seconds. */
export function nextRandomClip(previous: ClipName | undefined, min: number, max: number, random: () => number, clips: ClipName[] = CLIPS.map(clip => clip.name)): { clip: ClipName; duration: number } {
  const choices = clips.length > 1 ? clips.filter(clip => clip !== previous) : clips;
  const low = Math.max(0.5, Math.min(min, max)), high = Math.max(low, Math.max(min, max));
  return { clip: choices[Math.min(choices.length - 1, Math.floor(random() * choices.length))], duration: low + (high - low) * random() };
}

export type PlayerSettings = { clip: ClipName; random: boolean; min: number; max: number };
export type PlayerFrame = { angles: number[][]; x: number; z: number; yaw: number; clip: ClipName };
/** Where a walk may go from (x, z) for an avatar facing `yaw`: direction relative to the facing and metres free. */
export type RouteFinder = (x: number, z: number, yaw: number) => { turn: number; length: number };
type Playing = { clip: ClipName; params: ClipParams; started: number; until: number };

/** Fastest turn of the facing during a cross-fade, rad/s: a half turn takes about a second, not one blend time. */
export const BLEND_TURN_RATE = Math.PI / TURN_SECONDS;
/**
 * Plays clips on one avatar. Root motion is carried over: when a clip ends, the next starts where and facing the way the
 * last one left the avatar. Joints and facing cross-fade from what was last shown over `blend` seconds (twice that to and
 * from sitting, longer when the facing must turn far).
 */
export class ClipPlayer {
  private time = 0;
  private current!: Playing;
  private previous?: { angles: number[][]; yaw: number; since: number; blend: number };
  private last?: { angles: number[][]; yaw: number };
  constructor(private rig: RigData, private settings: PlayerSettings, private home: { x: number; z: number; yaw: number }, private options: { random?: () => number; route?: RouteFinder; blend?: number } = {}) {
    this.start(settings.clip, settings.random ? this.duration() : Infinity, false);
  }
  private get blend() { return this.options.blend ?? 0.3; }
  private duration() { const { min, max } = this.settings; return nextRandomClip(undefined, min, max, this.options.random ?? Math.random).duration; }
  private params(clip: ClipName): ClipParams {
    if (clip !== "walk-path") return {};
    const route = this.options.route?.(this.home.x, this.home.z, this.home.yaw) ?? { turn: 0, length: 1.2 };
    return { turn: route.turn, length: Math.max(0, Math.min(1.5, route.length)) };
  }
  private root(playing: Playing) {
    const frame = clipFrame(this.rig, playing.clip, this.time - playing.started, playing.params), c = Math.cos(this.home.yaw), s = Math.sin(this.home.yaw);
    return { frame, x: this.home.x + frame.x * c + frame.z * s, z: this.home.z - frame.x * s + frame.z * c, yaw: this.home.yaw + frame.yaw };
  }
  private start(clip: ClipName, duration: number, blend = true) {
    const leaving = blend && this.current ? this.current.clip : undefined;
    if (leaving) { const now = this.root(this.current); this.home = { x: now.x, z: now.z, yaw: wrapAngle(now.yaw) }; }
    this.current = { clip, params: {}, started: this.time, until: this.time + duration };
    this.current.params = this.params(clip);
    if (leaving && this.last) {
      // From the pose on screen, also when a cross-fade is interrupted. Sitting down or getting up moves the legs a long
      // way (twice the blend time); a walk that sets off the other way turns at most BLEND_TURN_RATE.
      const turn = Math.abs(wrapAngle(this.root(this.current).yaw - this.last.yaw));
      this.previous = { ...this.last, since: this.time, blend: Math.max(this.blend * ([clip, leaving].includes("sit") ? 2 : 1), turn / BLEND_TURN_RATE) };
    }
  }
  /** Moves the avatar (keeps the clip running from its new place). */
  place(x: number, z: number, yaw: number) { this.home = { x, z, yaw }; this.current.started = this.time; this.current.params = this.params(this.current.clip); this.previous = undefined; }
  configure(settings: PlayerSettings) {
    const before = this.settings; this.settings = settings;
    // Without the random loop the menu's clip is what plays, also after the loop had moved on to another one.
    if (settings.clip !== before.clip || !settings.random && this.current.clip !== settings.clip) this.start(settings.clip, settings.random ? this.duration() : Infinity);
    else if (settings.random !== before.random) this.current.until = settings.random ? this.time + this.duration() : Infinity;
    else if (settings.random && (settings.min !== before.min || settings.max !== before.max)) this.current.until = Math.min(this.current.until, this.time + Math.max(settings.min, settings.max));
  }
  get clip() { return this.current.clip; }
  update(elapsed: number): PlayerFrame {
    this.time += Math.max(0, elapsed);
    if (this.time >= this.current.until) { const next = nextRandomClip(this.current.clip, this.settings.min, this.settings.max, this.options.random ?? Math.random); this.start(next.clip, next.duration); }
    const now = this.root(this.current), from = this.previous;
    const w = from ? smooth((this.time - from.since) / from.blend) : 1;
    if (w >= 1) this.previous = undefined;
    const angles = from ? blendPoses(from.angles, now.frame.angles, w) : now.frame.angles, yaw = from ? from.yaw + wrapAngle(now.yaw - from.yaw) * w : now.yaw;
    this.last = { angles, yaw };
    return { angles, x: now.x, z: now.z, yaw, clip: this.current.clip };
  }
}
