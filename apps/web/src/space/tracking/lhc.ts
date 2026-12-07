import { request, RoomServiceError } from "../api";
import type { CameraAlignment } from "./api";
import type { CameraCalibration } from "./types";

/** Every call the web makes for LHC cameras: the room API proxies LHC (the LHC token never reaches the browser). */
const lhcBase = "/v1/rooms/lhc";
const jobPath = (jobId: string) => `/v1/rooms/jobs/${encodeURIComponent(jobId)}`;
const roomPath = (roomId: string) => `${lhcBase}/rooms/${encodeURIComponent(roomId)}`;
const cameraPath = (roomId: string, cameraId: string) => `${roomPath(roomId)}/cameras/${encodeURIComponent(cameraId)}`;

export type LhcRoom = { roomId: string; name: string };
export type LhcStatus = "online" | "degraded" | "offline" | "unknown";
/** LHC contract v1 camera (`/cameras` item or `/state`), camelCased; every nullable contract field stays null when LHC sends null. */
export type LhcCamera = {
  roomId: string; cameraId: string; name: string; kind: "fixed" | "ptz"; sourceType: string; status: LhcStatus; lastFrameAt: string | null;
  capabilities: { snapshot: boolean; stream: boolean; ptzTelemetry: boolean };
  video: { width: number | null; height: number | null; fps: number | null; geometryRevision: string | null };
  ptz: { moving: boolean | null; pan: number | null; tilt: number | null; zoom: number | null; observedAt: string | null; stateRevision: string | null; source: "measured" | "commanded" | "unknown" };
  serverTime?: string | null;
};
/**
 * One proxied snapshot. Never stored by the web (no localStorage, IndexedDB or Cache API): LHC frames may show people. `ageMs` = this
 * browser's receive time minus X-Capture-Timestamp (LHC ingest time, includes clock offset), `proxyAgeMs` = the age the room service saw.
 */
export type LhcFrame = { blob: Blob; frameId: string | null; capturedAt: string | null; timestampSource: string | null; geometryRevision: string | null; ptzStateRevision: string | null; ageMs?: number | null; proxyAgeMs?: number | null };
export type LhcErrorKind = "not_configured" | "forbidden_account" | "unavailable" | "rate_limited" | "token" | "stale" | "moving" | "localizer_unavailable" | "invalid" | "other";

export class LhcError extends Error {
  constructor(readonly kind: LhcErrorKind, text: string, readonly status: number, readonly code: string | null = null, readonly retryAfterMs = 0) { super(text); this.name = "LhcError"; }
  get retryable() { return this.kind === "unavailable" || this.kind === "rate_limited" || this.kind === "stale" || this.kind === "moving"; }
  /** This server has no LHC source for this account: not configured, an older room API (404 without a code), or the account may not use LHC. */
  get hidesSource() { return this.kind === "not_configured" || this.kind === "forbidden_account" || this.status === 404 && !this.code; }
}
export const TOKEN_REJECTED = "LHC token rejected — ask the LHC admin for a new token.";
/**
 * Maps a proxied LHC failure (our `{message, code, retryable, retryAfterSeconds}` or LHC's `{schema_version, error:{...}}`) to what the UI
 * does with it: by code first, then by the `retryable` flag. `retryAfterSeconds` (body or Retry-After header) sets the earliest retry.
 */
