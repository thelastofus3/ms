import type { CameraAlignment } from "./api";
import type { AlignmentErrorCode, AlignmentStatus, IntrinsicsSource, LocalizationMethod } from "./types";

export type ErrorText = { title: string; action: string };
const errors: Record<AlignmentErrorCode, ErrorText> = {
  NO_MATCH: { title: "The camera view does not match this room", action: "Show more static background from the original capture (furniture, wall details), keep people out of the view, and retry." },
  INSUFFICIENT_INLIERS: { title: "Too few consistent background matches", action: "Some background matched, but not enough to trust a position. Remove obstructions, improve the lighting, show more textured room background and retry." },
  AMBIGUOUS_POSE: { title: "The camera position is ambiguous", action: "The matches cover too little of the image or lead to an impossible position. Show room background across the whole frame and retry." },
  INTRINSICS_MISSING: { title: "Lens could not be estimated", action: "Supply known intrinsics for this camera, or show room background that reaches the image edges, and retry." },
  SCENE_MISMATCH: { title: "The room changed during localization", action: "The room setup was saved again meanwhile. Reload this page and locate the camera again." },
  CAMERA_MOVING: { title: "Camera moved during capture", action: "Keep it still and retry." },
  FRAME_STALE: { title: "The camera frame was too old", action: "Wait until the camera shows a live picture and retry." },
  WORKER_TIMEOUT: { title: "Localization timed out", action: "The localizer did not finish in time. Retry; if it keeps happening, show more distinctive background or retry when the server is less busy." },
  MAP_UNAVAILABLE: { title: "The room's reference map is unavailable", action: "The reconstruction data needed for matching could not be loaded. Reconstruct the room again, or locate the camera with four floor points." },
  INVALID_FRAME: { title: "The camera frame cannot be used", action: "Choose a camera resolution up to 4096 pixels per side and retry." },
  CALIBRATION_CHANGED: { title: "This camera was changed meanwhile", action: "Its saved location changed while localization ran (another tab or browser). Locate the camera again." },
  CANCELLED: { title: "Localization stopped", action: "No result was applied. Start it again when the camera is ready." },
  WORKER_ERROR: { title: "The localizer stopped unexpectedly", action: "Retry. If it repeats, the camera localizer service needs attention (check its logs)." },
  GPU_BUSY: { title: "The server's graphics card is busy", action: "A room or avatar build (or other work) is using it. Try again later, or locate the camera with four floor points." },
  SERVER_BUSY: { title: "The server is too busy to locate the camera now", action: "Its graphics card is in use and too little memory is free to run the alignment on its processor. Try again in a few minutes, or locate the camera with four floor points." },
};
export const ERROR_CODES = Object.keys(errors) as AlignmentErrorCode[];
const unknownError: ErrorText = { title: "The camera could not be located", action: "Show more background from the reconstructed room and retry, or use manual camera calibration." };
export const errorText = (code?: string | null): ErrorText => code && code in errors ? errors[code as AlignmentErrorCode] : unknownError;

const statuses: Record<AlignmentStatus, string> = { queued: "Waiting for the camera localizer", loading_map: "Loading room map", extracting: "Extracting features", matching: "Matching to the room", estimating_pose: "Estimating camera pose", validating: "Validating pose", localized: "Located, saving", applied: "Located and saved", failed: "Failed", timeout: "Timed out", cancelled: "Cancelled" };
export const STATUSES = Object.keys(statuses) as AlignmentStatus[];
export const statusLabel = (status?: string | null) => status && status in statuses ? statuses[status as AlignmentStatus] : status ? status.replace(/_/g, " ") : "Unknown";
const stageStatus: Record<string, AlignmentStatus> = { load_room_map: "loading_map", extract_features: "extracting", match_room: "matching", estimate_pose: "estimating_pose", validate_pose: "validating" };
/** The server's public status, or the same mapping worked out from state and stage when an older service sends none. */
export function alignmentStatus(alignment: Pick<CameraAlignment, "state" | "stage" | "errorCode" | "status">): AlignmentStatus {
  if (alignment.status && alignment.status in statuses) return alignment.status as AlignmentStatus;
  switch (alignment.state) {
    case "READY": return "localized";
    case "APPLIED": return "applied";
    case "CANCELLED": return "cancelled";
    case "FAILED": return alignment.errorCode === "WORKER_TIMEOUT" ? "timeout" : "failed";
    case "RUNNING": return stageStatus[alignment.stage] ?? "loading_map";
    default: return "queued";
  }
}

export const ALIGNMENT_STEPS = ["load_room_map", "extract_features", "match_room", "estimate_pose", "validate_pose", "complete"];
const stages: Record<string, string> = { queued: "Waiting for the camera localizer", load_room_map: "Loading room reference data", extract_features: "Finding camera background details", match_room: "Matching camera view to room", estimate_pose: "Calculating camera position", validate_pose: "Checking alignment", complete: "Camera located", ready: "Camera located", applied: "Camera location saved", cancelled: "Alignment stopped", expired: "Alignment expired; locate the camera again", failed: "Camera alignment could not complete" };
export const stageLabel = (stage: string) => stages[stage.toLowerCase()] || stage.replace(/_/g, " ").replace(/^./, letter => letter.toUpperCase());

