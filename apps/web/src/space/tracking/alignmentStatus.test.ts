import { describe, expect, it } from "vitest";
import { ERROR_CODES, STATUSES, alignmentStatus, clientDeadline, errorText, failureText, formatAge, formatTimings, overlayMarks, processorNotice, sameAlignmentTarget, statusLabel } from "./alignmentStatus";

describe("alignment error codes", () => {
  it("gives every contract and extra code its own title and action", () => {
    expect(ERROR_CODES).toEqual(["NO_MATCH", "INSUFFICIENT_INLIERS", "AMBIGUOUS_POSE", "INTRINSICS_MISSING", "SCENE_MISMATCH", "CAMERA_MOVING", "FRAME_STALE", "WORKER_TIMEOUT", "MAP_UNAVAILABLE", "INVALID_FRAME", "CALIBRATION_CHANGED", "CANCELLED", "WORKER_ERROR", "GPU_BUSY", "SERVER_BUSY"]);
    expect(errorText("SERVER_BUSY").action).toMatch(/processor/);
    expect(alignmentStatus({ state: "FAILED", stage: "failed", errorCode: "GPU_BUSY" })).toBe("failed");
    expect(errorText("GPU_BUSY").action).toMatch(/floor points/);
    const texts = ERROR_CODES.map(errorText);
    expect(new Set(texts.map(text => text.title)).size).toBe(ERROR_CODES.length);
    texts.forEach(text => { expect(text.title.length).toBeGreaterThan(5); expect(text.action.length).toBeGreaterThan(5); });
    expect(errorText("CAMERA_MOVING")).toEqual({ title: "Camera moved during capture", action: "Keep it still and retry." });
    expect(errorText("INTRINSICS_MISSING").action).toMatch(/known intrinsics/);
  });
  it("falls back for unknown or missing codes", () => {
    expect(errorText("SOMETHING_NEW")).toEqual(errorText(null));
    expect(errorText(undefined).title).toMatch(/could not be located/);
  });
  it("prefers the coded text and keeps free text only for older services", () => {
    expect(failureText({ state: "FAILED", errorCode: "NO_MATCH", error: "only 12 landmarks" })).toBe(`${errorText("NO_MATCH").title}. ${errorText("NO_MATCH").action}`);
    expect(failureText({ state: "FAILED", error: "only 12 landmarks" })).toBe("only 12 landmarks");
    expect(failureText({ state: "CANCELLED", error: null })).toMatch(/cancelled/);
    expect(failureText({ state: "FAILED", error: null })).toMatch(/could not be located/);
  });
});

describe("public alignment status", () => {
  it("labels every status", () => { STATUSES.forEach(status => expect(statusLabel(status)).not.toBe(status)); expect(statusLabel("weird_one")).toBe("weird one"); });
  it("uses the server status when present", () => expect(alignmentStatus({ state: "RUNNING", stage: "match_room", status: "matching" })).toBe("matching"));
  it("derives the contract mapping when the service sends none", () => {
    const of = (state: Parameters<typeof alignmentStatus>[0]["state"], stage = "", errorCode?: string) => alignmentStatus({ state, stage, errorCode });
    expect(of("QUEUED", "queued")).toBe("queued");
    expect([of("RUNNING", "load_room_map"), of("RUNNING", "extract_features"), of("RUNNING", "match_room"), of("RUNNING", "estimate_pose"), of("RUNNING", "validate_pose")]).toEqual(["loading_map", "extracting", "matching", "estimating_pose", "validating"]);
    // Like the API's publicStatus: a running job past the queue whose stage is unknown is loading the map.
    expect([of("RUNNING"), of("RUNNING", "something_new")]).toEqual(["loading_map", "loading_map"]);
    expect([of("READY"), of("APPLIED"), of("CANCELLED"), of("FAILED", "", "WORKER_TIMEOUT"), of("FAILED", "", "NO_MATCH"), of("FAILED")]).toEqual(["localized", "applied", "cancelled", "timeout", "failed", "failed"]);
  });
});