export function lhcError(status: number, body: unknown, retryAfterHeader?: string | null): LhcError {
  const data = record(body), nested = record(data?.error);
  const code = str(nested?.code ?? data?.code), text = str(nested?.message ?? data?.message), retryable = bool(nested?.retryable ?? data?.retryable);
  const after = num(data?.retryAfterSeconds) ?? (retryAfterHeader && /^\d{1,4}$/.test(retryAfterHeader.trim()) ? Number(retryAfterHeader.trim()) : null);
  const error = (kind: LhcErrorKind, message: string) => new LhcError(kind, message, status, code, kind === "rate_limited" || after !== null ? Math.max(0, (after ?? 1) * 1000) : 0);
  switch (code) {
    case "LHC_NOT_CONFIGURED": return error("not_configured", "LHC cameras are not configured on this server.");
    case "LHC_FORBIDDEN_ACCOUNT": return error("forbidden_account", text || "This account may not use LHC cameras.");
    case "LHC_UNAUTHORIZED": case "LHC_TOKEN_UNAVAILABLE": return error("token", TOKEN_REJECTED);
    case "LHC_FORBIDDEN": return error("other", "LHC token lacks permission for this camera.");
    case "LHC_UNAVAILABLE": case "LHC_BUSY": return error("unavailable", "LHC is unavailable right now, retrying.");
    case "FRAME_STALE": return error("stale", "Camera frames are stale (camera degraded), retrying.");
    case "CAMERA_OFFLINE": return error("unavailable", "Camera offline, retrying.");
    case "SOURCE_TIMEOUT": return error("unavailable", "LHC source timeout, retrying.");
    case "RATE_LIMITED": return error("rate_limited", "LHC request limit reached, waiting before the next request.");
    case "INVALID_FRAME": case "LHC_REQUEST_REJECTED": return error("other", "LHC could not serve this request. Try again later or choose another camera.");
    case "LHC_CONTRACT_UNSUPPORTED": return error("other", text || "LHC contract version unsupported.");
    case "STREAM_UNSUPPORTED": return error("other", "LHC offers no video stream yet; snapshot mode is used.");
    // A PTZ camera moved or is settling: the server says how long to wait (Retry-After).
    case "CAMERA_MOVING": return error("moving", text || "The camera is moving. Retry once it has stopped.");
    case "LOCALIZER_UNAVAILABLE": return error("localizer_unavailable", text || "Automatic camera location is not available on this server. Match four floor points instead.");
    case "GEOMETRY_UNKNOWN": return error("other", text || "LHC does not know this camera's image geometry right now. Retry later.");
  }
  if (status === 429) return error("rate_limited", "LHC request limit reached, waiting before the next request.");
  if (retryable === true || retryable === null && (status === 503 || status === 504)) return error("unavailable", status === 504 ? "LHC source timeout, retrying." : `LHC camera unavailable${text ? `: ${text}` : ""}, retrying.`);
  return error("other", text || `LHC request failed (${status}).`);
}
/** Delay before the next request after a failure: 429 waits ≥1 s (or the server's Retry-After), 10 s when repeated; unavailability backs off up to 10 s. */
export function retryDelay(error: LhcError, repeats: number): number {
  if (error.kind === "rate_limited") return Math.max(error.retryAfterMs, repeats > 1 ? 10000 : 1000);
  if (error.kind === "moving") return Math.max(error.retryAfterMs, 2000);
  if (error.kind === "unavailable" || error.kind === "stale") return Math.max(error.retryAfterMs, Math.min(10000, 2000 * 2 ** Math.max(0, repeats - 1)));
  return 10000;
}

const record = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const str = (value: unknown) => typeof value === "string" ? value : null;
const num = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : null;
const bool = (value: unknown) => typeof value === "boolean" ? value : null;
/** The proxy may pass LHC's snake_case through or camelCase it; both are read. */
const field = (data: Record<string, unknown> | undefined, snake: string) => data?.[snake] !== undefined ? data[snake] : data?.[snake.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase())];
const invalid = (what: string) => new LhcError("invalid", `LHC sent an invalid ${what}.`, 200);
const checkVersion = (data: Record<string, unknown> | undefined) => { const version = field(data, "schema_version"); if (version !== undefined && version !== 1) throw new LhcError("other", "LHC contract version unsupported.", 200); };

export function parseRooms(body: unknown): LhcRoom[] {
  const data = record(body); checkVersion(data);
  const rows = Array.isArray(body) ? body : field(data, "rooms");
  if (!Array.isArray(rows)) throw invalid("room list");
  return rows.flatMap(row => { const item = record(row), roomId = str(field(item, "room_id")); return roomId ? [{ roomId, name: str(field(item, "name")) || roomId }] : []; });
}
const statuses: LhcStatus[] = ["online", "degraded", "offline", "unknown"];
export function parseCamera(body: unknown): LhcCamera {
  const data = record(body); checkVersion(data);
  const cameraId = str(field(data, "camera_id"));
  if (!data || !cameraId) throw invalid("camera");
  const capabilities = record(field(data, "capabilities")), video = record(field(data, "video")), ptz = record(field(data, "ptz"));
  const status = str(field(data, "status")) as LhcStatus, kind = field(data, "kind") === "ptz" ? "ptz" : "fixed", ptzSource = str(field(ptz, "source"));
  return { roomId: str(field(data, "room_id")) ?? "", cameraId, name: str(field(data, "name")) || cameraId, kind, sourceType: str(field(data, "source_type")) ?? "unknown",
    status: statuses.includes(status) ? status : "unknown", lastFrameAt: str(field(data, "last_frame_at")),
    capabilities: { snapshot: bool(field(capabilities, "snapshot")) ?? false, stream: bool(field(capabilities, "stream")) ?? false, ptzTelemetry: bool(field(capabilities, "ptz_telemetry")) ?? false },
    video: { width: num(field(video, "width")), height: num(field(video, "height")), fps: num(field(video, "fps")), geometryRevision: str(field(video, "geometry_revision")) },
    ptz: { moving: bool(field(ptz, "moving")), pan: num(field(ptz, "pan")), tilt: num(field(ptz, "tilt")), zoom: num(field(ptz, "zoom")), observedAt: str(field(ptz, "observed_at")), stateRevision: str(field(ptz, "state_revision")),
      source: ptzSource === "measured" || ptzSource === "commanded" ? ptzSource : "unknown" },
    ...(field(data, "server_time") !== undefined ? { serverTime: str(field(data, "server_time")) } : {}) };
}
export function parseCameras(body: unknown): LhcCamera[] {
  const data = record(body); checkVersion(data);
  const rows = Array.isArray(body) ? body : field(data, "cameras");
  if (!Array.isArray(rows)) throw invalid("camera list");
  return rows.flatMap(row => { try { return [parseCamera(row)]; } catch { return []; } });
}
/** Offline/unknown cameras, and cameras that give no snapshots, cannot be selected. */
export const selectable = (camera: LhcCamera) => (camera.status === "online" || camera.status === "degraded") && camera.capabilities.snapshot;

