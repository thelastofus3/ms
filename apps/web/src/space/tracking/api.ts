import { request } from "../api";
import type { AlignmentDiagnostics, AlignmentErrorCode, AlignmentStatus, CameraCalibration, Correspondence, LocalizationMethod, TrackedPerson, TrackingSnapshot } from "./types";

const path = (jobId: string) => `/v1/rooms/jobs/${encodeURIComponent(jobId)}/tracking`;
/** The LHC fields are sent only for LHC cameras (older room services reject unknown fields). */
export type CameraDraft = { name: string; sceneVersion: number; imageWidth: number; imageHeight: number; points: Correspondence[]; source?: "lhc"; lhcCameraId?: string; geometryRevision?: string | null; ptzStateRevision?: string | null;
  /** PTZ pose when the matched frame was frozen, and that frame's X-Capture-Timestamp (a commanded PTZ's frame must follow its settling). */
  ptzPose?: { pan: number | null; tilt: number | null; zoom: number | null; source?: string | null }; frameCapturedAt?: string };
export const cameras = (jobId: string, signal?: AbortSignal) => request<CameraCalibration[]>(`${path(jobId)}/cameras`, undefined, signal);
export const saveCamera = (jobId: string, cameraId: string | null, draft: CameraDraft, signal?: AbortSignal) => request<CameraCalibration>(`${path(jobId)}/cameras${cameraId ? `/${encodeURIComponent(cameraId)}` : ""}`, draft, signal);
export const deleteCamera = (jobId: string, cameraId: string) => request<{ deleted: boolean }>(`${path(jobId)}/cameras/${encodeURIComponent(cameraId)}`, undefined, undefined, "DELETE");
export const start = (jobId: string, cameraId: string, signal?: AbortSignal) => request<{ streamId: string }>(`${path(jobId)}/cameras/${encodeURIComponent(cameraId)}/start`, {}, signal);
export const stop = (jobId: string, cameraId: string, streamId: string, signal?: AbortSignal) => request<{ stopped: boolean }>(`${path(jobId)}/cameras/${encodeURIComponent(cameraId)}/stop`, { streamId }, signal);
// The room API rejects unknown JSON fields; poseIndex only links a track to its local pose for avatar mirroring.
const apiPerson = ({ id, position, confidence, positionMethod, uncertaintyMeters, avatarId }: TrackedPerson) => ({ id, position, confidence, positionMethod, uncertaintyMeters, avatarId });
export const frame = (jobId: string, cameraId: string, body: { sceneVersion: number; calibrationRevision: string; streamId: string; sequence: number; capturedAt: number; people: TrackedPerson[] }, signal?: AbortSignal) => request<{ accepted: boolean }>(`${path(jobId)}/cameras/${encodeURIComponent(cameraId)}/frames`, { ...body, people: body.people.map(apiPerson) }, signal);
export const snapshot = (jobId: string, sceneVersion: number, signal?: AbortSignal) => request<TrackingSnapshot>(`${path(jobId)}?sceneVersion=${sceneVersion}`, undefined, signal);
export type AlignmentProgress = { startedAt?: number; updatedAt?: number; completed?: number; total?: number; unit?: string; activity?: string; percent?: number | null };
/** `error` is free-text detail; `errorCode`, `status` and the rest are absent from older room services. */
export type CameraAlignment = { id: string; state: "QUEUED" | "RUNNING" | "READY" | "FAILED" | "APPLIED" | "CANCELLED"; stage: string; error: string | null; createdAt: string; updatedAt?: string; progress?: AlignmentProgress;
  errorCode?: AlignmentErrorCode | string | null; status?: AlignmentStatus | string | null; timings?: Record<string, number> | null; diagnostics?: AlignmentDiagnostics | null; frameId?: string | null; method?: LocalizationMethod | string | null; deadlineAt?: string | null };
/** Contract v1 localization result of a saved camera (Z-up metres, row-major T_world_from_camera). */
export const localizationUrl = (jobId: string, cameraId: string) => `${path(jobId)}/cameras/${encodeURIComponent(cameraId)}/localization`;
let localizerConfig: Promise<boolean> | undefined;
/** Whether this room service locates cameras automatically (`GET /v1/rooms/tracking/config`); older services always did. Asked once per page. */
export const localizerEnabled = () => localizerConfig ??= request<{ localizerEnabled?: boolean }>("/v1/rooms/tracking/config")
  .then(data => data?.localizerEnabled !== false, () => { localizerConfig = undefined; return true; });
export const locateCamera =(jobId: string, body: { name: string; cameraId: string | null; sceneVersion: number; imageWidth: number; imageHeight: number; imageDataUrl: string; frameId?: string }, signal?: AbortSignal) => request<CameraAlignment>(`${path(jobId)}/alignments`, body, signal);
export const alignment = (jobId: string, id: string, signal?: AbortSignal) => request<CameraAlignment>(`${path(jobId)}/alignments/${encodeURIComponent(id)}`, undefined, signal);
export const applyAlignment = (jobId: string, id: string, signal?: AbortSignal) => request<CameraCalibration>(`${path(jobId)}/alignments/${encodeURIComponent(id)}/apply`, {}, signal);
export const cancelAlignment = (jobId: string, id: string) => request<CameraAlignment>(`${path(jobId)}/alignments/${encodeURIComponent(id)}/cancel`, {});
