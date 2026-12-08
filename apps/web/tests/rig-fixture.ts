import { createHash } from "node:crypto";
import type { Page } from "@playwright/test";

// SMPL-24 hierarchy in a T-pose (y up, facing +z, x = the person's left), as the avatar worker's rig.py exports it.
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
/**
 * A synthetic `gaussian-rig` package: Gaussians spread along every bone (a stick figure with a round head), each bound to
 * its bone. No likeness of anyone; `count` sets how heavy it is to draw.
 */
export function rigPackage(count = 3000, tint: [number, number, number] = [200, 170, 255]) {
  const bones = parents.map((parent, child) => [parent, child]).filter(([parent]) => parent >= 0);
  const splat = Buffer.alloc(count * 32), indices = Buffer.alloc(count * 4), weights = Buffer.alloc(count * 16);
  let seed = 1;
  const random = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  for (let i = 0; i < count; i++) {
    const head = i % 5 === 0, [parent, child] = head ? [15, 15] : bones[i % bones.length];
    const a = at[names[parent]], b = head ? [0, 1.72, 0.02] : at[names[child]], t = random();
    const radius = head ? 0.11 : names[parent].includes("spine") || parent === 0 ? 0.13 : names[parent].includes("hip") || names[parent].includes("knee") ? 0.07 : 0.05;
    const angle = random() * 2 * Math.PI, r = radius * Math.sqrt(random());
    const p = head ? [b[0] + r * Math.cos(angle), b[1] + (random() - 0.5) * 0.22, b[2] + r * Math.sin(angle)] : [a[0] + (b[0] - a[0]) * t + r * Math.cos(angle), a[1] + (b[1] - a[1]) * t + (names[parent].includes("shoulder") || names[parent].includes("elbow") || names[parent].includes("wrist") ? r * Math.sin(angle) : 0), a[2] + (b[2] - a[2]) * t + r * Math.sin(angle)];
    p.forEach((value, k) => splat.writeFloatLE(value, i * 32 + k * 4));
    [0.014, 0.014, 0.014].forEach((value, k) => splat.writeFloatLE(value, i * 32 + 12 + k * 4));
    const shade = 0.75 + 0.25 * random();
    [...tint.map(value => Math.round(value * shade)), 255].forEach((value, k) => splat.writeUInt8(value, i * 32 + 24 + k));
    [255, 128, 128, 128].forEach((value, k) => splat.writeUInt8(value, i * 32 + 28 + k));
    indices.writeUInt8(parent, i * 4);
    weights.writeFloatLE(1, i * 16);
  }
  const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
  const manifest = { schema_version: 1, representation: "gaussian-rig", name: "Test figure", source: "synthetic", num_splats: count, model: "avatar.splat", indices: "indices.bin", weights: "weights.bin",
    rig: { parents, names, rest_joints: names.map(name => at[name]), canonical_axis_angles: names.map(() => [0, 0, 0]) },
    sha256: { "avatar.splat": sha(splat), "indices.bin": sha(indices), "weights.bin": sha(weights) } };
  return { manifest, files: { "avatar.splat": splat, "indices.bin": indices, "weights.bin": weights } as Record<string, Buffer> };
}

/** Serves a rig package as the default avatar (static files next to the app, as nginx does). */
export async function defaultAvatar(page: Page, count = 3000) {
  const { manifest, files } = rigPackage(count);
  await page.route("**/default-avatar/**", route => {
    const file = new URL(route.request().url()).pathname.split("/").pop()!;
    return file === "manifest.json" ? route.fulfill({ contentType: "application/json", json: manifest }) : files[file] ? route.fulfill({ contentType: "application/octet-stream", body: files[file] }) : route.fulfill({ status: 404 });
  });
}