/** PTZ pose a camera was located or frozen at ({pan, tilt, zoom, source} of its LHC /state). */
export type PtzPose = { pan: number | null; tilt: number | null; zoom: number | null; source?: string | null };
export type PoseBaseline = { geometryRevision?: string | null; ptzStateRevision?: string | null; ptzPose?: PtzPose | null };
/** Pan/tilt difference (LHC device units) that is still the same measured pose; the room service advertises it (`ptzPoseTolerance`). */
let poseTolerance = 0.2;
export const ptzPoseTolerance = () => poseTolerance;
export const ptzPose = (camera: LhcCamera): PtzPose => ({ pan: camera.ptz.pan, tilt: camera.ptz.tilt, zoom: camera.ptz.zoom, source: camera.ptz.source });
/**
 * Whether a still, measured PTZ is at the saved pose: the same revision, or (LHC's measured state_revision changes for 1-3 s after idle
 * polling although nothing moved) pan and tilt within the tolerance and the same zoom. Mirrors the room service's PtzPose.same.
 */
export function samePose(camera: LhcCamera, baseline: PoseBaseline, tolerance = poseTolerance): boolean {
  if (baseline.ptzStateRevision && camera.ptz.stateRevision === baseline.ptzStateRevision) return true;
  const saved = baseline.ptzPose, near = (a: number | null | undefined, b: number | null) => a != null && b != null && Math.abs(a - b) <= tolerance;
  return !!saved && camera.ptz.source === "measured" && camera.ptz.moving === false && near(saved.pan, camera.ptz.pan) && near(saved.tilt, camera.ptz.tilt) && (saved.zoom ?? null) === camera.ptz.zoom;
}
/**
 * Whether a saved LHC camera pose still holds: "ok"; "hold" while PTZ telemetry is moving or unknown (positions pause, the calibration is
 * kept: LHC's short telemetry transients are not moves); "stale" when the geometry changed or the camera is still at another pose.
 */
