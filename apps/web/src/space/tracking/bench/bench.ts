// Tracking bench (dev only, tracking-bench.html): renders the photographic avatar into a real reconstructed room from the
// room's real webcam poses, runs the production detector worker, tracker and fusion on those frames and compares every
// reported position with where the avatar really stood. Driven by scripts/tracking-bench.mjs.
import * as THREE from "three";
import { SparkRenderer, SplatMesh } from "@sparkjsdev/spark";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { calibrationFromManifest, previewTransform } from "../../calibration";
import type { Navigation, RoomManifest } from "../../types";
import { fetchRigPackage, RiggedAvatar, type RigPackage } from "../../../gaussian/riggedAvatar";
import { GAIT_PHASE_PER_METRE, locomotionPose } from "../../../gaussian/rig";
import { bodyInRoom, seatedPose } from "../../../gaussian/retarget";
import { PersonTracker } from "../tracker";
import * as positioning from "../positioning";
const { locatePerson, measureHipHeight } = positioning;
// Diagnostics only; absent from older versions the bench is also run against.
const torsoPosition = (positioning as Partial<{ torsoPosition: typeof positioning.torsoPosition }>).torsoPosition ?? (() => undefined);
import { PeopleFusion, type CameraObservation } from "../fusion";
import type { CameraCalibration, DetectorInput, DetectorOutput } from "../types";
import { scenarios, type ActorState } from "./scenarios";
import { summarize, type Frame, type InView } from "./metrics";
import { drawRoom, type DisplayRates } from "./display";
import { DISPLAY_MODES, type DisplayMode } from "../interpolation";

type BenchCamera = CameraCalibration & { geometry: NonNullable<CameraCalibration["geometry"]> };
type Options = { latency?: number; data: string; avatar: string; scenario?: string; fps?: number; seconds?: number; save?: number[]; cameras?: string[]; perturb?: number;
  /** Judge what the room viewer draws in this mode (fusion on every camera result, markers moved every drawn frame) instead of the fusion at each judged moment. */
  display?: DisplayMode | "chase" };
const SCALE = 1.7; // undistorted render covers this much more than the output, so barrel distortion has pixels to pull in

