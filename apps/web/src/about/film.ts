import * as THREE from "three";
import { build, clouds, ellipsoid, gauss, segment, spectrum, tint, type Cloud, type Sampler, type V3 } from "../SplatField";

/** The About film: one point cloud and a few line props, all a pure function of the time `t`, so it can play, scrub and render frame by frame. */
export const duration = 58;
export const chapters = [
  { id: "intro", label: "Intro", at: 0 },
  { id: "capture", label: "Capture", at: 5 },
  { id: "reconstruct", label: "Reconstruct", at: 13 },
  { id: "calibrate", label: "Calibrate", at: 21 },
  { id: "walk", label: "Walk", at: 28.2 },
  { id: "track", label: "Track", at: 35.5 },
  { id: "avatar", label: "Avatar", at: 44.5 },
  { id: "outro", label: "Studio", at: 52.5 },
] as const;
export const chapterAt = (t: number) => chapters.reduce((found, chapter, i) => t >= chapter.at ? i : found, 0);
/** Keys held during the walk, for the on-screen WASD. */
export const keyPresses: [string, number, number][] = [["w", 28.9, 30.9], ["a", 30.6, 31.7], ["w", 31.6, 34.4], ["d", 32.7, 33.8], ["s", 34.5, 35.0]];

const smooth = (x: number) => x <= 0 ? 0 : x >= 1 ? 1 : x * x * (3 - 2 * x);
const easeInOut = (x: number) => x <= 0 ? 0 : x >= 1 ? 1 : x < 0.5 ? 4 * x * x * x : 1 - (-2 * x + 2) ** 3 / 2;
export const ramp = (t: number, a: number, b: number) => smooth((t - a) / (b - a));
const span = (t: number, a: number, b: number, fade = 0.6) => Math.min(ramp(t, a, a + fade), 1 - ramp(t, b - fade, b));
const mix = (a: V3, b: V3, k: number): V3 => [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k];

/** The app's mark: an isometric wire cube made of points. */
function logo(count: number): Cloud {
  const corners: V3[] = [[-1, -1, -1], [1, -1, -1], [1, 1, -1], [-1, 1, -1], [-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]].map(([x, y, z]) => [x * 0.5, y * 0.5, z * 0.5]);
  const edges = [[0, 1], [1, 2], [2, 3], [3, 0], [4, 5], [5, 6], [6, 7], [7, 4], [0, 4], [1, 5], [2, 6], [3, 7]];
  const samplers: Sampler[] = edges.map(([a, b], i) => segment(corners[a], corners[b], 0.016, t => tint(spectrum((i / 12 + t * 0.25) % 1), 1.25), 1));
  samplers.push({ weight: 4, sample: () => { const p: V3 = [gauss() * 0.3, gauss() * 0.3, gauss() * 0.3]; return { p, c: tint(spectrum(0.35 + Math.random() * 0.3), 0.35) }; } });
  samplers.push({ weight: 3, sample: () => { const angle = Math.random() * Math.PI * 2, radius = 1.15 + gauss() * 0.025; return { p: [Math.cos(angle) * radius, gauss() * 0.02, Math.sin(angle) * radius], c: tint(spectrum(angle / Math.PI / 2), 0.7) }; } });
  const cloud = build(count, samplers), turn = new THREE.Matrix4().makeRotationFromEuler(new THREE.Euler(0.615, 0.785, 0, "XYZ")), v = new THREE.Vector3();
  // The ring stays level while the cube is turned onto a vertex.
  const ringFrom = count - Math.round(count * 3 / (12 + 4 + 3));
  for (let i = 0; i < count; i++) { v.fromArray(cloud.positions, i * 3); if (i < ringFrom) v.applyMatrix4(turn); v.y += 1.05; v.toArray(cloud.positions, i * 3); }
  return cloud;
}
function person(count: number, hue: number): Cloud {
  const color = (p: V3) => spectrum(hue + p[1] / 1.8 * 0.22), limb = (_t: number, p: V3) => color(p);
  return build(count, [
    ellipsoid([0, 1.63, 0], [0.1, 0.12, 0.11], color, 1.4), ellipsoid([0, 1.24, 0], [0.19, 0.27, 0.12], color, 3.2), ellipsoid([0, 0.95, 0], [0.16, 0.12, 0.1], color, 1.2),
    ...[-1, 1].flatMap(side => [segment([side * 0.2, 1.44, 0], [side * 0.3, 1.15, 0.02], 0.045, limb, 0.8), segment([side * 0.3, 1.15, 0.02], [side * 0.35, 0.9, 0.05], 0.038, limb, 0.7),
      segment([side * 0.1, 0.92, 0], [side * 0.11, 0.48, 0.01], 0.07, limb, 1.4), segment([side * 0.11, 0.48, 0.01], [side * 0.12, 0.05, 0], 0.05, limb, 1.1)]),
  ]);
}

