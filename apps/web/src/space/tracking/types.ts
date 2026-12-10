import type { Point } from "../types";

export type ImagePoint = { x: number; y: number };
export type WorldFloorPoint = { x: number; z: number };
export type Correspondence = { image: ImagePoint; world: WorldFloorPoint };
export type CameraGeometry = {
  center: Point;
  /** Row-major rotation: OpenCV camera right/down/forward to the metric Y-up room. */
  worldFromCamera: number[];
  intrinsics: { fx: number; fy: number; cx: number; cy: number; k1: number; k2: number };
  /** "sfm": located against the reconstruction's photos; "floor-points": worked out from manually matched floor points. */
  source: "sfm" | "floor-points"; inliers: number; reprojectionErrorPx: number;
  /** Absent on cameras located before the localizer reported them. */
  method?: LocalizationMethod; inlierRatio?: number; intrinsicsSource?: IntrinsicsSource; localizedAt?: string;
};
export type LocalizationMethod = "sift_pnp" | "aliked_lightglue_pnp" | "apriltag_pnp" | "floor_points_homography";
/** "self_fitted": focal length and distortion estimated from the one localization frame (uncertain). */
export type IntrinsicsSource = "self_fitted" | "supplied" | "floor_points";
export type AlignmentErrorCode = "NO_MATCH" | "INSUFFICIENT_INLIERS" | "AMBIGUOUS_POSE" | "INTRINSICS_MISSING" | "SCENE_MISMATCH" | "CAMERA_MOVING" | "FRAME_STALE" | "WORKER_TIMEOUT"
  | "MAP_UNAVAILABLE" | "INVALID_FRAME" | "CALIBRATION_CHANGED" | "CANCELLED" | "WORKER_ERROR" | "GPU_BUSY" | "SERVER_BUSY";
export type AlignmentStatus = "queued" | "loading_map" | "extracting" | "matching" | "estimating_pose" | "validating" | "localized" | "applied" | "failed" | "timeout" | "cancelled";
/** Localizer numbers for a result, or for the best rejected hypothesis of a failure. `overlay` rows are [u, v, uProjected, vProjected], normalised 0-1. */
export type AlignmentDiagnostics = { method?: LocalizationMethod; inliers?: number; matches?: number; inlierRatio?: number; reprojectionRmsePx?: number;
  coverage?: { spanX?: number; spanY?: number; cells?: number }; referencesChecked?: number; intrinsicsSource?: IntrinsicsSource; overlay?: number[][] };
export type CameraCalibration = {
  id: string; name: string; sceneVersion: number; revision: string;
  imageWidth: number; imageHeight: number; points: Correspondence[];
  homography: number[]; updatedAt: string; fitErrorMeters: number;
  geometry?: CameraGeometry | null;
  /** Where the frames come from; absent on older room services (= browser). LHC cameras keep the LHC id and the revisions their pose was found with. */
  source?: "browser" | "lhc"; lhcRoomId?: string | null; lhcCameraId?: string | null; geometryRevision?: string | null; ptzStateRevision?: string | null;
  /** PTZ pose (LHC units) the camera was located or calibrated at; measured revisions churn, so it is compared within a tolerance. */
  ptzPose?: { pan: number | null; tilt: number | null; zoom: number | null; source?: string | null } | null;
};
export type PoseLandmark = { x: number; y: number; z?: number; visibility?: number; presence?: number };
export type ImageDetection = { x: number; y: number; width: number; height: number; confidence: number; source?: "object" | "pose" };
export type DetectorHealth = {
  status: "fresh" | "stale";
  /** Monotonic latency from source-frame capture until its result is received. */
  inferenceMs: number;
  /** The greater of capture wall-clock age and monotonic result latency. */
  frameAgeMs: number;
  capturedAt: number; completedAt: number;
  consecutiveStaleFrames: number; recovered: boolean;
  workerInferenceMs?: number;
};
export type PositionQuality = { positionMethod?: "floor" | "estimated"; uncertaintyMeters?: number };
export type TrackedPerson = PositionQuality & { id: string; position: Point; confidence: number;
  /** The avatar of the person this track was recognised as, by face. */
  avatarId?: string;
  /** Where the object detector boxed this person when no pose was available (normalised image coordinates). */
  imageBox?: ImageDetection;
  /** Index of the detected pose this track was updated from in the current frame (absent for held tracks). */
  poseIndex?: number;
  /** Top of the head above the floor, when the true distance is known for a person seen only as a box: below about 1.4 m they are not standing. */
  crownHeight?: number;
  /** For a boxed person: how far the line of sight to the top of their head drops per metre of floor distance. */
  crownSlope?: number;
  /** When this track was last measured (ms, same clock as the frame); older than the frame for a held track. */
  measuredAt?: number };
export type TrackingSnapshot = {
  sceneVersion: number; serverTime: number;
  cameras: { cameraId: string; name: string; calibrationRevision: string; streamId: string; ageMs: number; people: TrackedPerson[] }[];
};
/** A person's body in room axes (metres, hip-centred) with per-point visibility, for mirroring onto an avatar. */
export type BodyPose = { points: [number, number, number][]; visibility: number[];
  /** Hips above the floor in metres, when the camera could measure it: places a seated or crouching avatar at the right height. */
  hipHeight?: number };
export type WorldPerson = PositionQuality & { id: string; label: string; position: Point; confidence: number; expiresAt: number; body?: BodyPose;
  /** How many cameras this marker combines. */
  cameras?: number;
  /** Top of the head above the floor for a person whose body could not be read; see `TrackedPerson.crownHeight`. */
  crownHeight?: number;
  /** The recognised person's own avatar; absent for people nobody recognised. */
  avatarId?: string;
  /** Capture time of the newest camera frame behind this marker (ms). Unchanged means no new measurement of this person,
   * even when another camera has just delivered a frame. */
  measuredAt?: number };
export type LiveCameraState = {
  jobId: string; name: string; cameraRunning: boolean;
  detectionState: "idle" | "loading" | "running" | "paused" | "failed";
  tracking: boolean; starting: boolean; detectedCount: number; positionedCount: number;
  feetVisible: boolean; calibrationUsable: boolean; fixedConfirmed: boolean;
  lastDetectionAt: number; error: string;
  positionMessage?: string; estimatedCount?: number;
  detectionHealth?: DetectorHealth;
};
export type CameraCaptureControl = { stopCamera: () => void;
  /** Locates the camera (LHC slots: server-side from snapshots); resolves when that attempt ends. */
  locate?: () => Promise<void> };
export type DetectorInput =
  | { type: "init"; wasmRoot: string; modelPath: string; personModelPath: string; boxPoseModelPath?: string }
  | { type: "frame"; id: number; bitmap: ImageBitmap; timestamp: number; inferenceTimestamp: number }
  | { type: "stop" };
export type DetectorOutput =
  | { type: "ready" }
  | { type: "result"; id: number; timestamp: number; landmarks: PoseLandmark[][]; worldLandmarks?: PoseLandmark[][]; detections: ImageDetection[]; inferenceMs?: number;
      /** Per pose: from the whole-frame pose model or read from a person box. */
      sources?: ("frame" | "box")[] }
  | { type: "error"; message: string }
  | { type: "closed" };