/** One webcam: its own WebGL context, room copy and avatars, so the splat sort always matches its own view. */
class View {
  readonly canvas = document.createElement("canvas");
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera();
  private target: THREE.WebGLRenderTarget;
  private warp: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;
  private warpScene = new THREE.Scene();
  private ortho = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  readonly avatars: RiggedAvatar[] = [];
  readonly groups: THREE.Group[] = [];
  constructor(readonly calibration: BenchCamera) {
    const { imageWidth: w, imageHeight: h, geometry: g } = calibration, k = g.intrinsics;
    this.canvas.width = w; this.canvas.height = h;
    this.renderer = new THREE.WebGLRenderer({ canvas: this.canvas, antialias: false, preserveDrawingBuffer: true });
    this.renderer.setPixelRatio(1); this.renderer.setSize(w, h, false);
    this.scene.background = new THREE.Color("#101820");
    this.scene.add(new SparkRenderer({ renderer: this.renderer, accumExtSplats: true, covSplats: true, lodSplatCount: 1500000 }));
    const tw = Math.round(w * SCALE), th = Math.round(h * SCALE), near = 0.6, far = 100; // near: the scan has floaters right at the wall-mounted cameras
    this.target = new THREE.WebGLRenderTarget(tw, th, { minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter });
    // Pinhole with the camera's focal length on the larger target, principal point centred.
    this.camera.projectionMatrix.makePerspective(-tw / 2 / k.fx * near, tw / 2 / k.fx * near, th / 2 / k.fy * near, -th / 2 / k.fy * near, near, far);
    this.camera.projectionMatrixInverse.copy(this.camera.projectionMatrix).invert();
    this.camera.fov = THREE.MathUtils.radToDeg(2 * Math.atan(th / 2 / k.fy)); this.camera.aspect = tw / th; this.camera.near = near; this.camera.far = far;
    const r = g.worldFromCamera, column = (j: number) => new THREE.Vector3(r[j], r[3 + j], r[6 + j]);
    this.camera.matrix.makeBasis(column(0), column(1).negate(), column(2).negate()).setPosition(g.center.x, g.center.y, g.center.z);
    this.camera.matrix.decompose(this.camera.position, this.camera.quaternion, this.camera.scale); this.camera.updateMatrixWorld(true);
    this.scene.add(this.camera);
    // Output pixel → distorted normalised coordinates → undistort (Newton, as positioning.ts inverts it) → sample the pinhole render.
    this.warp = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.ShaderMaterial({
      uniforms: { source: { value: this.target.texture }, size: { value: new THREE.Vector2(w, h) }, target: { value: new THREE.Vector2(tw, th) }, k: { value: new THREE.Vector4(k.fx, k.fy, k.cx, k.cy) }, dist: { value: new THREE.Vector2(k.k1, k.k2) } },
      vertexShader: "varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }",
      fragmentShader: `uniform sampler2D source; uniform vec2 size, target, dist; uniform vec4 k; varying vec2 vUv;
        void main() {
          vec2 pixel = vec2(vUv.x, 1.0 - vUv.y) * size, d = (pixel - k.zw) / k.xy;
          float rd = length(d), r = rd;
          for (int i = 0; i < 20; i++) { float r2 = r * r, f = 1.0 + dist.x * r2 + dist.y * r2 * r2, df = 1.0 + 3.0 * dist.x * r2 + 5.0 * dist.y * r2 * r2; if (df < 0.1) { gl_FragColor = vec4(0.0); return; } r -= (r * f - rd) / df; }
          float r2 = r * r; if (abs(r * (1.0 + dist.x * r2 + dist.y * r2 * r2) - rd) > 1e-3) { gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0); return; }
          vec2 u = rd > 0.0 ? d * r / rd : d, p = target * 0.5 + u * k.xy;
          gl_FragColor = (p.x < 0.0 || p.y < 0.0 || p.x > target.x || p.y > target.y) ? vec4(0.0, 0.0, 0.0, 1.0) : texture2D(source, vec2(p.x / target.x, 1.0 - p.y / target.y));
        }`,
    }));
    this.warpScene.add(this.warp);
  }
  async load(room: ArrayBuffer, transform: THREE.Matrix4, rig: RigPackage, people: number) {
    const mesh = new SplatMesh({ fileBytes: room.slice(0), fileName: "room.spz", lod: true, extSplats: true, covSplats: true });
    await mesh.initialized;
    const root = new THREE.Group(); root.matrixAutoUpdate = false; root.matrix.copy(transform); root.add(mesh); this.scene.add(root);
    for (let i = 0; i < people; i++) {
      const avatar = await RiggedAvatar.create(rig), group = new THREE.Group(); group.add(avatar.mesh); group.visible = false;
      this.scene.add(group); this.avatars.push(avatar); this.groups.push(group);
    }
  }
  /** Several frames per shot: the splat sort for a new pose arrives a frame or two later. */
  async shoot(frames = 3): Promise<ImageBitmap> {
    for (let i = 0; i < frames; i++) {
      this.renderer.setRenderTarget(this.target); this.renderer.render(this.scene, this.camera);
      this.renderer.setRenderTarget(null); this.renderer.render(this.warpScene, this.ortho);
      await new Promise(requestAnimationFrame);
    }
    return createImageBitmap(this.canvas);
  }
}

class Detector {
  private worker = new Worker(new URL("../pose.worker.ts", import.meta.url), { type: "module" });
  private pending = new Map<number, (out: Extract<DetectorOutput, { type: "result" }>) => void>();
  private sequence = 0;
  /** MediaPipe wants small, strictly increasing video timestamps (performance.now()-like milliseconds). */
  private clock = 0;
  ready: Promise<void>;
  constructor() {
    this.ready = new Promise((resolve, reject) => {
      this.worker.onmessage = (event: MessageEvent<DetectorOutput>) => {
        const m = event.data;
        if (m.type === "ready") resolve(); else if (m.type === "error") reject(Error(m.message));
        else if (m.type === "result") { this.pending.get(m.id)?.(m); this.pending.delete(m.id); }
      };
    });
    const init: DetectorInput = { type: "init", wasmRoot: new URL("/tracking/wasm", location.origin).href, modelPath: new URL("/tracking/pose_landmarker_full.task", location.origin).href, personModelPath: new URL("/tracking/efficientdet_lite0.tflite", location.origin).href,
      boxPoseModelPath: new URL("/tracking/rtmpose-s-halpe26.onnx", location.origin).href };
    this.worker.postMessage(init);
  }
  /** Starts a new scenario's clock well after the last one, so the video-mode models see real frame spacing again. */
  private offset = 0;
  restart() { this.offset = this.clock + 5000; }
  detect(bitmap: ImageBitmap, timestamp: number, seconds: number) {
    const id = ++this.sequence;
    return new Promise<Extract<DetectorOutput, { type: "result" }>>(resolve => { this.pending.set(id, resolve); const frame: DetectorInput = { type: "frame", id, bitmap, timestamp, inferenceTimestamp: this.clock = Math.max(this.clock + 1, this.offset + Math.round(seconds * 1000)) }; this.worker.postMessage(frame, [bitmap]); });
  }
  dispose() { this.worker.terminate(); }
}

