import { afterEach, describe, expect, it, vi } from "vitest";
import { cameras, config, LEGACY_RATES, lhcError, linkedRoom, locate, parseCamera, parseCameras, parseRooms, rates, retryDelay, rooms, poseCheck, ptzPoseTolerance, samePose, savedFor, selectable, setRates, snapshot, staleReason, TOKEN_REJECTED, trackingIntervalMs, LhcError } from "./lhc";

const SNAPSHOT_SPACING_MS = LEGACY_RATES.snapshotIntervalMs;

// Shaped like contracts/lhc/openapi-v1.yaml (Camera schema).
const camera = (overrides: Record<string, unknown> = {}) => ({
  room_id: "room-1", camera_id: "cam-1", name: "Door", kind: "ptz", source_type: "ip", status: "online", last_frame_at: "2026-12-06T10:00:00Z",
  capabilities: { snapshot: true, stream: false, ptz_telemetry: true },
  video: { width: 1280, height: 720, fps: 2, geometry_revision: "g1" }, intrinsics: null,
  ptz: { moving: false, pan: 0.5, tilt: null, zoom: 1, units: "device_native", observed_at: null, state_revision: "p1", source: "measured" }, ...overrides,
});
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

describe("LHC payloads", () => {
  it("reads rooms and rejects other contract versions", () => {
    expect(parseRooms({ schema_version: 1, rooms: [{ room_id: "room-1", name: "Lab" }, { name: "no id" }] })).toEqual([{ roomId: "room-1", name: "Lab" }]);
    expect(() => parseRooms({ schema_version: 2, rooms: [] })).toThrow(/version/);
    expect(() => parseRooms({ id: "job" })).toThrow(LhcError);
  });
  it("keeps nulls and reads snake_case or camelCase", () => {
    const parsed = parseCamera({ schema_version: 1, server_time: "2026-12-06T10:00:01Z", ...camera({ last_frame_at: null, video: { width: null, height: null, fps: null, geometry_revision: null } }) });
    expect(parsed).toMatchObject({ cameraId: "cam-1", kind: "ptz", status: "online", lastFrameAt: null, serverTime: "2026-12-06T10:00:01Z",
      video: { width: null, height: null, fps: null, geometryRevision: null }, ptz: { moving: false, tilt: null, observedAt: null, stateRevision: "p1", source: "measured" }, capabilities: { ptzTelemetry: true } });
    expect(parseCamera({ cameraId: "cam-2", name: "B", kind: "fixed", status: "offline", lastFrameAt: null, capabilities: { snapshot: true }, video: { geometryRevision: "x" }, ptz: { moving: null } }))
      .toMatchObject({ cameraId: "cam-2", status: "offline", video: { geometryRevision: "x", width: null }, ptz: { moving: null, source: "unknown" } });
    expect(parseCamera(camera({ status: "exploded" })).status).toBe("unknown");
    expect(() => parseCamera({ name: "no id" })).toThrow(LhcError);
  });
  it("drops malformed cameras from a list and disables offline, unknown and snapshot-less ones", () => {
    const list = parseCameras({ schema_version: 1, cameras: [camera(), camera({ camera_id: "cam-2", status: "offline" }), camera({ camera_id: "cam-3", status: "unknown" }), camera({ camera_id: "cam-4", status: "degraded" }),
      camera({ camera_id: "cam-5", capabilities: { snapshot: false, stream: false, ptz_telemetry: false } }), { broken: true }] });
    expect(list.map(item => item.cameraId)).toEqual(["cam-1", "cam-2", "cam-3", "cam-4", "cam-5"]);
    expect(list.filter(selectable).map(item => item.cameraId)).toEqual(["cam-1", "cam-4"]);
  });
  it("marks a saved pose stale on geometry or PTZ change", () => {
    const base = parseCamera(camera());
    expect(staleReason(base, { geometryRevision: "g1", ptzStateRevision: "p1" })).toBeNull();
    expect(staleReason(parseCamera(camera({ video: { width: 640, height: 480, fps: 2, geometry_revision: "g2" } })), { geometryRevision: "g1" })).toMatch(/geometry changed/);
    expect(staleReason(parseCamera(camera({ ptz: { ...camera().ptz, moving: true } })), { geometryRevision: "g1" })).toMatch(/moving/);
    expect(staleReason(parseCamera(camera({ ptz: { ...camera().ptz, state_revision: "p2" } })), { geometryRevision: "g1", ptzStateRevision: "p1" })).toMatch(/moved/);
    // Unknown revisions cannot prove a change.
    expect(staleReason(parseCamera(camera({ video: { width: 1, height: 1, fps: null, geometry_revision: null } })), { geometryRevision: "g1" })).toBeNull();
    expect(staleReason(base, null)).toBeNull();
  });
  it("treats PTZ telemetry that cannot prove a still camera as stale", () => {
    const ptz = (overrides: Record<string, unknown>) => parseCamera(camera({ ptz: { ...camera().ptz, ...overrides } }));
    expect(staleReason(ptz({ moving: null, source: "unknown", state_revision: null }), { geometryRevision: "g1", ptzStateRevision: "p1" })).toMatch(/PTZ state unknown/);
    expect(staleReason(ptz({ source: "commanded", state_revision: null }), { geometryRevision: "g1", ptzStateRevision: "p1" })).toMatch(/PTZ state unknown/);
    expect(staleReason(ptz({ state_revision: null }), { geometryRevision: "g1", ptzStateRevision: "p1" })).toMatch(/PTZ state unknown/);
    expect(staleReason(ptz({}), { geometryRevision: "g1", ptzStateRevision: "p1" })).toBeNull();
    // A fixed camera has no PTZ telemetry to prove.
    expect(staleReason(parseCamera(camera({ kind: "fixed", ptz: { moving: null, source: "unknown", state_revision: null } })), { geometryRevision: "g1" })).toBeNull();
  });
  it("holds positions on moving or unknown telemetry and accepts a churned measured revision at the same pan/tilt", () => {
    const ptz = (overrides: Record<string, unknown>) => parseCamera(camera({ ptz: { ...camera().ptz, pan: 10, tilt: 5, ...overrides } }));
    const saved = { geometryRevision: "g1", ptzStateRevision: "p1", ptzPose: { pan: 10, tilt: 5, zoom: 1, source: "measured" } };
    expect(poseCheck(ptz({ state_revision: "p2", pan: 10.15, tilt: 4.9 }), saved)).toEqual({ state: "ok" });
    expect(samePose(ptz({ state_revision: "p2", pan: 10.15 }), saved, 0.1)).toBe(false);
    expect(poseCheck(ptz({ state_revision: "p2", pan: 11 }), saved)).toMatchObject({ state: "stale", reason: expect.stringMatching(/moved/) });
    expect(poseCheck(ptz({ state_revision: "p2", zoom: 2 }), saved).state).toBe("stale");
    expect(poseCheck(ptz({ state_revision: "p2" }), { ...saved, ptzPose: null }).state).toBe("stale");
    // LHC's 1-3 s transient (moving null, other revision) and a moving camera pause placement but keep the calibration.
    expect(poseCheck(ptz({ moving: null, state_revision: "px" }), saved)).toMatchObject({ state: "hold", reason: expect.stringMatching(/PTZ state unknown/) });
    expect(poseCheck(ptz({ moving: true, state_revision: "px" }), saved)).toMatchObject({ state: "hold", reason: expect.stringMatching(/moving/) });
    expect(poseCheck(parseCamera(camera({ video: { width: 1, height: 1, fps: 2, geometry_revision: "g2" }, ptz: { ...camera().ptz, moving: null } })), saved).state).toBe("stale");
  });
  it("judges a commanded PTZ camera by its commanded revision only (moving is always null there)", () => {
    const commanded = (revision: string | null) => parseCamera(camera({ ptz: { moving: null, pan: 0.13, tilt: 0, zoom: 0, units: "device_native", observed_at: "2026-12-07T20:10:25Z", state_revision: revision, source: "commanded" } }));
    expect(staleReason(commanded("c1"), { geometryRevision: "g1", ptzStateRevision: "c1" })).toBeNull();
    expect(staleReason(commanded("c2"), { geometryRevision: "g1", ptzStateRevision: "c1" })).toMatch(/sent to another position/);
    expect(staleReason(commanded(null), { geometryRevision: "g1", ptzStateRevision: "c1" })).toMatch(/PTZ state unknown/);
    expect(staleReason(parseCamera(camera({ video: { width: 1280, height: 720, fps: 13, geometry_revision: "g2" }, ptz: commanded("c1").ptz })), { geometryRevision: "g1", ptzStateRevision: "c1" })).toMatch(/geometry/);
    // Measured cameras keep the strict rules: a measured camera without moving=false is stale.
    expect(staleReason(parseCamera(camera({ ptz: { ...camera().ptz, moving: null } })), { geometryRevision: "g1", ptzStateRevision: "p1" })).toMatch(/PTZ state unknown/);
  });
  it("matches saved cameras by LHC room and camera", () => {
    const saved = { id: "s", name: "Door", sceneVersion: 1, revision: "r", imageWidth: 320, imageHeight: 240, points: [], homography: [], updatedAt: "", fitErrorMeters: 0, source: "lhc" as const, lhcRoomId: "room-1", lhcCameraId: "cam-1" };
    expect(savedFor(saved, "room-1", "cam-1")).toBe(true);
    expect(savedFor(saved, "room-2", "cam-1")).toBe(false);
    expect(savedFor(saved, "room-1", "cam-2")).toBe(false);
  });
});

