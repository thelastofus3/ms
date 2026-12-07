import { expect, test, type Page } from "@playwright/test";
import { reconstructedRoom } from "./room-fixture";

// The room API's LHC proxy (/v1/rooms/lhc/...) answering like LHC contract v1.
const lhcCamera = (id: string, status: string, geometry: string) => ({ room_id: "room-1", camera_id: id, name: id === "cam-1" ? "Door camera" : "Window camera", kind: "fixed", source_type: "ip", status,
  last_frame_at: status === "online" ? "2026-12-06T10:00:00Z" : null, capabilities: { snapshot: true, stream: false, ptz_telemetry: false },
  video: { width: 320, height: 240, fps: 2, geometry_revision: geometry }, intrinsics: null,
  ptz: { moving: null, pan: null, tilt: null, zoom: null, units: "device_native", observed_at: null, state_revision: null, source: "unknown" } });
const savedLhcCamera = { id: "saved-cam-1", name: "Door camera", sceneVersion: 1, revision: "r1", imageWidth: 320, imageHeight: 240, homography: [1, 0, 0, 0, 1, 0, 0, 0, 1], updatedAt: "2026-12-06T10:00:00Z", fitErrorMeters: 0.02,
  points: [{ image: { x: 0.1, y: 0.9 }, world: { x: -1, z: 1 } }, { image: { x: 0.9, y: 0.9 }, world: { x: 1, z: 1 } }, { image: { x: 0.9, y: 0.5 }, world: { x: 1, z: -1 } }, { image: { x: 0.1, y: 0.5 }, world: { x: -1, z: -1 } }],
  geometry: null, source: "lhc", lhcRoomId: "room-1", lhcCameraId: "cam-1", geometryRevision: "g1", ptzStateRevision: null };

async function testJpeg(page: Page) {
  await page.goto("about:blank");
  const data = await page.evaluate(() => { const canvas = document.createElement("canvas"); canvas.width = 320; canvas.height = 240; const context = canvas.getContext("2d")!; context.fillStyle = "#4a7"; context.fillRect(0, 0, 320, 240); context.fillStyle = "#fff"; context.fillRect(100, 60, 80, 120); return canvas.toDataURL("image/jpeg", 0.8); });
  return Buffer.from(data.split(",")[1], "base64");
}