/** Whether a room point lands inside the camera image, by the same lens model positioning.ts inverts. */
function inImage(camera: BenchCamera, p: THREE.Vector3): boolean {
  const g = camera.geometry, r = g.worldFromCamera, d = [p.x - g.center.x, p.y - g.center.y, p.z - g.center.z];
  const c = [0, 1, 2].map(j => r[j] * d[0] + r[3 + j] * d[1] + r[6 + j] * d[2]);
  if (c[2] <= 0.1) return false;
  const x = c[0] / c[2], y = c[1] / c[2], r2 = x * x + y * y, k = g.intrinsics, f = 1 + k.k1 * r2 + k.k2 * r2 * r2;
  // Beyond the distortion curve's turning point the lens model folds back: treat as outside.
  if (1 + 3 * k.k1 * r2 + 5 * k.k2 * r2 * r2 <= 0.1) return false;
  const u = k.cx + k.fx * x * f, v = k.cy + k.fy * y * f;
  return u >= 0 && v >= 0 && u < camera.imageWidth && v < camera.imageHeight;
}

/** Rotates a camera's pose by `degrees` about a random axis: what a slightly wrong automatic alignment looks like. */
function perturb(camera: BenchCamera, degrees: number, seed: number): BenchCamera {
  if (!degrees) return camera;
  const axis = new THREE.Vector3(Math.sin(seed * 12.9), Math.cos(seed * 78.2), Math.sin(seed * 37.7)).normalize();
  const turn = new THREE.Matrix3().setFromMatrix4(new THREE.Matrix4().makeRotationAxis(axis, THREE.MathUtils.degToRad(degrees)));
  const r = new THREE.Matrix3().fromArray(camera.geometry.worldFromCamera).transpose(), rotated = turn.multiply(r).transpose().toArray();
  return { ...camera, geometry: { ...camera.geometry, worldFromCamera: rotated } };
}

