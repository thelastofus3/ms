import { createHash } from "node:crypto";
import type { Page } from "@playwright/test";
import { testAccount, testQuota } from "./auth-fixture";

const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const properties = ["x", "y", "z", "f_dc_0", "f_dc_1", "f_dc_2", "opacity", "scale_0", "scale_1", "scale_2", "rot_0", "rot_1", "rot_2", "rot_3"];
const header = Buffer.from(`ply\nformat binary_little_endian 1.0\nelement vertex 2\n${properties.map(name => `property float ${name}\n`).join("")}end_header\n`);
const vertices = Buffer.alloc(2 * properties.length * 4);
[[-1, 1, -1, 1, -1, 0, 2, -2, -2, -2, 1, 0, 0, 0], [1, 1, -1, -1, 1, 0, 2, -2, -2, -2, 1, 0, 0, 0]].flat().forEach((value, index) => vertices.writeFloatLE(value, index * 4));
const splats = Buffer.concat([header, vertices]);

// A real GLB floor quad exercises GLTF loading and Rapier's collision setup.
/** A collision GLB of horizontal quads, each [x0, z0, x1, z1, y]: the 10 × 10 m floor first, then any furniture tops. */
export function collisionGlb(quads: [number, number, number, number, number][] = [[-5, -5, 5, 5, 0]]) {
  const vertices = quads.length * 4, data = Buffer.alloc(vertices * 12 + quads.length * 12);
  quads.forEach(([x0, z0, x1, z1, y], q) => {
    [x0, y, z0, x0, y, z1, x1, y, z1, x1, y, z0].forEach((value, index) => data.writeFloatLE(value, q * 48 + index * 4));
    [0, 1, 2, 0, 2, 3].forEach((value, index) => data.writeUInt16LE(q * 4 + value, vertices * 12 + q * 12 + index * 2));
  });
  const xs = quads.flatMap(([x0, , x1]) => [x0, x1]), ys = quads.map(quad => quad[4]), zs = quads.flatMap(([, z0, , z1]) => [z0, z1]);
  const model = Buffer.from(JSON.stringify({
    asset: { version: "2.0" }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    buffers: [{ byteLength: data.length }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: vertices * 12, target: 34962 }, { buffer: 0, byteOffset: vertices * 12, byteLength: quads.length * 12, target: 34963 }],
    accessors: [{ bufferView: 0, componentType: 5126, count: vertices, type: "VEC3", min: [Math.min(...xs), Math.min(...ys), Math.min(...zs)], max: [Math.max(...xs), Math.max(...ys), Math.max(...zs)] }, { bufferView: 1, componentType: 5123, count: quads.length * 6, type: "SCALAR" }],
  }));
  const json = Buffer.concat([model, Buffer.alloc((4 - model.length % 4) % 4, 32)]);
  const glb = Buffer.alloc(12 + 8 + json.length + 8 + data.length);
  glb.writeUInt32LE(0x46546c67, 0); glb.writeUInt32LE(2, 4); glb.writeUInt32LE(glb.length, 8);
  glb.writeUInt32LE(json.length, 12); glb.writeUInt32LE(0x4e4f534a, 16); json.copy(glb, 20);
  glb.writeUInt32LE(data.length, 20 + json.length); glb.writeUInt32LE(0x004e4942, 24 + json.length); data.copy(glb, 28 + json.length);
  return glb;
}
const asset = (path: string, bytes: Buffer) => ({ path, url: `/test-storage/${path}`, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });

export const reconstructedJob = { id: "legacy-reconstructed", name: "Calibrated room", state: "READY", stage: "publication", progress: 100, profile: "local", error: null, cancel_requested: false, diagnostics: {}, manifestUrl: "/v1/rooms/jobs/legacy-reconstructed/manifest", version: 1 };
export async function reconstructedRoom(page: Page, sessionValid: () => boolean = () => true, account = testAccount, collision = collisionGlb()) {
  const manifest = {
    schemaVersion: 1, sceneId: reconstructedJob.id, version: 1, ready: true, units: "meters", axes: "right-handed-y-up", collisionReviewed: true,
    worldFromReconstruction: identity, previewCamera: [...identity.slice(0, 12), 0, 2, 4, 1],
    assets: { splats: asset("room.ply", splats), collision: asset("floor.glb", collision) },
    navigation: { floorY: 0, boundary: [[-5, -5], [-5, 5], [5, 5], [5, -5]], spawn: [0, 0, 3], yaw: 0, eyeHeight: 1.6, speed: 1.4, capsuleRadius: 0.2, capsuleHeight: 1.7, obstacles: [] },
  };
  await page.route("**/v1/rooms/**", route => {
    const path = new URL(route.request().url()).pathname;
    if (!sessionValid()) return route.fulfill({ status: 401, json: { message: "Session expired" } });
    if (path === "/v1/rooms/quota") return route.fulfill({ json: testQuota });
    // An API without the LHC proxy (404 without a code): the LHC source stays hidden.
    if (path.startsWith("/v1/rooms/lhc/") || path.endsWith("/lhc-link")) return route.fulfill({ status: 404, json: { message: "Not Found" } });
    return route.fulfill({ json: path.endsWith("/auth/me") ? account : path.endsWith("/manifest") ? manifest : path.endsWith("/jobs") ? [reconstructedJob] : path.endsWith("/tracking") ? { cameras: [] } : path.endsWith("/cameras") ? [] : reconstructedJob });
  });
  await page.route("**/test-storage/*", route => route.fulfill({ contentType: "application/octet-stream", body: route.request().url().endsWith("floor.glb") ? collision : splats }));
}