describe("timings and ages", () => {
  it("orders stages as the pipeline runs and formats durations", () => {
    expect(formatTimings({ validate_pose: 40, load_room_map: 1250, match_room: 65000, custom: 3, extract_features: 812.4, queued: 2000 }).map(t => [t.stage, t.text])).toEqual([["queued", "2.0 s"], ["load_room_map", "1.3 s"], ["extract_features", "812 ms"], ["match_room", "1m 5s"], ["validate_pose", "40 ms"], ["custom", "3 ms"]]);
  });
  it("skips values that are not durations", () => {
    expect(formatTimings({ a: -1, b: Number.NaN, c: "5" as unknown as number })).toEqual([]);
    expect(formatTimings(null)).toEqual([]); expect(formatTimings(undefined)).toEqual([]);
  });
  it("formats ages", () => { expect(formatAge(5000)).toBe("just now"); expect(formatAge(5 * 60000)).toBe("5 min ago"); expect(formatAge(3 * 3600000)).toBe("3 h ago"); expect(formatAge(4 * 86400000)).toBe("4 days ago"); expect(formatAge(Number.NaN)).toBe("unknown"); });
});

describe("client deadline", () => {
  it("waits the server's budget plus 5 s from the local send time", () => {
    expect(clientDeadline({ createdAt: "2026-12-06T10:00:00Z", deadlineAt: "2026-12-06T10:00:30Z" }, 1000)).toBe(1000 + 30000 + 5000);
  });
  it("falls back to 10 minutes without a deadline", () => {
    expect(clientDeadline({ createdAt: "2026-12-06T10:00:00Z" }, 1000)).toBe(1000 + 600000);
    expect(clientDeadline({ createdAt: "2026-12-06T10:00:00Z", deadlineAt: "not a date" }, 1000)).toBe(1000 + 600000);
  });
  it("uses the absolute deadline when the creation time is unreadable", () => {
    expect(clientDeadline({ createdAt: "", deadlineAt: "2026-12-06T10:00:30Z" }, 1000)).toBe(Date.parse("2026-12-06T10:00:30Z") + 5000);
  });
});

describe("match overlay", () => {
  it("scales normalised points to the canvas and drops malformed rows", () => {
    const marks = overlayMarks([[0.5, 0.25, 0.5, 0.26], [0.1, 0.1], ["a", 0, 0, 0], [0, 0, Number.NaN, 0], [0, 1, 0.01, 1]], 1280, 720);
    expect(marks).toHaveLength(2);
    expect(marks[0]).toMatchObject({ x: 640, y: 180, projectedX: 640 });
    expect(marks[0].projectedY).toBeCloseTo(187.2); expect(marks[0].error).toBeCloseTo(7.2);
    expect(overlayMarks(undefined, 10, 10)).toEqual([]);
  });
});

describe("processor fallback and the room's running alignment", () => {
  it("says when the server aligns on its processor and how long it may take", () => {
    const now = Date.parse("2026-12-10T10:00:00Z");
    expect(processorNotice({ progress: { device: "cpu" }, deadlineAt: "2026-12-10T10:18:30Z" }, now)).toMatch(/server processor because the graphics card is busy — can take up to ~19 min/);
    expect(processorNotice({ device: "cpu", deadlineAt: null }, now)).toMatch(/^Running on the server processor because the graphics card is busy\./);
    expect(processorNotice({ progress: {}, deadlineAt: "2026-12-10T10:05:00Z" }, now)).toBeNull();
    expect(processorNotice(null, now)).toBeNull();
  });
  it("follows a running alignment only when it is this camera's", () => {
    const active = { cameraId: "c1", name: "Desk", imageWidth: 1280, imageHeight: 720 };
    expect(sameAlignmentTarget(active, { cameraId: "c1", name: "Other name", width: 1280, height: 720 })).toBe(true);
    expect(sameAlignmentTarget(active, { cameraId: "c2", name: "Desk", width: 1280, height: 720 })).toBe(false);
    expect(sameAlignmentTarget(active, { cameraId: "c1", name: "Desk", width: 640, height: 480 })).toBe(false);
    expect(sameAlignmentTarget(active, { cameraId: "c1", name: "Desk", width: 640, height: 480, anySize: true })).toBe(true);
    const fresh = { cameraId: null, name: "Room camera", imageWidth: 640, imageHeight: 480 };
    expect(sameAlignmentTarget(fresh, { cameraId: null, name: " Room camera ", width: 640, height: 480 })).toBe(true);
    expect(sameAlignmentTarget(fresh, { cameraId: null, name: "Second camera", width: 640, height: 480 })).toBe(false);
  });
});