const cloudVertex = `
attribute vec3 aFrom; attribute vec3 aTo; attribute vec3 aColorFrom; attribute vec3 aColorTo; attribute float aSeed;
uniform float uProgress, uTime, uSize, uMaxSize, uDensity, uSweep, uMono, uDim;
varying vec3 vColor;
void main() {
  float p = clamp(uProgress * 1.7 - aSeed * 0.7, 0.0, 1.0); p = p * p * (3.0 - 2.0 * p);
  vec3 pos = mix(aFrom, aTo, p);
  pos += sin(p * 3.14159) * 0.5 * vec3(sin(aSeed * 40.0 + uTime), cos(aSeed * 31.0 + uTime * 0.7), sin(aSeed * 17.0 - uTime));
  pos += 0.006 * vec3(sin(uTime * 1.3 + aSeed * 90.0), cos(uTime * 1.1 + aSeed * 70.0), sin(uTime * 0.9 + aSeed * 50.0));
  float swept = step(pos.x, uSweep), shown = max(swept, step(aSeed, uDensity));
  float band = exp(-pow((pos.x - uSweep) * 7.0, 2.0)) * step(uSweep, 50.0);
  vec3 color = mix(aColorFrom, aColorTo, p) * (0.8 + 0.2 * sin(uTime * 2.0 + aSeed * 60.0));
  float sparse = uMono * (1.0 - swept);
  color = mix(color, vec3(0.5, 0.85, 1.0) * (0.55 + dot(color, vec3(0.3, 0.5, 0.2))), sparse) + band * vec3(0.75, 0.9, 1.0) * 1.4;
  vec4 mv = modelViewMatrix * vec4(pos, 1.0);
  gl_Position = projectionMatrix * mv;
  gl_PointSize = min(uSize * (0.55 + aSeed * 0.9) / -mv.z * mix(1.0, 0.75, sparse) * (1.0 + band * 1.5), uMaxSize) * shown;
  vColor = color * uDim * smoothstep(0.35, 1.3, -mv.z);
}`;
const glowVertex = `
attribute float aSeed;
uniform float uSize, uMaxSize, uOpacity;
varying vec3 vColor;
void main() {
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mv;
  gl_PointSize = min(uSize * (0.6 + aSeed * 0.8) / -mv.z, uMaxSize);
  vColor = color * uOpacity;
}`;
const glowFragment = `
varying vec3 vColor;
void main() {
  float d = length(gl_PointCoord - 0.5), a = exp(-d * d * 22.0);
  if (a < 0.03) discard;
  gl_FragColor = vec4(vColor * a, a);
}`;
const gridVertex = `varying vec3 vPos; void main() { vPos = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`;
const gridFragment = `
uniform float uRadius, uOpacity; uniform vec3 uColor; varying vec3 vPos;
void main() {
  float d = length(vPos.xz), inside = smoothstep(uRadius, uRadius - 0.8, d), edge = exp(-pow((d - uRadius) * 5.0, 2.0));
  gl_FragColor = vec4(uColor * uOpacity * (inside * 0.45 + edge * 1.4), 1.0);
}`;

