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
export type LhcFrame = { blob: Blob; frameId: string | null; capturedAt: string | null; timestampSource: string | null; geometryRevision: string | null; ptzStateRevision: string | null };
export type LhcErrorKind = "not_configured" | "unavailable" | "rate_limited" | "token" | "stale" | "invalid" | "other";

export class LhcError extends Error {
  constructor(readonly kind: LhcErrorKind, text: string, readonly status: number, readonly code: string | null = null) { super(text); this.name = "LhcError"; }
  get retryable() { return this.kind === "unavailable" || this.kind === "rate_limited" || this.kind === "stale"; }
}
export const TOKEN_REJECTED = "LHC token rejected — ask the LHC admin for a new token.";
/** Maps a proxied LHC failure (our `{message, code, retryable}` or LHC's `{schema_version, error:{...}}`) to what the UI does with it. */
export function lhcError(status: number, body: unknown): LhcError {
  const data = record(body), nested = record(data?.error);
  const code = str(nested?.code ?? data?.code), text = str(nested?.message ?? data?.message);
  if (status === 404 && code === "LHC_NOT_CONFIGURED") return new LhcError("not_configured", "LHC cameras are not configured on this server.", status, code);
  if (code === "FRAME_STALE") return new LhcError("stale", "Camera frames are stale (camera degraded), retrying.", status, code);
  if (status === 503) return new LhcError("unavailable", code === "CAMERA_OFFLINE" || !code ? "Camera offline, retrying." : `LHC camera unavailable${text ? `: ${text}` : ""}, retrying.`, status, code);
  if (status === 504) return new LhcError("unavailable", "LHC source timeout, retrying.", status, code);
  if (status === 429) return new LhcError("rate_limited", "LHC request limit reached, waiting before the next request.", status, code);
  if (status === 502) return code === "LHC_CONTRACT_UNSUPPORTED" || /contract/i.test(text ?? "") ? new LhcError("other", text ?? "LHC contract version unsupported.", status, code) : new LhcError("token", TOKEN_REJECTED, status, code);
  if (status === 409 && code === "STREAM_UNSUPPORTED") return new LhcError("other", "LHC offers no video stream yet; snapshot mode is used.", status, code);
  return new LhcError("other", text || `LHC request failed (${status}).`, status, code);
}
/** Delay before the next request after a failure: 429 waits ≥1 s, 10 s when repeated; unavailability backs off up to 10 s. */
export function retryDelay(error: LhcError, repeats: number): number {
  if (error.kind === "rate_limited") return repeats > 1 ? 10000 : 1000;
  if (error.kind === "unavailable" || error.kind === "stale") return Math.min(10000, 2000 * 2 ** Math.max(0, repeats - 1));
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

/** Why a saved LHC camera pose no longer holds, or null. `baseline` is the geometry/PTZ revision the pose was found with. */
export function staleReason(camera: LhcCamera | null | undefined, baseline: { geometryRevision?: string | null; ptzStateRevision?: string | null } | null | undefined): string | null {
  if (!camera || !baseline) return null;
  if (baseline.geometryRevision && camera.video.geometryRevision && camera.video.geometryRevision !== baseline.geometryRevision) return "Stale: the camera's image geometry changed (resolution, crop or lens).";
  if (camera.kind === "ptz" && camera.ptz.moving === true) return "Stale: the PTZ camera is moving.";
  if (camera.kind === "ptz" && baseline.ptzStateRevision && camera.ptz.stateRevision && camera.ptz.stateRevision !== baseline.ptzStateRevision) return "Stale: the PTZ camera moved to another position.";
  return null;
}
/** Fields a saved camera keeps for an LHC source; older room services do not know them, so browser cameras never send them. */
export const lhcCameraFields = (cameraId: string, frame: { geometryRevision: string | null; ptzStateRevision: string | null } | null) =>
  ({ source: "lhc" as const, lhcCameraId: cameraId, geometryRevision: frame?.geometryRevision ?? null, ptzStateRevision: frame?.ptzStateRevision ?? null });
export const isLhcCamera = (camera: CameraCalibration) => camera.source === "lhc" || !!camera.lhcCameraId;

const lhcRequest = async <T>(path: string, body?: unknown, signal?: AbortSignal, method?: "PUT" | "DELETE"): Promise<T> => {
  try { return await request<T>(path, body, signal, method); }
  catch (error) {
    if (signal?.aborted) throw error;
    if (error instanceof RoomServiceError) throw lhcError(error.status, { message: error.message, code: error.code });
    throw new LhcError("unavailable", "Cannot reach the room service, retrying.", 0);
  }
};
export const rooms = async (signal?: AbortSignal) => parseRooms(await lhcRequest<unknown>(`${lhcBase}/rooms`, undefined, signal));
export const cameras = async (roomId: string, signal?: AbortSignal, onlineOnly = false) => parseCameras(await lhcRequest<unknown>(`${roomPath(roomId)}/cameras${onlineOnly ? "?status=online" : ""}`, undefined, signal));
export const cameraState = async (roomId: string, cameraId: string, signal?: AbortSignal) => parseCamera(await lhcRequest<unknown>(`${cameraPath(roomId, cameraId)}/state`, undefined, signal));
/** LHC answers 429 to a second snapshot of one camera within a second: thumbnails and slots of this tab share this spacing. */
export const SNAPSHOT_SPACING_MS = 1050;
const snapshotTimes = new Map<string, number>();
export async function snapshot(roomId: string, cameraId: string, signal?: AbortSignal): Promise<LhcFrame> {
  const key = `${roomId}/${cameraId}`, wait = (snapshotTimes.get(key) ?? -Infinity) + SNAPSHOT_SPACING_MS - Date.now();
  if (wait > 0) await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, wait);
    signal?.addEventListener("abort", () => { clearTimeout(timer); reject(new DOMException("Snapshot cancelled", "AbortError")); }, { once: true });
  });
  signal?.throwIfAborted();
  snapshotTimes.set(key, Date.now());
  let response: Response;
  try { response = await fetch(`${cameraPath(roomId, cameraId)}/snapshot`, { credentials: "same-origin", cache: "no-store", signal }); }
  catch (error) { if (signal?.aborted) throw error; throw new LhcError("unavailable", "Cannot reach the room service, retrying.", 0); }
  if (!response.ok) throw lhcError(response.status, await response.json().catch(() => ({})));
  const header = (name: string) => response.headers.get(name);
  return { blob: await response.blob(), frameId: header("X-Frame-Id"), capturedAt: header("X-Capture-Timestamp"), timestampSource: header("X-Timestamp-Source"), geometryRevision: header("X-Geometry-Revision"), ptzStateRevision: header("X-PTZ-State-Revision") };
}
/** The LHC room linked to a room job; null when none (or the service does not report it). */
export async function linkedRoom(jobId: string, signal?: AbortSignal): Promise<string | null> {
  try { const data = record(await request<unknown>(`${jobPath(jobId)}/lhc-link`, undefined, signal)); return str(field(data, "lhc_room_id")); }
  catch (error) { if (signal?.aborted) throw error; return null; }
}
export const link = (jobId: string, lhcRoomId: string, signal?: AbortSignal) => lhcRequest<unknown>(`${jobPath(jobId)}/lhc-link`, { lhcRoomId }, signal, "PUT");
/** Server-side localization from fresh LHC snapshots; the result is polled and applied like a browser-frame alignment. */
export const locate = (jobId: string, body: { lhcCameraId: string; name: string; cameraId: string | null }, signal?: AbortSignal) =>
  lhcRequest<CameraAlignment>(`${jobPath(jobId)}/tracking/alignments/lhc`, { lhcCameraId: body.lhcCameraId, name: body.name, ...(body.cameraId ? { cameraId: body.cameraId } : {}) }, signal);