test("the LHC source stays hidden when the server has no LHC configured", async ({ page }) => {
  await reconstructedRoom(page);
  await page.route(url => url.pathname.startsWith("/v1/rooms/lhc/"), route => route.fulfill({ status: 404, json: { message: "LHC is not configured", code: "LHC_NOT_CONFIGURED", retryable: false } }));
  await page.goto("/#room-tracking?job=legacy-reconstructed");
  await expect(page.getByRole("button", { name: "Start camera", exact: true })).toBeEnabled({ timeout: 15000 });
  await expect(page.getByRole("navigation", { name: "Cameras in this browser" })).toBeVisible();
  await expect(page.getByRole("group", { name: "Camera source" })).toHaveCount(0);
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("the LHC source stays hidden for an account without LHC access, and shows other failures", async ({ page }) => {
  await reconstructedRoom(page);
  let answer: { status: number; json: unknown } = { status: 403, json: { message: "Admins only", code: "LHC_FORBIDDEN_ACCOUNT", retryable: false } };
  await page.route(url => url.pathname.startsWith("/v1/rooms/lhc/"), route => route.fulfill(answer));
  await page.goto("/#room-tracking?job=legacy-reconstructed");
  await expect(page.getByRole("button", { name: "Start camera", exact: true })).toBeEnabled({ timeout: 15000 });
  await expect(page.getByRole("group", { name: "Camera source" })).toHaveCount(0);
  answer = { status: 502, json: { message: "LHC token rejected.", code: "LHC_UNAUTHORIZED", retryable: false } };
  await page.reload();
  const source = page.getByRole("group", { name: "Camera source" });
  await expect(source).toBeVisible({ timeout: 15000 });
  await source.getByRole("button", { name: "LHC room", exact: true }).click();
  await expect(page.locator(".lhc-picker")).toContainText("LHC token rejected — ask the LHC admin for a new token.");
});

test("LHC room: link, pick an online camera, see its snapshots at the advertised rate, floor points without a localizer, and a geometry change marks the pose stale", async ({ page }) => {
  const jpeg = await testJpeg(page);
  await reconstructedRoom(page);
  let geometry = "g1", linked: string | null = null;
  const snapshots: number[] = [], linkBodies: unknown[] = [];
  await page.route(url => url.pathname.startsWith("/v1/rooms/lhc/"), route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/v1/rooms/lhc/rooms") return route.fulfill({ json: { schema_version: 1, rooms: [{ room_id: "room-1", name: "Media lab" }] } });
    if (path === "/v1/rooms/lhc/config") return route.fulfill({ json: { snapshotIntervalMs: 100, trackingFps: 5, localizerEnabled: false } });
    if (path === "/v1/rooms/lhc/rooms/room-1/cameras") return route.fulfill({ json: { schema_version: 1, cameras: [lhcCamera("cam-1", "online", geometry), lhcCamera("cam-2", "offline", "g9")] } });
    if (path === "/v1/rooms/lhc/rooms/room-1/cameras/cam-1/state") return route.fulfill({ json: { schema_version: 1, server_time: new Date().toISOString(), ...lhcCamera("cam-1", "online", geometry) } });
    if (path === "/v1/rooms/lhc/rooms/room-1/cameras/cam-1/snapshot") {
      snapshots.push(Date.now());
      // LHC repeats a frame until the camera delivers the next one: every frame id comes twice here.
      return route.fulfill({ body: jpeg, contentType: "image/jpeg", headers: { "Cache-Control": "no-store", "X-Frame-Id": `frame-${Math.ceil(snapshots.length / 2)}`, "X-Capture-Timestamp": new Date(Date.now() - 150).toISOString(), "X-Frame-Age-Ms": "120", "X-Timestamp-Source": "ingest", "X-Geometry-Revision": geometry } });
    }
    return route.fulfill({ status: 404, json: { message: "Unknown", code: "NOT_FOUND" } });
  });
  await page.route("**/v1/rooms/jobs/legacy-reconstructed/lhc-link", route => {
    if (route.request().method() === "PUT") { linkBodies.push(route.request().postDataJSON()); linked = (route.request().postDataJSON() as { lhcRoomId: string }).lhcRoomId; return route.fulfill({ json: { lhcRoomId: linked } }); }
    return linked ? route.fulfill({ json: { lhcRoomId: linked } }) : route.fulfill({ status: 404, json: { message: "Not linked", code: "LHC_NOT_LINKED", retryable: false } });
  });
  await page.route("**/v1/rooms/jobs/legacy-reconstructed/tracking/cameras", route => route.fulfill({ json: [savedLhcCamera] }));
  // This server has no camera localizer (like our LHC deployment): floor points only.
  await page.route("**/v1/rooms/tracking/config", route => route.fulfill({ json: { localizerEnabled: false } }));

  await page.goto("/#room-tracking?job=legacy-reconstructed");
  const source = page.getByRole("group", { name: "Camera source" });
  await expect(source).toBeVisible({ timeout: 15000 });
  await source.getByRole("button", { name: "LHC room", exact: true }).click();
  await page.getByRole("combobox", { name: "LHC room" }).selectOption("room-1");
  await expect.poll(() => linkBodies).toEqual([{ lhcRoomId: "room-1" }]);

  const door = page.getByRole("checkbox", { name: "Use LHC camera Door camera" }), windowCamera = page.getByRole("checkbox", { name: "Use LHC camera Window camera" });
  await expect(door).toBeEnabled();
  await expect(windowCamera).toBeDisabled();
  await expect(page.locator(".lhc-camera-list li[data-status=offline]")).toContainText("Unavailable while offline or unknown.");

  await door.check();
  await expect(page.getByText(/^Snapshot mode \(≈5 fps\):/)).toBeVisible({ timeout: 15000 });
  await expect(page.getByRole("heading", { name: "Locate this camera with four floor points" })).toBeVisible();
  await expect(page.getByText("Automatic camera location is not available on this server.", { exact: false })).toBeVisible();
  await expect(page.getByRole("button", { name: /Automatically locate camera|Locate camera again/ })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Start camera", exact: true })).toBeEnabled({ timeout: 15000 });
  await page.getByRole("button", { name: "Start camera", exact: true }).click();
  await expect(page.locator(".room-lhc-frame")).toContainText(/Snapshot frame frame-\d+ · captured .* · 320×240/, { timeout: 10000 });
  const firstShown = await page.locator(".room-lhc-frame").textContent();
  await expect.poll(async () => await page.locator(".room-lhc-frame").textContent(), { timeout: 5000 }).not.toBe(firstShown);
  await expect.poll(() => page.evaluate(() => document.querySelector<HTMLVideoElement>(".room-camera-frame video")?.videoWidth ?? 0)).toBe(320);
  // About five snapshots per second, one at a time, 200 ms after the previous one ended (thumbnails skip a camera in use); repeats are not shown again.
  await expect(page.locator(".room-lhc-frame")).toContainText(/age \d+ ms \(at the room service 120 ms\)/);
  await expect(page.locator(".room-lhc-frame")).toContainText(/[1-9]\d* repeats skipped/, { timeout: 5000 });
  const polled = snapshots.length; await page.waitForTimeout(2000);
  expect(snapshots.length - polled).toBeGreaterThanOrEqual(5); expect(snapshots.length - polled).toBeLessThanOrEqual(11);
  for (let i = 1; i < snapshots.length; i++) expect(snapshots[i] - snapshots[i - 1]).toBeGreaterThanOrEqual(190);
  await expect(page.locator(".room-lhc-stale")).toHaveCount(0);
  // Manual floor-point calibration freezes a snapshot frame (LHC rooms have no automatic localizer on our LHC deployment).
  await expect(page.locator("details.room-manual-calibration")).toHaveAttribute("open", "");
  await page.getByRole("button", { name: "Match camera again", exact: true }).click();
  await expect(page.getByRole("img", { name: /Frozen calibration frame/ })).toBeVisible();
  expect(await page.getByRole("img", { name: /Frozen calibration frame/ }).evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(320);
  await expect(page.locator("details.room-manual-calibration summary")).toHaveText("Camera calibration from floor points");
  await page.getByRole("button", { name: "Cancel matching", exact: true }).click();

  geometry = "g2";
  await expect(page.locator(".room-lhc-stale")).toContainText("Stale: the camera's image geometry changed", { timeout: 5000 });
  await expect(page.locator(".room-lhc-stale").getByRole("button", { name: "Locate again" })).toBeVisible();

  // Leaving the page stops the snapshot polling.
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide")));
  const count = snapshots.length;
  await page.waitForTimeout(2500);
  expect(snapshots.length).toBeLessThanOrEqual(count + 1);
});

test("a commanded PTZ camera: locating waits for it to settle, and only a new commanded position makes the pose stale", async ({ page }) => {
  const jpeg = await testJpeg(page);
  await reconstructedRoom(page);
  let revision = "c1";
  const commanded = () => ({ ...lhcCamera("cam-1", "online", "g1"), name: "Feelworld PTZ", kind: "ptz", capabilities: { snapshot: true, stream: false, ptz_telemetry: true },
    ptz: { moving: null, pan: 0.13, tilt: 0, zoom: 0, units: "device_native", observed_at: "2026-12-07T20:10:25Z", state_revision: revision, source: "commanded" } });
  const locates: number[] = [];
  await page.route(url => url.pathname.startsWith("/v1/rooms/lhc/"), route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/v1/rooms/lhc/rooms") return route.fulfill({ json: { schema_version: 1, rooms: [{ room_id: "room-1", name: "Open space" }] } });
    if (path === "/v1/rooms/lhc/config") return route.fulfill({ json: { snapshotIntervalMs: 100, trackingFps: 5, localizerEnabled: true } });
    if (path === "/v1/rooms/lhc/rooms/room-1/cameras") return route.fulfill({ json: { schema_version: 1, cameras: [commanded()] } });
    if (path === "/v1/rooms/lhc/rooms/room-1/cameras/cam-1/state") return route.fulfill({ json: { schema_version: 1, server_time: new Date().toISOString(), ...commanded() } });
    if (path === "/v1/rooms/lhc/rooms/room-1/cameras/cam-1/snapshot") return route.fulfill({ body: jpeg, contentType: "image/jpeg", headers: { "X-Frame-Id": `f-${Date.now()}`, "X-Capture-Timestamp": new Date().toISOString(), "X-Geometry-Revision": "g1" } });
    return route.fulfill({ status: 404, json: { message: "Unknown", code: "NOT_FOUND" } });
  });
  await page.route("**/v1/rooms/jobs/legacy-reconstructed/lhc-link", route => route.fulfill({ json: { lhcRoomId: "room-1" } }));
  await page.route("**/v1/rooms/jobs/legacy-reconstructed/tracking/cameras", route => route.fulfill({ json: [{ ...savedLhcCamera, name: "Feelworld PTZ", ptzStateRevision: "c1" }] }));
  await page.route("**/v1/rooms/jobs/legacy-reconstructed/tracking/alignments/lhc", route => {
    locates.push(Date.now());
    return route.fulfill({ status: 409, headers: { "Retry-After": "3" }, json: { message: "PTZ was moved recently; waiting for it to settle (3 s left).", code: "CAMERA_MOVING", retryable: true, retryAfterSeconds: 3 } });
  });

  await page.goto("/#room-tracking?job=legacy-reconstructed");
  const source = page.getByRole("group", { name: "Camera source" });
  await expect(source).toBeVisible({ timeout: 15000 });
  await source.getByRole("button", { name: "LHC room", exact: true }).click();
  await page.getByRole("checkbox", { name: "Use LHC camera Feelworld PTZ" }).check();
  await expect(page.getByRole("button", { name: "Start camera", exact: true })).toBeEnabled({ timeout: 15000 });
  // Commanded telemetry (moving always null) with the saved revision is not stale.
  await expect(page.locator(".room-lhc-stale")).toHaveCount(0);
  await page.getByRole("button", { name: "Start camera", exact: true }).click();
  await expect(page.locator(".room-lhc-frame")).toBeVisible({ timeout: 10000 });
  const locate = page.getByRole("button", { name: "Automatically locate camera", exact: true });
  await expect(locate).toBeEnabled();
  await locate.click();
  await expect(page.getByText("PTZ was moved recently; waiting for it to settle (3 s left).").first()).toBeVisible();
  const retry = page.getByRole("button", { name: /^Retry in \d s$/ });
  await expect(retry).toBeDisabled();
  await expect(page.locator(".room-lhc-settling")).toContainText(/waiting \d s, then retry/);
  await expect(page.getByRole("button", { name: "Automatically locate camera", exact: true })).toBeEnabled({ timeout: 6000 });
  expect(locates.length).toBe(1);

  revision = "c2";
  await expect(page.locator(".room-lhc-stale")).toContainText("Stale: the PTZ camera was sent to another position.", { timeout: 8000 });
});