// Adds light without writing alpha: the canvas stays transparent, so hidden or dim props never darken the page behind it.
const glow = { blending: THREE.CustomBlending, blendSrc: THREE.SrcAlphaFactor, blendDst: THREE.OneFactor, blendSrcAlpha: THREE.ZeroFactor, blendDstAlpha: THREE.OneFactor, transparent: true, depthTest: false, depthWrite: false } as const;
type Morph = { at: number; shape: () => Cloud; length: number };
type Key = [number, V3, V3];
/** Camera path: time, eye, look-at. Between keys the move eases in and out. */
const cameraKeys: Key[] = [
  [0, [0, 0.45, 7.6], [0, 0.3, 0]], [4.4, [0.3, 0.45, 6.6], [0, 0.32, 0]],
  [5.6, [4.2, 3.6, 5.4], [0, 0.8, -0.2]], [12.6, [2.9, 2.5, 4.4], [-0.1, 0.9, -0.3]],
  [16.5, [0.4, 3.3, 5.8], [0, 0.9, -0.3]], [20.6, [-3.7, 2.9, 4.5], [0, 0.9, -0.3]],
  [21.6, [3.6, 1.5, 3.3], [0, 0.2, 0]], [25, [2.6, 3.4, 3.9], [0, 0, 0]], [27.6, [-0.6, 4.3, 3.6], [0, 0, -0.1]],
  [28.9, [0.9, 1.6, 1.45], [0.85, 1.35, -1.6]], [31, [0.6, 1.6, 0.95], [-1.4, 1.1, -1.4]], [33.4, [0.3, 1.6, 0.2], [-1.3, 0.8, -1.2]], [35, [1.25, 1.6, 0.3], [1.7, 1.45, -1.3]],
  [36.3, [3.5, 3.7, 4.2], [0, 0.6, 0]], [43.8, [-3.1, 3.3, 4.4], [0, 0.7, 0]],
  [45.4, [2.6, 1.7, 3.5], [0, 1.0, 0]], [48.8, [-0.4, 1.3, 4.3], [0, 1.0, 0]], [51.9, [-2.9, 1.5, 2.6], [0, 1.05, 0]],
  [53.4, [0, 0.45, 7.6], [0, 0.3, 0]], [58, [0.35, 0.45, 6.6], [0, 0.32, 0]],
];
function cameraAt(t: number): { eye: V3; look: V3 } {
  let i = 0; while (i < cameraKeys.length - 2 && t >= cameraKeys[i + 1][0]) i++;
  const [t0, e0, l0] = cameraKeys[i], [t1, e1, l1] = cameraKeys[i + 1], k = easeInOut((t - t0) / (t1 - t0));
  const eye = mix(e0, e1, k), look = mix(l0, l1, k);
  // A slight hand-held drift; less of it while walking at eye height.
  const drift = t > 28.4 && t < 35 ? 0.012 : 0.035;
  return { eye: [eye[0] + Math.sin(t * 0.7) * drift, eye[1] + Math.sin(t * 0.53 + 1) * drift, eye[2] + Math.cos(t * 0.61) * drift], look };
}
/** Where the phone walks while the room is filmed, and where the people walk while cameras track them. */
const phonePath = new THREE.CatmullRomCurve3([[1.6, 1.35, 1.3], [0.2, 1.3, 1.45], [-1.5, 1.4, 1.0], [-1.6, 1.3, 0.1], [-0.3, 1.45, -0.2], [1.1, 1.35, -0.6], [1.6, 1.4, 0.5]].map(p => new THREE.Vector3(...p)), false, "catmullrom", 0.5);
const walkers = [
  new THREE.CatmullRomCurve3([[-1.4, 0, 1.2], [-0.4, 0, 0.85], [0.7, 0, 0.95], [1.5, 0, 1.25], [1.6, 0, 0.0]].map(p => new THREE.Vector3(...p))),
  new THREE.CatmullRomCurve3([[0.0, 0, -0.45], [-0.25, 0, 0.1], [-0.65, 0, 0.35], [-0.95, 0, 0.0]].map(p => new THREE.Vector3(...p))),
];
const wallCameras: V3[][] = [[[-1.9, 2.25, -1.5], [0.2, 0.7, 0.6]], [[1.95, 2.2, 1.55], [-0.3, 0.7, -0.2]]];
const frustumPositions = (eye: V3, target: V3, size: number) => {
  const f = new THREE.Vector3(...target).sub(new THREE.Vector3(...eye)).normalize(), r = new THREE.Vector3(0, 1, 0).cross(f).normalize(), u = f.clone().cross(r), apex = new THREE.Vector3(...eye);
  const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([x, y]) => apex.clone().addScaledVector(f, size).addScaledVector(r, x * size * 0.6).addScaledVector(u, y * size * 0.42));
  return corners.flatMap((c, i) => [apex, c, c, corners[(i + 1) % 4]]).flatMap(p => [p.x, p.y, p.z]);
};
const lines = (positions: number[], color: string, closed = false) => {
  const geometry = new THREE.BufferGeometry(); geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  const material = new THREE.LineBasicMaterial({ color, opacity: 0, ...glow });
  return closed ? new THREE.LineLoop(geometry, material) : new THREE.LineSegments(geometry, material);
};
const glowMaterial = () => new THREE.ShaderMaterial({ vertexShader: glowVertex, fragmentShader: glowFragment, vertexColors: true, ...glow, uniforms: { uSize: { value: 30 }, uMaxSize: { value: 60 }, uOpacity: { value: 0 } } });
const glowPoints = (cloud: Cloud) => {
  const geometry = new THREE.BufferGeometry(), seeds = new Float32Array(cloud.positions.length / 3).map(() => Math.random());
  geometry.setAttribute("position", new THREE.BufferAttribute(cloud.positions, 3)); geometry.setAttribute("color", new THREE.BufferAttribute(cloud.colors, 3)); geometry.setAttribute("aSeed", new THREE.BufferAttribute(seeds, 1));
  const points = new THREE.Points(geometry, glowMaterial()); points.frustumCulled = false; return points;
};