export const formatMs = (ms: number) => ms < 1000 ? `${Math.round(ms)} ms` : ms < 60000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.floor(ms / 60000)}m ${Math.floor(ms % 60000 / 1000)}s`;
/** Per-stage durations in pipeline order (unknown stages after), skipping values that are not durations. */
export function formatTimings(timings?: Record<string, number> | null): { stage: string; label: string; ms: number; text: string }[] {
  const steps = ["queued", ...ALIGNMENT_STEPS], order = (stage: string) => { const index = steps.indexOf(stage); return index < 0 ? steps.length : index; };
  return Object.entries(timings ?? {}).filter(([, ms]) => typeof ms === "number" && Number.isFinite(ms) && ms >= 0)
    .sort(([a], [b]) => order(a) - order(b) || a.localeCompare(b)).map(([stage, ms]) => ({ stage, label: stageLabel(stage), ms, text: formatMs(ms) }));
}
export const formatAge = (ms: number) => !Number.isFinite(ms) ? "unknown" : ms < 60000 ? "just now" : ms < 3600000 ? `${Math.floor(ms / 60000)} min ago` : ms < 172800000 ? `${Math.floor(ms / 3600000)} h ago` : `${Math.floor(ms / 86400000)} days ago`;

const methods: Record<LocalizationMethod, string> = { sift_pnp: "SIFT + PnP (classic)", aliked_lightglue_pnp: "ALIKED + LightGlue + PnP (learned)", apriltag_pnp: "AprilTag markers + PnP", floor_points_homography: "Manual floor points (planar homography)" };
export const methodLabel = (method?: string | null) => method && method in methods ? methods[method as LocalizationMethod] : method || "Not reported";
const intrinsics: Record<IntrinsicsSource, string> = { self_fitted: "estimated during localization (uncertain)", supplied: "supplied known calibration", floor_points: "assumed from floor points (square pixels, centred, no distortion)" };
export const intrinsicsLabel = (source?: string | null) => source && source in intrinsics ? intrinsics[source as IntrinsicsSource] : source || "Not reported";

const clientGraceMs = 5000, fallbackMs = 10 * 60 * 1000;
/**
 * When the browser stops waiting: the server's deadline plus 5 s, measured from the local send time so a skewed clock
 * does not cut it short; 10 minutes when the service reports no deadline.
 */
export function clientDeadline(alignment: Pick<CameraAlignment, "createdAt" | "deadlineAt">, sentAt: number) {
  const deadline = alignment.deadlineAt ? Date.parse(alignment.deadlineAt) : NaN, created = Date.parse(alignment.createdAt);
  if (!Number.isFinite(deadline)) return sentAt + fallbackMs;
  return (Number.isFinite(created) ? sentAt + Math.max(0, deadline - created) : deadline) + clientGraceMs;
}
/**
 * While the server's graphics card is busy, the LHC localizer runs the alignment on the server's processor (progress.device "cpu"),
 * which takes minutes: say so, with the time left until the server's deadline. null for a normal run.
 */
export function processorNotice(alignment: Pick<CameraAlignment, "device" | "progress" | "deadlineAt"> | null | undefined, now: number) {
  if (!alignment || (alignment.device ?? alignment.progress?.device) !== "cpu") return null;
  const deadline = Date.parse(alignment.deadlineAt ?? ""), minutes = Number.isFinite(deadline) ? Math.max(1, Math.ceil((deadline - now) / 60000)) : null;
  return `Running on the server processor because the graphics card is busy${minutes ? ` — can take up to ~${minutes} min` : ""}. You can stay on this page while it runs.`;
}
/** Whether a running alignment of this room (`GET .../alignments/active`) is the one this camera would start: same saved camera (or the same name for a new one) and live size. */
export function sameAlignmentTarget(active: Pick<CameraAlignment, "cameraId" | "name" | "imageWidth" | "imageHeight">, target: { cameraId: string | null; name: string; width: number; height: number; anySize?: boolean }) {
  if ((active.cameraId ?? null) !== target.cameraId) return false;
  if (target.cameraId === null && (active.name ?? "").trim() !== target.name.trim()) return false;
  return !!target.anySize || active.imageWidth === target.width && active.imageHeight === target.height;
}
/** The text for a failed alignment: the coded title and action, else the service's free text (older services). */
export function failureText(alignment: Pick<CameraAlignment, "errorCode" | "error" | "state">) {
  if (alignment.errorCode) { const text = errorText(alignment.errorCode); return `${text.title}. ${text.action}`; }
  if (alignment.state === "CANCELLED") return "Camera alignment was cancelled.";
  return alignment.error || `${unknownError.title}. ${unknownError.action}`;
}

export type OverlayMark = { x: number; y: number; projectedX: number; projectedY: number; error: number };
/** Pixel positions on a canvas of the given size for the localizer's normalised [u, v, uProjected, vProjected] rows; malformed rows are dropped. */
export function overlayMarks(overlay: unknown, width: number, height: number): OverlayMark[] {
  if (!Array.isArray(overlay)) return [];
  return overlay.filter((row): row is number[] => Array.isArray(row) && row.length >= 4 && row.slice(0, 4).every(value => typeof value === "number" && Number.isFinite(value) && value >= -1 && value <= 2))
    .map(([u, v, pu, pv]) => ({ x: u * width, y: v * height, projectedX: pu * width, projectedY: pv * height, error: Math.hypot((pu - u) * width, (pv - v) * height) }));
}