export type PoseCheck = { state: "ok" } | { state: "hold" | "stale"; reason: string };
export function poseCheck(camera: LhcCamera | null | undefined, baseline: PoseBaseline | null | undefined): PoseCheck {
  if (!camera || !baseline) return { state: "ok" };
  if (baseline.geometryRevision && camera.video.geometryRevision && camera.video.geometryRevision !== baseline.geometryRevision) return { state: "stale", reason: "Stale: the camera's image geometry changed (resolution, crop or lens)." };
  if (camera.kind !== "ptz") return { state: "ok" };
  // Commanded PTZ (LHC reports where the camera was sent; moving is always null): only a new commanded revision means it moved.
  if (camera.ptz.source === "commanded" && camera.ptz.stateRevision)
    return baseline.ptzStateRevision && camera.ptz.stateRevision !== baseline.ptzStateRevision ? { state: "stale", reason: "Stale: the PTZ camera was sent to another position." } : { state: "ok" };
  if (camera.ptz.moving === true) return { state: "hold", reason: "Stale: the PTZ camera is moving." };
  // Unknown, commanded or unrevisioned PTZ telemetry never confirms a still camera (same rule as the room service's locate/floor points).
  if (camera.ptz.moving !== false || camera.ptz.source !== "measured" || !camera.ptz.stateRevision) return { state: "hold", reason: "Stale: PTZ state unknown — LHC cannot confirm this camera is still." };
  if (baseline.ptzStateRevision && !samePose(camera, baseline)) return { state: "stale", reason: "Stale: the PTZ camera moved to another position." };
  return { state: "ok" };
}
/** Why a saved LHC camera pose does not hold right now (moving/unknown PTZ included), or null. */
export function staleReason(camera: LhcCamera | null | undefined, baseline: PoseBaseline | null | undefined): string | null {
  const check = poseCheck(camera, baseline);
  return check.state === "ok" ? null : check.reason;
}
/** Fields a saved camera keeps for an LHC source; older room services do not know them, so browser cameras never send them. */
export const lhcCameraFields = (cameraId: string, frame: { geometryRevision: string | null; ptzStateRevision: string | null; ptzPose?: PtzPose | null; capturedAt?: string | null }) =>
  ({ source: "lhc" as const, lhcCameraId: cameraId, geometryRevision: frame.geometryRevision, ptzStateRevision: frame.ptzStateRevision,
    ...(frame.ptzPose ? { ptzPose: frame.ptzPose } : {}), ...(frame.capturedAt ? { frameCapturedAt: frame.capturedAt } : {}) });
export const isLhcCamera = (camera: CameraCalibration) => camera.source === "lhc" || !!camera.lhcCameraId;
/** A saved camera is an LHC camera of one LHC room: after relinking the room, cameras of the previous LHC room do not match. */
export const savedFor = (camera: CameraCalibration, roomId: string, cameraId: string) => camera.lhcRoomId === roomId && camera.lhcCameraId === cameraId;

const lhcRequest = async <T>(path: string, body?: unknown, signal?: AbortSignal, method?: "PUT" | "DELETE", timeoutMs?: number): Promise<T> => {
  try { return await request<T>(path, body, signal, method, timeoutMs); }
  catch (error) {
    if (signal?.aborted) throw error;
    if (error instanceof RoomServiceError) throw lhcError(error.status, { ...error.body, message: error.message, code: error.code }, error.retryAfter);
    throw new LhcError("unavailable", "Cannot reach the room service, retrying.", 0);
  }
};
export const rooms = async (signal?: AbortSignal) => parseRooms(await lhcRequest<unknown>(`${lhcBase}/rooms`, undefined, signal));
export const cameras = async (roomId: string, signal?: AbortSignal, onlineOnly = false) => parseCameras(await lhcRequest<unknown>(`${roomPath(roomId)}/cameras${onlineOnly ? "?status=online" : ""}`, undefined, signal));
export const cameraState = async (roomId: string, cameraId: string, signal?: AbortSignal) => parseCamera(await lhcRequest<unknown>(`${cameraPath(roomId, cameraId)}/state`, undefined, signal));
/**
 * Rates the room service advertises (`GET /v1/rooms/lhc/config`): its per-camera snapshot spacing (it answers from its copy within it) and
 * the tracking rate. Until they are known, and with an older room service, the old pace of one snapshot per 1.25 s holds.
 */
export type LhcRates = { snapshotIntervalMs: number; trackingFps: number };
export const LEGACY_RATES: LhcRates = { snapshotIntervalMs: 1250, trackingFps: 0.8 };
let currentRates: LhcRates = { ...LEGACY_RATES };
export const rates = (): LhcRates => currentRates;
export function setRates(next: LhcRates | null) {
  currentRates = next ? { snapshotIntervalMs: Math.min(5000, Math.max(80, next.snapshotIntervalMs)), trackingFps: Math.min(10, Math.max(0.2, next.trackingFps)) } : { ...LEGACY_RATES };
}
/** Spacing of a tracked camera's snapshot requests (from the end of one to the start of the next). */
export const trackingIntervalMs = () => Math.max(currentRates.snapshotIntervalMs, Math.round(1000 / currentRates.trackingFps));
export type LhcConfig = LhcRates & { localizerEnabled: boolean };
/** Reads and applies the advertised rates; an older room service without the endpoint keeps the legacy pace. */
export async function config(signal?: AbortSignal): Promise<LhcConfig> {
  try {
    const data = record(await lhcRequest<unknown>(`${lhcBase}/config`, undefined, signal));
    const interval = num(data?.snapshotIntervalMs), fps = num(data?.trackingFps);
    setRates(interval && fps ? { snapshotIntervalMs: interval, trackingFps: fps } : null);
    const tolerance = num(data?.ptzPoseTolerance);
    if (tolerance != null && tolerance >= 0) poseTolerance = tolerance;
    return { ...currentRates, localizerEnabled: bool(data?.localizerEnabled) ?? true };
  } catch (error) {
    if (error instanceof LhcError && error.status === 404 && !error.code) { setRates(null); return { ...currentRates, localizerEnabled: true }; }
    throw error;
  }
}
const snapshotTimes = new Map<string, number>(), queues = new Map<string, Promise<unknown>>();
/**
 * The newest proxied frame of a camera. One request per camera is in flight in this tab (thumbnails and slots queue behind each other) and
 * each starts at least the advertised spacing after the previous one of that camera ended, so each one can be a new frame.
 */