export type Film = { seek: (t: number) => void; resize: () => void; dispose: () => void };
/** Mounts the film into `host` (canvas) and drives the overlay elements under `overlay` through their data attributes. */
export function createFilm(host: HTMLElement, overlay: HTMLElement, options: { capture?: boolean } = {}): Film | null {
  let renderer: THREE.WebGLRenderer;
  try { renderer = new THREE.WebGLRenderer({ antialias: false, alpha: true, preserveDrawingBuffer: !!options.capture, powerPreference: "high-performance" }); } catch { return null; }
  renderer.setPixelRatio(options.capture ? 1 : Math.min(devicePixelRatio, 1.75)); renderer.setClearColor(0, 0);
  renderer.domElement.setAttribute("aria-hidden", "true"); host.append(renderer.domElement);
  const count = options.capture || innerWidth >= 900 ? 72000 : 30000;
  const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(36, 16 / 9, 0.05, 60);

  // Main cloud: noise → logo → room → capture rig → avatar → logo.
  const cache = new Map<string, Cloud>(), shape = (name: string, make: () => Cloud) => () => { if (!cache.has(name)) cache.set(name, make()); return cache.get(name)!; };
  const noise = shape("noise", () => build(count, [{ weight: 1, sample: () => ({ p: [gauss() * 3, 1 + gauss() * 1.8, gauss() * 3], c: tint(spectrum(Math.random()), 0.45) }) }]));
  const morphs: Morph[] = [
    { at: 0.1, shape: shape("logo", () => logo(count)), length: 2.6 }, { at: 4.5, shape: shape("room", () => clouds.room(count)), length: 2.6 },
    { at: 44.3, shape: shape("capture", () => clouds.capture(count)), length: 2.6 }, { at: 48.9, shape: shape("figure", () => clouds.figure(count)), length: 2.0 },
    { at: 52.3, shape: shape("logo", () => logo(count)), length: 2.4 },
  ];
  morphs.forEach(m => m.shape());
  const seeds = new Float32Array(count).map(() => Math.random()), geometry = new THREE.BufferGeometry();
  const attributes = { position: new THREE.BufferAttribute(new Float32Array(count * 3), 3), aFrom: new THREE.BufferAttribute(new Float32Array(count * 3), 3), aTo: new THREE.BufferAttribute(new Float32Array(count * 3), 3), aColorFrom: new THREE.BufferAttribute(new Float32Array(count * 3), 3), aColorTo: new THREE.BufferAttribute(new Float32Array(count * 3), 3), aSeed: new THREE.BufferAttribute(seeds, 1) };
  Object.entries(attributes).forEach(([name, attribute]) => geometry.setAttribute(name, attribute));
  const uniforms = { uProgress: { value: 0 }, uTime: { value: 0 }, uSize: { value: 30 }, uMaxSize: { value: 40 }, uDensity: { value: 1 }, uSweep: { value: 99 }, uMono: { value: 0 }, uDim: { value: 1 } };
  const cloud = new THREE.Points(geometry, new THREE.ShaderMaterial({ vertexShader: cloudVertex, fragmentShader: glowFragment, ...glow, uniforms }));
  cloud.frustumCulled = false; scene.add(cloud);
  let loaded = -2;
  const load = (index: number) => {
    if (index === loaded) return; loaded = index;
    const from = index > 0 ? morphs[index - 1].shape() : noise(), to = index >= 0 ? morphs[index].shape() : noise();
    attributes.aFrom.array.set(from.positions); attributes.aColorFrom.array.set(from.colors); attributes.aTo.array.set(to.positions); attributes.aColorTo.array.set(to.colors);
    [attributes.aFrom, attributes.aTo, attributes.aColorFrom, attributes.aColorTo].forEach(a => { a.needsUpdate = true; });
  };

  // Capture: the phone's path, drawn as it goes, and a camera frustum popping up for each photo.
  const pathCloud = build(1600, [{ weight: 1, sample: () => ({ p: [0, 0, 0], c: [0, 0, 0] }) }]);
  for (let i = 0; i < 1600; i++) { phonePath.getPointAt(i / 1599).toArray(pathCloud.positions, i * 3); pathCloud.colors.set(tint(spectrum(0.98 - i / 1599 * 0.3), 0.9), i * 3); }
  const path = glowPoints(pathCloud); scene.add(path);
  const phone = glowPoints({ positions: new Float32Array(3), colors: new Float32Array([1.6, 1.2, 0.6]) }); scene.add(phone);
  const shots = Array.from({ length: 16 }, (_, i) => {
    const u = (i + 0.5) / 16, eye = phonePath.getPointAt(u), look = new THREE.Vector3(-0.2, 0.9, -0.4).lerp(eye, 0.15);
    const frame = lines(frustumPositions([eye.x, eye.y, eye.z], [look.x, look.y, look.z], 0.24), "#ffb04a"); scene.add(frame); return { u, frame, eye };
  });
  // Calibrate: floor grid sweeping out and levelling, axes, a ruler and the carry height.
  const gridLines: number[] = [];
  for (let x = -2; x <= 2.001; x += 0.2) gridLines.push(x, 0, -1.6, x, 0, 1.6);
  for (let z = -1.6; z <= 1.601; z += 0.2) gridLines.push(-2, 0, z, 2, 0, z);
  const gridGeometry = new THREE.BufferGeometry(); gridGeometry.setAttribute("position", new THREE.Float32BufferAttribute(gridLines, 3));
  const gridUniforms = { uRadius: { value: 0 }, uOpacity: { value: 0 }, uColor: { value: new THREE.Color(0.35, 0.85, 1) } };
  const grid = new THREE.LineSegments(gridGeometry, new THREE.ShaderMaterial({ vertexShader: gridVertex, fragmentShader: gridFragment, uniforms: gridUniforms, ...glow }));
  const floorRig = new THREE.Group(); floorRig.add(grid); scene.add(floorRig);
  const axes = [lines([0, 0.01, 0, 0.7, 0.01, 0], "#34e7ff"), lines([0, 0.01, 0, 0, 0.7, 0], "#ffb04a"), lines([0, 0.01, 0, 0, 0.01, 0.7], "#ff4fc3")]; axes.forEach(a => floorRig.add(a));
  const rulerLines = [-1.85, 0, -1.5, -1.85, 0, 1.5]; for (let k = 0; k <= 30; k++) { const z = -1.5 + k * 0.1, h = k % 10 === 0 ? 0.12 : k % 5 === 0 ? 0.07 : 0.035; rulerLines.push(-1.85, 0, z, -1.85, h, z); }
  const ruler = lines(rulerLines, "#f3f4ff"); scene.add(ruler);
  const carry = lines([1.25, 0, 0.95, 1.25, 1.45, 0.95, 1.15, 1.45, 0.95, 1.35, 1.45, 0.95, 1.15, 0, 0.95, 1.35, 0, 0.95], "#ffc56a"); scene.add(carry);
  const area = lines([[-1.85, 1.35], [-0.15, 1.45], [1.75, 1.4], [1.8, 0.75], [1.45, -0.2], [0.15, -0.45], [-0.15, -0.5], [-1.85, -0.45]].flatMap(([x, z]) => [x, 0.015, z]), "#7fe0b4", true); scene.add(area);
  // Track: two wall cameras, people walking, rays from each camera to each person and a fused ring under them.
  const walls = wallCameras.map(([eye, target]) => { const frame = lines(frustumPositions(eye, target, 0.42), "#62ddff"); scene.add(frame); return frame; });
  const people = walkers.map((_, i) => { const body = glowPoints(person(5200, i ? 0.55 : 0.05)); scene.add(body); return body; });
  const rays = lines(new Array(4 * 6).fill(0), "#8f7bff"); scene.add(rays);
  const rings = walkers.map((_, i) => { const ring = lines(Array.from({ length: 64 }, (_, k) => { const a = k / 64 * Math.PI * 2; return [Math.cos(a) * 0.32, 0.012, Math.sin(a) * 0.32]; }).flat(), i ? "#ff4fc3" : "#34e7ff", true); scene.add(ring); return ring; });
  const personAt = (i: number, t: number) => {
    const [a, b] = i ? [36.6, 43.6] : [35.9, 43.8], u = Math.min(1, Math.max(0, (t - a) / (b - a))), curve = walkers[i];
    const p = curve.getPointAt(u), ahead = curve.getPointAt(Math.min(1, u + 0.01)), behind = curve.getPointAt(Math.max(0, u - 0.01));
    return { p, yaw: Math.atan2(ahead.x - behind.x, ahead.z - behind.z), bob: Math.abs(Math.sin(t * 5.2 + i * 1.3)) * 0.025 };
  };

  // Overlay: elements carry data-in/data-out (seconds) and a data-kind; labels carry data-anchor="x,y,z".
  const overlayItems = [...overlay.querySelectorAll<HTMLElement>("[data-in]")].map(el => ({ el, a: +el.dataset.in!, b: +el.dataset.out!, kind: el.dataset.kind || "fade", text: el.dataset.text || "", spans: [...el.querySelectorAll<HTMLElement>("[data-i]")] }));
  const anchors = [...overlay.querySelectorAll<HTMLElement>("[data-anchor]")].map(el => ({ el, at: new THREE.Vector3(...el.dataset.anchor!.split(",").map(Number)) }));
  const keys = [...overlay.querySelectorAll<HTMLElement>("[data-key]")], timecode = overlay.querySelector<HTMLElement>("[data-timecode]"), wipe = overlay.querySelector<HTMLElement>("[data-wipe]"), index = overlay.querySelector<HTMLElement>("[data-index]");
  const stamp = (t: number) => `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(Math.floor(t % 60)).padStart(2, "0")}:${String(Math.floor(t % 1 * 30)).padStart(2, "0")}`;
  const drawOverlay = (t: number) => {
    for (const item of overlayItems) {
      const v = span(t, item.a, item.b, item.kind === "letters" ? 0.45 : 0.6), on = t > item.a - 0.05 && t < item.b + 0.05;
      item.el.style.visibility = on ? "visible" : "hidden";
      if (!on) continue;
      if (item.kind === "letters") {
        item.el.style.opacity = String(1 - ramp(t, item.b - 0.45, item.b));
        item.spans.forEach((s, i) => { const k = ramp(t, item.a + i * 0.032, item.a + i * 0.032 + 0.75); s.style.opacity = String(k); s.style.transform = `translateY(${(1 - k) * 0.55}em) rotate(${(1 - k) * 9}deg)`; s.style.filter = k < 1 ? `blur(${(1 - k) * 0.12}em)` : ""; });
      } else if (item.kind === "type") {
        const shown = Math.round(ramp(t, item.a, item.a + Math.min(1.4, item.text.length * 0.045)) * item.text.length);
        item.el.textContent = item.text.slice(0, shown) + (shown < item.text.length ? "▍" : ""); item.el.style.opacity = String(v);
      } else if (item.kind === "count") {
        const to = +item.el.dataset.to!, k = ramp(t, item.a, item.a + 1.6);
        item.el.textContent = `${item.text}${Math.round(to * k).toLocaleString("en-US")}${item.el.dataset.suffix || ""}`; item.el.style.opacity = String(v);
      } else if (item.kind === "bar") {
        item.el.style.transform = `scaleX(${ramp(t, item.a, item.b)})`;
      } else {
        item.el.style.opacity = String(v); item.el.style.transform = `translateY(${(1 - v) * 0.6}em)`;
      }
    }
    camera.updateMatrixWorld();
    for (const { el, at } of anchors) {
      const p = at.clone().project(camera), behind = p.z > 1;
      el.style.left = `${(p.x + 1) * 50}%`; el.style.top = `${(1 - p.y) * 50}%`; if (behind) el.style.visibility = "hidden";
    }
    keys.forEach(key => key.classList.toggle("on", keyPresses.some(([k, a, b]) => k === key.dataset.key && t >= a && t <= b)));
    if (timecode) timecode.textContent = stamp(t);
    if (index) { const c = chapterAt(t); index.textContent = c > 0 && c < chapters.length - 1 ? `${String(c).padStart(2, "0")} / ${String(chapters.length - 2).padStart(2, "0")}` : ""; }
    if (wipe) {
      const near = chapters.slice(1).find(c => Math.abs(t - c.at) < 0.45), k = near ? (t - near.at + 0.45) / 0.9 : 0;
      wipe.style.opacity = near ? String(Math.sin(k * Math.PI) * 0.9) : "0"; wipe.style.transform = `translateX(${(k * 2.4 - 1.2) * 100}%) skewX(-18deg)`;
    }
  };

  let width = 1, height = 1;
  const seek = (t: number) => {
    let m = -1; morphs.forEach((morph, i) => { if (t >= morph.at) m = i; });
    load(m);
    uniforms.uProgress.value = m < 0 ? 0 : Math.min(1, (t - morphs[m].at) / morphs[m].length); uniforms.uTime.value = t;
    // Capture shows a sparse room filling in; reconstruction sweeps the dense result across it.
    const roomBuild = t >= 4.5 && t < 19.8;
    uniforms.uDensity.value = !roomBuild ? 1 : t < 13 ? 0.02 + 0.12 * ramp(t, 6, 12.6) : 0.14 + 0.1 * ramp(t, 13, 15.4);
    uniforms.uSweep.value = !roomBuild || t < 15.4 ? (roomBuild ? -99 : 99) : -2.4 + 4.9 * ramp(t, 15.4, 19.7);
    uniforms.uMono.value = roomBuild ? 1 : 0;
    uniforms.uDim.value = 1 - 0.5 * span(t, 35.6, 44.4, 0.8) - 0.25 * span(t, 21.2, 28, 0.8);
    const { eye, look } = cameraAt(t); camera.position.set(...eye); camera.lookAt(...look);
    const pixel = height * renderer.getPixelRatio();
    const inside = span(t, 28.4, 35.2, 0.6); uniforms.uSize.value = pixel * 0.045 * (1 - 0.35 * inside); uniforms.uMaxSize.value = pixel * (0.05 - 0.04 * inside);
    // Phone path and shots.
    const head = ramp(t, 5.8, 12.4), capturing = span(t, 5.5, 16.2, 0.7);
    path.geometry.setDrawRange(0, Math.round(head * 1600)); (path.material as THREE.ShaderMaterial).uniforms.uOpacity.value = capturing * 0.8;
    (path.material as THREE.ShaderMaterial).uniforms.uSize.value = pixel * 0.03;
    phonePath.getPointAt(Math.max(0.0001, head)).toArray(phone.geometry.attributes.position.array); phone.geometry.attributes.position.needsUpdate = true;
    const phoneMaterial = (phone.material as THREE.ShaderMaterial).uniforms; phoneMaterial.uOpacity.value = span(t, 5.6, 12.9, 0.4); phoneMaterial.uSize.value = pixel * 0.5; phoneMaterial.uMaxSize.value = pixel * 0.08;
    shots.forEach(({ u, frame }) => { const shot = 5.8 + u * 6.6, flash = Math.exp(-Math.max(0, t - shot) * 3); (frame.material as THREE.LineBasicMaterial).opacity = t < shot ? 0 : (0.4 + 0.6 * flash) * (1 - ramp(t, 19.5, 20.8)); frame.scale.setScalar(1); });
    // Calibration props.
    const calibrating = span(t, 21.3, 28.4, 0.6);
    gridUniforms.uRadius.value = 0.3 + 3.2 * ramp(t, 21.4, 23.4); gridUniforms.uOpacity.value = calibrating;
    floorRig.rotation.set(0.24 * (1 - ramp(t, 22.8, 24.6)), 0, -0.12 * (1 - ramp(t, 22.8, 24.6))); floorRig.position.y = 0.35 * (1 - ramp(t, 22.8, 24.6));
    axes.forEach(a => { (a.material as THREE.LineBasicMaterial).opacity = calibrating; });
    (ruler.material as THREE.LineBasicMaterial).opacity = span(t, 24.4, 28.2, 0.5) * 0.9; ruler.scale.z = ramp(t, 24.4, 25.4);
    (carry.material as THREE.LineBasicMaterial).opacity = span(t, 25.2, 28.2, 0.5); carry.scale.y = ramp(t, 25.2, 26.2);
    (area.material as THREE.LineBasicMaterial).opacity = span(t, 26.1, 28.6, 0.5) + 0.6 * span(t, 28.6, 35.2, 0.6); area.scale.setScalar(0.4 + 0.6 * ramp(t, 26.1, 26.9)); area.position.x = 0;
    // Tracking props.
    const tracking = span(t, 35.6, 44.6, 0.7), rayPositions = rays.geometry.attributes.position.array as Float32Array;
    walls.forEach(frame => { (frame.material as THREE.LineBasicMaterial).opacity = tracking; });
    people.forEach((body, i) => {
      const { p, yaw, bob } = personAt(i, t), seen = tracking * ramp(t, i ? 36.4 : 35.9, i ? 37.4 : 36.9);
      body.position.set(p.x, bob, p.z); body.rotation.y = yaw;
      const m = (body.material as THREE.ShaderMaterial).uniforms; m.uOpacity.value = seen; m.uSize.value = pixel * 0.03; m.uMaxSize.value = pixel * 0.03;
      const ring = rings[i]; ring.position.set(p.x, 0, p.z); ring.scale.setScalar(1 + 0.18 * Math.sin(t * 4 + i)); (ring.material as THREE.LineBasicMaterial).opacity = seen;
      wallCameras.forEach(([eye], c) => rayPositions.set([...eye, p.x, 1.55 + bob, p.z], (i * 2 + c) * 6));
      anchors.forEach(({ el, at }) => { if (el.dataset.person === String(i)) at.set(p.x, 2.0, p.z); });
    });
    rays.geometry.attributes.position.needsUpdate = true; (rays.material as THREE.LineBasicMaterial).opacity = tracking * (0.45 + 0.25 * Math.sin(t * 6));
    scene.traverse(o => { if (o !== cloud && (o instanceof THREE.Points || o instanceof THREE.Line)) { const m = o.material as THREE.ShaderMaterial | THREE.LineBasicMaterial; o.visible = ("uniforms" in m ? m.uniforms.uOpacity.value : m.opacity) > 0.002; } });
    renderer.render(scene, camera);
    drawOverlay(t);
  };
  const resize = () => {
    width = host.clientWidth; height = host.clientHeight; if (!width || !height) return;
    renderer.setSize(width, height, false); camera.aspect = width / height;
    // Keep the 16:9 framing when the host is narrower (portrait phones, small windows).
    camera.fov = width / height < 16 / 9 ? THREE.MathUtils.radToDeg(2 * Math.atan(Math.tan(THREE.MathUtils.degToRad(18)) * (16 / 9) / (width / height))) : 36;
    camera.updateProjectionMatrix();
  };
  resize();
  return { seek, resize, dispose: () => { scene.traverse(o => { if (o instanceof THREE.Points || o instanceof THREE.Line) { o.geometry.dispose(); (o.material as THREE.Material).dispose(); } }); renderer.dispose(); renderer.forceContextLoss(); renderer.domElement.remove(); } };
}
