import { afterEach, describe, expect, it, vi } from "vitest";
import { cameras, lhcError, locate, parseCamera, parseCameras, parseRooms, retryDelay, rooms, selectable, snapshot, staleReason, TOKEN_REJECTED, LhcError } from "./lhc";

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
});

describe("LHC errors", () => {
  it("maps statuses to what the UI does", () => {
    expect(lhcError(404, { message: "x", code: "LHC_NOT_CONFIGURED" }).kind).toBe("not_configured");
    expect(lhcError(503, { schema_version: 1, error: { code: "CAMERA_OFFLINE", message: "offline", retryable: true, request_id: "r" } })).toMatchObject({ kind: "unavailable", message: "Camera offline, retrying.", retryable: true });
    expect(lhcError(504, { code: "SOURCE_TIMEOUT" })).toMatchObject({ kind: "unavailable", message: "LHC source timeout, retrying." });
    expect(lhcError(503, { code: "FRAME_STALE" }).kind).toBe("stale");
    expect(lhcError(429, {}).kind).toBe("rate_limited");
    expect(lhcError(502, { message: "Bad gateway" }).message).toBe(TOKEN_REJECTED);
    expect(lhcError(502, { message: "LHC contract version unsupported" }).message).toMatch(/contract/);
    expect(lhcError(400, { message: "Bad id" })).toMatchObject({ kind: "other", message: "Bad id", retryable: false });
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
  afterEach(() => { vi.unstubAllGlobals(); });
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
  it("turns proxied failures into LHC errors", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => String(input).endsWith("/snapshot") ? json({ message: "Camera offline", code: "CAMERA_OFFLINE", retryable: true }, 503) : json({ message: "LHC is not configured", code: "LHC_NOT_CONFIGURED" }, 404)));
    await expect(rooms()).rejects.toMatchObject({ kind: "not_configured" });
    await expect(snapshot("room-1", "cam-1")).rejects.toMatchObject({ kind: "unavailable", message: "Camera offline, retrying." });
  });
});