export async function run(options: Options) {
  const manifest = await (await fetch(`${options.data}/room/manifest.json`)).json() as RoomManifest;
  const navigation = manifest.navigation as Navigation;
  const cameras = (await (await fetch(`${options.data}/cameras.json`)).json() as BenchCamera[]).filter(c => !options.cameras || options.cameras.includes(c.name));
  const transform = previewTransform(calibrationFromManifest(manifest), manifest);
  const [room, rig] = await Promise.all([fetch(`${options.data}/room/room.spz`).then(r => r.arrayBuffer()), fetchRigPackage(options.avatar)]);
  // Furniture: a ray down from 1.2 m must reach the floor itself (within 12 cm), around the spot too (a person is 0.4 m wide).
  const collision = (await new GLTFLoader().parseAsync(await (await fetch(`${options.data}/room/collision.glb`)).arrayBuffer(), "")).scene;
  const holder = new THREE.Group(); holder.matrixAutoUpdate = false; holder.matrix.copy(transform); holder.add(collision); holder.updateMatrixWorld(true);
  const caster = new THREE.Raycaster(), down = new THREE.Vector3(0, -1, 0);
  const clear = (x: number, z: number) => { caster.set(new THREE.Vector3(x, navigation.floorY + 1.2, z), down); const hit = caster.intersectObject(holder, true)[0]; return !hit || hit.point.y < navigation.floorY + 0.12; };
  const free = (p: { x: number; z: number }) => [[0, 0], [0.2, 0], [-0.2, 0], [0, 0.2], [0, -0.2]].every(([dx, dz]) => clear(p.x + dx, p.z + dz));
  const list = scenarios(navigation, free).filter(s => !options.scenario || options.scenario.split(",").includes(s.name));
  const people = Math.max(...list.map(s => s.actors.length));
  const views = cameras.map(c => new View(c));
  for (const view of views) await view.load(room, transform, rig, people);
  const detectors = views.map(() => new Detector()); await Promise.all(detectors.map(d => d.ready));
  // The box-pose model loads after "ready" (it is optional in the app); give it time so every frame is judged with it.
  await new Promise(resolve => setTimeout(resolve, 8000));
  // The tracker sees the camera as the app knows it: optionally with a small alignment error.
  const known = cameras.map((c, i) => perturb(c, options.perturb ?? 0, i + 1));
  const fps = options.fps ?? 3, base = 1.7e12, results: Record<string, unknown> = {}, saved: Record<string, string> = {};
  const restHeight = Math.max(...rig.manifest.rig.rest_joints.map(j => j[1]));
  for (const scenario of list) {
    const trackers = views.map(() => new PersonTracker()), fusion = new PeopleFusion(), frames: Frame[] = [];
    const duration = Math.min(scenario.duration, options.seconds ?? Infinity);
    let inference = 0, shots = 0;
    detectors.forEach(d => d.restart());
    const at = (time: number) => scenario.actors.map((actor, i) => ({ ...actor(time), actor: i })).filter((s): s is ActorState & { actor: number } => s.x !== undefined);
    const poseView = (view: View, time: number) => view.groups.forEach((group, i) => {
      const state = at(time).find(s => s.actor === i), avatar = view.avatars[i];
      group.visible = !!state; if (!state) return;
      const phase = state.mode === "walk" ? state.speed * time * GAIT_PHASE_PER_METRE : 0;
      const idle = locomotionPose(avatar.rig.data, phase, state.mode === "walk" ? 1 : 0), seated = state.mode === "sit" ? seatedPose(avatar.rig.data) : undefined;
      const angles = seated ? idle.map((angle, j) => seated[j] ?? angle) : idle;
      avatar.pose(angles);
      const rest = avatar.rig.data.rest_joints, lift = Math.min(...rest.map(j => j[1])) - Math.min(...avatar.rig.jointHeights(angles));
      group.position.set(state.x, navigation.floorY, state.z); group.rotation.y = state.heading; avatar.mesh.position.y = lift;
    });
    // Each camera works like the app: the next frame is taken once the last one is analysed, and its result is usable
    // only when that analysis is done. A slower detector therefore means fewer and older positions, as it does live.
    type Done = { shot: number; ready: number; tracked: ReturnType<PersonTracker["update"]>; observation: CameraObservation; raw: NonNullable<Frame["raw"]>[string] };
    const timeline: Done[][] = views.map(() => []), next = views.map((_, c) => c * 0.13);
    for (let shot = 0; ; shot++) {
      const c = next.indexOf(Math.min(...next)), t = next[c], view = views[c];
      if (t >= duration) break;
      poseView(view, t);
      const timestamp = base + Math.round(t * 1000), bitmap = await view.shoot();
      if (options.save?.includes(shot)) saved[`${scenario.name}-${view.calibration.name}-${shot}`] = view.canvas.toDataURL("image/jpeg", 0.85);
      // Frame timing uses a fixed analysis time (`latency`, measured ~0.27 s) so runs and versions see the same frames; the
      // measured time is reported separately. Pass latency 0 to use the measured one.
      const result = await detectors[c].detect(bitmap, timestamp, t), measured = (result.inferenceMs ?? 0) / 1000, took = options.latency === 0 ? measured : options.latency ?? 0.27; inference += measured * 1000; shots++;
      const camera = known[c], tracked = trackers[c].update(result.landmarks, camera, navigation, timestamp, result.detections, result.worldLandmarks);
      const located = result.landmarks.map(pose => locatePerson(pose, camera, navigation));
      const raw = { truth: at(t).map(a => ({ x: a.x, z: a.z, mode: a.mode })), feet: result.landmarks.map(pose => [29, 30, 31, 32, 27, 28].map(i => pose[i] ? [+pose[i].x.toFixed(4), +pose[i].y.toFixed(4), +(pose[i].visibility ?? 0).toFixed(2)] : null)),
        torso: result.landmarks.map(pose => torsoPosition(pose, camera, navigation) ?? null), hips: result.landmarks.map(pose => [11, 12, 23, 24].map(i => +(pose[i]?.visibility ?? 0).toFixed(2))), poses: result.landmarks.length, boxes: result.detections.filter(d => d.source === "object").length,
        located: located.flatMap((l, k) => l.detection ? [{ x: l.detection.x, z: l.detection.z, method: l.detection.positionMethod, uncertainty: l.detection.uncertaintyMeters, source: result.sources?.[k] }] : []), reasons: [...new Set(trackers[c].diagnostics)] };
      const bodyOf = (person: typeof tracked[number]) => {
        const world = person.poseIndex !== undefined ? result.worldLandmarks?.[person.poseIndex] : undefined, body = world && bodyInRoom(world, camera.geometry.worldFromCamera);
        return body && { ...body, hipHeight: measureHipHeight(result.landmarks[person.poseIndex!], camera, { x: person.position.x, z: person.position.z }, navigation.floorY) };
      };
      const observation: CameraObservation = { cameraId: camera.id, name: camera.name, people: tracked.map(p => ({ ...p, body: bodyOf(p) })), expiresAt: timestamp + 3000, capturedAt: timestamp, center: { x: camera.geometry.center.x, z: camera.geometry.center.z }, height: camera.geometry.center.y - navigation.floorY };
      timeline[c].push({ shot: t, ready: t + took, tracked, observation, raw });
      // Taking and handing over the next frame costs a little on top of the analysis.
      next[c] = t + Math.max(took, 0.05) + 0.03;
    }
    // The room is judged as it is drawn, `fps` times a second, from the results finished by then.
    for (let tick = 0; tick / fps < duration; tick++) {
      const T = tick / fps, shown = base + Math.round(T * 1000), latest = timeline.map(list => list.filter(done => done.ready <= T).at(-1));
      const truth = at(T);
      for (const state of truth) (state as typeof state & { view: Record<string, InView> }).view = Object.fromEntries(cameras.map(c => {
        const feet = new THREE.Vector3(state.x, navigation.floorY + 0.03, state.z), head = new THREE.Vector3(state.x, navigation.floorY + (state.mode === "sit" ? 1.2 : 1.65), state.z);
        return [c.name, { head: inImage(c, head), feet: inImage(c, feet) }];
      }));
      const outputs: Frame["outputs"] = {}, raw: NonNullable<Frame["raw"]> = {};
      latest.forEach((done, c) => {
        const name = known[c].name; if (!done || done.observation.expiresAt <= shown) { outputs[name] = []; return; }
        // Held tracks (no measurement this frame) carry neither a pose index nor a box.
        outputs[name] = done.tracked.map(p => ({ id: p.id, x: p.position.x, z: p.position.z, method: p.positionMethod, held: p.poseIndex === undefined && !p.imageBox })); raw[name] = done.raw;
      });
      outputs.fused = fusion.update(latest.flatMap(done => done ? [done.observation] : []), shown).map(p => ({ id: p.id, x: p.position.x, z: p.position.z, method: p.positionMethod }));
      frames.push({ t: T, truth, outputs, raw });
    }
    // Every way of drawing, from the same camera results: "chase" is the viewer before render-time interpolation.
    const finished = timeline.flatMap((list, c) => list.map(done => ({ camera: c, shot: done.shot, ready: done.ready, observation: done.observation })));
    const walking = (time: number) => at(time).some(actor => actor.mode === "walk" && !actor.settling), display: Record<string, DisplayRates> = {}, modes = ["chase", ...DISPLAY_MODES] as const;
    for (const mode of modes) {
      const drawn = drawRoom(finished, views.length, mode, duration, base, frames.map(frame => frame.t), walking);
      display[mode] = drawn.rates; frames.forEach((frame, i) => { frame.outputs[`shown-${mode}`] = drawn.judged[i]; });
    }
    if (options.display) frames.forEach(frame => { frame.outputs.tracked = frame.outputs.fused; frame.outputs.fused = frame.outputs[`shown-${options.display}`]; });
    const outputs = ["fused", ...known.map(c => c.name), ...(options.display ? ["tracked"] : []), ...modes.map(mode => `shown-${mode}`)];
    const latency = inference / Math.max(1, shots) / 1000;
    results[scenario.name] = { summary: Object.fromEntries(outputs.map(name => [name, summarize(frames, name)])), frames, inferenceMs: latency * 1000, display,
      // The camera results themselves, so ways of drawing can be compared offline (`drawRoom`) without rendering again.
      finished: finished.map(({ observation, ...rest }) => ({ ...rest, observation: { ...observation, people: observation.people.map(({ body: _, ...person }) => person) } })) };
  }
  views.forEach(v => v.avatars.forEach(a => a.dispose())); detectors.forEach(d => d.dispose());
  return { results, saved, avatarHeight: restHeight, cameras: known.map(c => c.name) };
}
(window as unknown as { bench: typeof run }).bench = run;
document.body.dataset.ready = "1";