export function snapshot(roomId: string, cameraId: string, signal?: AbortSignal): Promise<LhcFrame> {
  const key = `${roomId}/${cameraId}`;
  const run = (queues.get(key) ?? Promise.resolve()).catch(() => undefined).then(() => fetchSnapshot(key, roomId, cameraId, signal));
  const tail = run.catch(() => undefined); queues.set(key, tail);
  void tail.then(() => { if (queues.get(key) === tail) queues.delete(key); });
  return run;
}
async function fetchSnapshot(key: string, roomId: string, cameraId: string, signal?: AbortSignal): Promise<LhcFrame> {
  signal?.throwIfAborted();
  const wait = (snapshotTimes.get(key) ?? -Infinity) + currentRates.snapshotIntervalMs - Date.now();
  if (wait > 0) await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, wait);
    signal?.addEventListener("abort", () => { clearTimeout(timer); reject(new DOMException("Snapshot cancelled", "AbortError")); }, { once: true });
  });
  signal?.throwIfAborted();
  snapshotTimes.set(key, Date.now());
  try {
    let response: Response;
    try { response = await fetch(`${cameraPath(roomId, cameraId)}/snapshot`, { credentials: "same-origin", cache: "no-store", signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(15000)]) }); }
    catch (error) { if (signal?.aborted) throw error; throw new LhcError("unavailable", "Cannot reach the room service, retrying.", 0); }
    if (!response.ok) throw lhcError(response.status, await response.json().catch(() => ({})), response.headers.get("Retry-After"));
    const header = (name: string) => response.headers.get(name), blob = await response.blob(), captured = Date.parse(header("X-Capture-Timestamp") ?? ""), proxyAge = Number(header("X-Frame-Age-Ms") ?? NaN);
    return { blob, frameId: header("X-Frame-Id"), capturedAt: header("X-Capture-Timestamp"), timestampSource: header("X-Timestamp-Source"), geometryRevision: header("X-Geometry-Revision"), ptzStateRevision: header("X-PTZ-State-Revision"),
      ageMs: Number.isFinite(captured) ? Date.now() - captured : null, proxyAgeMs: Number.isFinite(proxyAge) ? proxyAge : null };
  } finally { snapshotTimes.set(key, Date.now()); }
}
/** The LHC room linked to a room job; null only when it is not linked (404 LHC_NOT_LINKED). Other failures are thrown, never read as "no link". */
export async function linkedRoom(jobId: string, signal?: AbortSignal): Promise<string | null> {
  try { const data = record(await lhcRequest<unknown>(`${jobPath(jobId)}/lhc-link`, undefined, signal)); return str(field(data, "lhc_room_id")); }
  catch (error) { if (error instanceof LhcError && error.status === 404 && error.code === "LHC_NOT_LINKED") return null; throw error; }
}
export const link = (jobId: string, lhcRoomId: string, signal?: AbortSignal) => lhcRequest<unknown>(`${jobPath(jobId)}/lhc-link`, { lhcRoomId }, signal, "PUT");
/** Server-side localization from fresh LHC snapshots; the result is polled and applied like a browser-frame alignment. */
/** The room service takes two spaced, checked snapshots before it answers (up to ~30 s when LHC is slow). */
export const LOCATE_TIMEOUT_MS = 30000;
export const locate = (jobId: string, body: { lhcCameraId: string; name: string; cameraId: string | null }, signal?: AbortSignal) =>
  lhcRequest<CameraAlignment>(`${jobPath(jobId)}/tracking/alignments/lhc`, { lhcCameraId: body.lhcCameraId, name: body.name, ...(body.cameraId ? { cameraId: body.cameraId } : {}) }, signal, undefined, LOCATE_TIMEOUT_MS);