describe("LHC errors", () => {
  it("maps statuses to what the UI does", () => {
    expect(lhcError(404, { message: "x", code: "LHC_NOT_CONFIGURED" }).kind).toBe("not_configured");
    expect(lhcError(503, { schema_version: 1, error: { code: "CAMERA_OFFLINE", message: "offline", retryable: true, request_id: "r" } })).toMatchObject({ kind: "unavailable", message: "Camera offline, retrying.", retryable: true });
    expect(lhcError(504, { code: "SOURCE_TIMEOUT" })).toMatchObject({ kind: "unavailable", message: "LHC source timeout, retrying." });
    expect(lhcError(503, { code: "FRAME_STALE" }).kind).toBe("stale");
    expect(lhcError(429, {}).kind).toBe("rate_limited");
    expect(lhcError(400, { message: "Bad id" })).toMatchObject({ kind: "other", message: "Bad id", retryable: false });
  });
  it("maps by code first, then by the retryable flag", () => {
    expect(lhcError(502, { code: "LHC_UNAUTHORIZED" })).toMatchObject({ kind: "token", message: TOKEN_REJECTED });
    expect(lhcError(502, { code: "LHC_TOKEN_UNAVAILABLE", retryable: true })).toMatchObject({ kind: "token", message: TOKEN_REJECTED });
    expect(lhcError(502, { code: "LHC_UNAVAILABLE", retryable: true })).toMatchObject({ kind: "unavailable", retryable: true });
    expect(lhcError(503, { code: "LHC_BUSY", retryable: true })).toMatchObject({ kind: "unavailable" });
    expect(lhcError(502, { code: "LHC_FORBIDDEN" })).toMatchObject({ kind: "other", message: "LHC token lacks permission for this camera.", retryable: false });
    expect(lhcError(502, { code: "INVALID_FRAME", message: "internal detail" })).toMatchObject({ kind: "other", retryable: false });
    expect(lhcError(400, { code: "LHC_REQUEST_REJECTED" }).message).not.toMatch(/internal/);
    expect(lhcError(502, { code: "LHC_CONTRACT_UNSUPPORTED", message: "LHC contract version unsupported." }).message).toMatch(/contract/);
    // Unknown codes: the server's retryable flag decides; a plain 502 is not a token problem.
    expect(lhcError(502, { code: "SOMETHING_NEW", message: "Busy", retryable: true })).toMatchObject({ kind: "unavailable", retryable: true });
    expect(lhcError(502, { message: "Bad gateway" })).toMatchObject({ kind: "other", message: "Bad gateway" });
    expect(lhcError(403, { code: "LHC_FORBIDDEN_ACCOUNT", message: "Admins only" })).toMatchObject({ kind: "forbidden_account", hidesSource: true });
    expect(lhcError(404, { code: "LHC_NOT_CONFIGURED" }).hidesSource).toBe(true);
    expect(lhcError(404, { message: "Not Found" }).hidesSource).toBe(true);
    expect(lhcError(404, { code: "NOT_FOUND" }).hidesSource).toBe(false);
    expect(lhcError(502, { code: "LHC_UNAUTHORIZED" }).hidesSource).toBe(false);
    expect(lhcError(200, "not json").hidesSource).toBe(false);
  });
  it("passes the settle countdown of a moving PTZ camera and a missing localizer on", () => {
    const moving = lhcError(409, { code: "CAMERA_MOVING", message: "PTZ was moved recently; waiting for it to settle (9 s left).", retryable: true, retryAfterSeconds: 9 });
    expect(moving).toMatchObject({ kind: "moving", retryable: true, retryAfterMs: 9000, message: "PTZ was moved recently; waiting for it to settle (9 s left)." });
    expect(retryDelay(moving, 1)).toBe(9000);
    expect(lhcError(409, { code: "LOCALIZER_UNAVAILABLE", message: "No localizer.", retryable: false })).toMatchObject({ kind: "localizer_unavailable", retryable: false, message: "No localizer." });
    expect(lhcError(409, { code: "GEOMETRY_UNKNOWN", retryable: true }).kind).toBe("other");
  });
  it("honours the server's Retry-After", () => {
    expect(retryDelay(lhcError(429, { code: "RATE_LIMITED", retryAfterSeconds: 4 }), 1)).toBe(4000);
    expect(retryDelay(lhcError(429, { code: "RATE_LIMITED" }, "7"), 1)).toBe(7000);
    expect(retryDelay(lhcError(429, { code: "RATE_LIMITED", retryAfterSeconds: 4 }), 2)).toBe(10000);
    expect(retryDelay(lhcError(503, { code: "LHC_BUSY", retryAfterSeconds: 3 }), 1)).toBe(3000);
  });
  it("waits at least 1 s after 429 and 10 s when it repeats", () => {
    const limited = lhcError(429, {});
    expect(retryDelay(limited, 1)).toBe(1000);
    expect(retryDelay(limited, 2)).toBe(10000);
    expect(retryDelay(lhcError(503, {}), 1)).toBe(2000);
    expect(retryDelay(lhcError(503, {}), 9)).toBe(10000);
  });
});

