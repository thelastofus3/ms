import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DiagnosticsPanel } from "./DiagnosticsPanel";
import type { CameraAlignment } from "./api";
import type { CameraCalibration } from "./types";

const camera: CameraCalibration = { id: "cam-1", name: "Desk", sceneVersion: 3, revision: "rev-9", imageWidth: 1280, imageHeight: 720, points: [], homography: [], updatedAt: "2026-12-06T10:00:00Z", fitErrorMeters: 0,
  geometry: { center: { x: 0, y: 2, z: 0 }, worldFromCamera: [1, 0, 0, 0, 1, 0, 0, 0, 1], intrinsics: { fx: 900, fy: 900, cx: 640, cy: 360, k1: 0, k2: 0 }, source: "sfm", inliers: 47, reprojectionErrorPx: 1.8 } };
const render = (props: Partial<Parameters<typeof DiagnosticsPanel>[0]>) => renderToStaticMarkup(createElement(DiagnosticsPanel, { alignment: null, now: Date.parse("2026-12-06T10:05:00Z"), ...props }));

describe("diagnostics panel", () => {
  it("renders nothing without a request or saved camera", () => expect(render({})).toBe(""));
  it("renders an older service's alignment without the new fields", () => {
    const old: CameraAlignment = { id: "a-1", state: "FAILED", stage: "match_room", error: "only 12 landmarks", createdAt: "2026-12-06T10:00:00Z", updatedAt: "2026-12-06T10:01:00Z" };
    const html = render({ alignment: old, camera: { ...camera, geometry: null }, sceneVersion: 3 });
    expect(html).toContain("Not reported by the localizer"); expect(html).toContain("only 12 landmarks"); expect(html).toContain("No error code reported"); expect(html).toContain("1m 0s");
    expect(html).not.toContain("Export localization");
  });
  it("shows the full diagnostics, revisions, the saved camera and the export link", () => {
    const full: CameraAlignment = { id: "a-2", state: "APPLIED", stage: "complete", error: null, createdAt: "2026-12-06T10:00:00Z", updatedAt: "2026-12-06T10:00:04Z", status: "applied", frameId: "browser:2:1", timings: { load_room_map: 1200, match_room: 2300 },
      diagnostics: { method: "aliked_lightglue_pnp", inliers: 47, matches: 120, inlierRatio: 0.39, reprojectionRmsePx: 1.8, referencesChecked: 24, intrinsicsSource: "self_fitted", overlay: [[0.1, 0.1, 0.11, 0.1]] } };
    const html = render({ alignment: full, camera: { ...camera, geometry: { ...camera.geometry!, method: "aliked_lightglue_pnp", inlierRatio: 0.39, intrinsicsSource: "self_fitted", localizedAt: "2026-12-06T10:00:04Z" } }, sceneVersion: 3, liveSize: { width: 1280, height: 720 }, exportUrl: "/x/localization", onOverlay: () => {} });
    for (const text of ["Located and saved", "Loading room reference data: 1.2 s", "ALIKED + LightGlue", "47 / 120", "39.0 %", "1.80 px at 1280×720", "estimated during localization (uncertain)", "browser:2:1", "a-2", "rev-9", "1280×720 (browser source)", "Export localization (contract v1 JSON)", "Show match overlay", "4 min ago"]) expect(html).toContain(text);
  });
});