describe("LHC requests through the room API", () => {
  afterEach(() => { vi.unstubAllGlobals(); setRates(null); });
  it("reads the advertised rates, and keeps the legacy pace with an older room service", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ snapshotIntervalMs: 100, trackingFps: 5, localizerEnabled: false, ptzPoseTolerance: 0.3 })));
    expect(await config()).toEqual({ snapshotIntervalMs: 100, trackingFps: 5, localizerEnabled: false });
    expect(ptzPoseTolerance()).toBe(0.3);
    expect(rates()).toEqual({ snapshotIntervalMs: 100, trackingFps: 5 });expect(trackingIntervalMs()).toBe(200);
    vi.stubGlobal("fetch", vi.fn(async () => json({ message: "Not Found" }, 404)));
    expect(await config()).toMatchObject({ ...LEGACY_RATES, localizerEnabled: true });
    expect(rates()).toEqual(LEGACY_RATES);
    vi.stubGlobal("fetch", vi.fn(async () => json({ message: "Admins only", code: "LHC_FORBIDDEN_ACCOUNT" }, 403)));
    await expect(config()).rejects.toMatchObject({ kind: "forbidden_account" });
  });
  it("keeps one snapshot request per camera in flight and spaces them by the advertised interval", async () => {
    // Reading a Response body takes real event-loop turns: only timers and the clock are fake, and time advances in small steps.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const run = async (ms: number) => { for (let t = 0; t < ms; t += 10) { await vi.advanceTimersByTimeAsync(10); await new Promise(resolve => setImmediate(resolve)); } };
    try {
      setRates({ snapshotIntervalMs: 100, trackingFps: 5 });
      let inFlight = 0, most = 0; const started: number[] = [], ended: number[] = [];
      vi.stubGlobal("fetch", vi.fn(async () => {
        started.push(Date.now()); most = Math.max(most, ++inFlight);
        await new Promise(resolve => setTimeout(resolve, 30)); inFlight--; ended.push(Date.now());
        return new Response(new Blob([new Uint8Array([255, 216])]), { headers: { "X-Frame-Id": `f${started.length}`, "X-Capture-Timestamp": new Date(Date.now() - 120).toISOString(), "X-Frame-Age-Ms": "90" } });
      }));
      // A slot and a thumbnail of the same camera asking at once: queued, not parallel.
      const all = Promise.all([snapshot("room-8", "cam-8"), snapshot("room-8", "cam-8"), snapshot("room-8", "cam-8")]);
      await run(1000);
      const frames = await all;
      expect(most).toBe(1);
      expect(frames.map(frame => frame.frameId)).toEqual(["f1", "f2", "f3"]);
      for (let i = 1; i < started.length; i++) expect(started[i] - ended[i - 1]).toBeGreaterThanOrEqual(100);
      expect(frames[0]).toMatchObject({ ageMs: 120, proxyAgeMs: 90 });
      // Another camera does not wait for this one.
      const otherStart = started.length, other = snapshot("room-8", "cam-9"); await run(200);
      expect(started.length).toBe(otherStart + 1);
      expect((await other).frameId).toBe("f4");
    } finally { vi.useRealTimers(); }
  });
  it("calls the proxy paths and passes snapshot headers on", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/lhc/rooms")) return json({ schema_version: 1, rooms: [{ room_id: "room-1", name: "Lab" }] });
      if (url.includes("/cameras?status=online")) return json({ schema_version: 1, cameras: [camera()] });
      if (url.endsWith("/snapshot")) return new Response(new Blob([new Uint8Array([255, 216])], { type: "image/jpeg" }), { headers: { "X-Frame-Id": "f7", "X-Capture-Timestamp": "2026-12-06T10:00:00Z", "X-Timestamp-Source": "ingest", "X-Geometry-Revision": "g1" } });
      if (url.endsWith("/alignments/lhc")) return json({ id: "a1", state: "QUEUED", stage: "queued", error: null, createdAt: "2026-12-06T10:00:00Z" });
      return json({ message: "nope" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);
    expect(await rooms()).toEqual([{ roomId: "room-1", name: "Lab" }]);
    expect((await cameras("room-1", undefined, true))[0].cameraId).toBe("cam-1");
    const frame = await snapshot("room-1", "cam-1");
    expect(frame).toMatchObject({ frameId: "f7", timestampSource: "ingest", geometryRevision: "g1", ptzStateRevision: null });
    expect((await locate("job 1", { lhcCameraId: "cam-1", name: "Door", cameraId: null })).id).toBe("a1");
    const urls = fetchMock.mock.calls.map(call => String(call[0]));
    expect(urls).toEqual(["/v1/rooms/lhc/rooms", "/v1/rooms/lhc/rooms/room-1/cameras?status=online", "/v1/rooms/lhc/rooms/room-1/cameras/cam-1/snapshot", "/v1/rooms/jobs/job%201/tracking/alignments/lhc"]);
    expect(JSON.parse(String(fetchMock.mock.calls[3][1]?.body))).toEqual({ lhcCameraId: "cam-1", name: "Door" });
  });
  it("reads the link: null only when not linked, other failures are errors", async () => {
    let answer = json({ message: "Not linked", code: "LHC_NOT_LINKED" }, 404);
    vi.stubGlobal("fetch", vi.fn(async () => answer.clone()));
    expect(await linkedRoom("job-1")).toBeNull();
    answer = json({ jobId: "job-1", lhcRoomId: "room-2", linkedAt: "2026-12-07T10:00:00Z" });
    expect(await linkedRoom("job-1")).toBe("room-2");
    answer = json({ message: "Admins only", code: "LHC_FORBIDDEN_ACCOUNT" }, 403);
    await expect(linkedRoom("job-1")).rejects.toMatchObject({ kind: "forbidden_account" });
    answer = json({ message: "Room service or storage is unavailable." }, 503);
    await expect(linkedRoom("job-1")).rejects.toBeInstanceOf(LhcError);
  });
  it("waits the spacing after the previous snapshot of a camera ended, and reads Retry-After of a refused one", async () => {
    vi.useFakeTimers();
    try {
      const started: number[] = [];
      vi.stubGlobal("fetch", vi.fn(async () => {
        started.push(Date.now());
        await new Promise(resolve => setTimeout(resolve, 400));
        return started.length === 2 ? json({ message: "Too many", code: "RATE_LIMITED", retryable: true }, 429, { "Retry-After": "3" }) : new Response(new Blob([new Uint8Array([255, 216])]));
      }));
      const first = snapshot("room-9", "cam-9");
      await vi.advanceTimersByTimeAsync(400); await first;
      const second = snapshot("room-9", "cam-9").catch(error => error);
      await vi.advanceTimersByTimeAsync(SNAPSHOT_SPACING_MS + 400);
      expect(started[1] - started[0]).toBeGreaterThanOrEqual(400 + SNAPSHOT_SPACING_MS);
      expect(await second).toMatchObject({ kind: "rate_limited", retryAfterMs: 3000 });
    } finally { vi.useRealTimers(); }
  });
  it("turns proxied failures into LHC errors", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => String(input).endsWith("/snapshot") ? json({ message: "Camera offline", code: "CAMERA_OFFLINE", retryable: true }, 503) : json({ message: "LHC is not configured", code: "LHC_NOT_CONFIGURED" }, 404)));
    await expect(rooms()).rejects.toMatchObject({ kind: "not_configured" });
    await expect(snapshot("room-1", "cam-1")).rejects.toMatchObject({ kind: "unavailable", message: "Camera offline, retrying." });
  });
});
