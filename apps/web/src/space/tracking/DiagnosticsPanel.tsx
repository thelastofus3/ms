import type { ReactNode } from "react";
import type { CameraAlignment } from "./api";
import { alignmentStatus, errorText, formatAge, formatMs, formatTimings, intrinsicsLabel, methodLabel, stageLabel, statusLabel } from "./alignmentStatus";
import type { CameraCalibration } from "./types";

const number = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const row = (label: string, value: ReactNode) => value === undefined || value === null || value === "" ? null : <><dt>{label}</dt><dd>{value}</dd></>;
const percent = (ratio: unknown) => number(ratio) ? `${(ratio * 100).toFixed(1)} %` : undefined;
const terminal = (state: CameraAlignment["state"]) => state === "FAILED" || state === "CANCELLED" || state === "APPLIED" || state === "READY";

/** Localization diagnostics: the last request (status, stage timings, matches, error) and the saved camera it produced. Renders with or without the newer fields. */
export function DiagnosticsPanel({ alignment, camera, sceneVersion, liveSize, now, overlay, onOverlay, exportUrl }: {
  alignment: CameraAlignment | null; camera?: CameraCalibration; sceneVersion?: number; liveSize?: { width: number; height: number } | null; now: number;
  /** Whether the match overlay is drawn over the video; absent when there are no overlay points. */
  overlay?: boolean; onOverlay?: (shown: boolean) => void; exportUrl?: string }) {
  if (!alignment && !camera) return null;
  const diagnostics = alignment?.diagnostics ?? undefined, status = alignment ? alignmentStatus(alignment) : undefined;
  const created = alignment ? Date.parse(alignment.createdAt) : NaN, ended = alignment && terminal(alignment.state) && alignment.updatedAt ? Date.parse(alignment.updatedAt) : now;
  const timings = formatTimings(alignment?.timings);
  const failed = alignment && (alignment.state === "FAILED" || alignment.state === "CANCELLED");
  const geometry = camera?.geometry ?? undefined;
  const size = liveSize ?? (camera ? { width: camera.imageWidth, height: camera.imageHeight } : undefined);
  const localizedAt = geometry?.localizedAt ?? camera?.updatedAt, localizedTime = localizedAt ? Date.parse(localizedAt) : NaN;
  const cameraMethod = geometry?.method ?? (geometry?.source === "floor-points" ? "floor_points_homography" : camera && !geometry ? "floor_points_homography" : undefined);
  const cameraIntrinsics = geometry?.intrinsicsSource ?? (geometry?.source === "floor-points" ? "floor_points" : undefined);
  return <details className="room-alignment-diagnostics">
    <summary>Localization diagnostics{status ? ` · ${statusLabel(status)}` : ""}{alignment?.errorCode ? ` · ${alignment.errorCode}` : ""}</summary>
    {alignment && <section><h4>Last localization request</h4><dl>
      {row("Status", statusLabel(status))}
      {row("Current stage", alignment.stage ? stageLabel(alignment.stage) : undefined)}
      {row("Elapsed", Number.isFinite(created) ? formatMs(Math.max(0, ended - created)) : undefined)}
      {row("Stage timings", timings.length ? <ul>{timings.map(t => <li key={t.stage}>{t.label}: {t.text}</li>)}</ul> : "Not reported by the localizer")}
      {row("Method", diagnostics?.method || alignment.method ? methodLabel(diagnostics?.method ?? alignment.method) : undefined)}
      {row(failed ? "Best rejected match" : "Inliers / matches", number(diagnostics?.inliers) ? `${diagnostics.inliers}${number(diagnostics.matches) ? ` / ${diagnostics.matches}` : ""}` : undefined)}
      {row("Inlier ratio", percent(diagnostics?.inlierRatio))}
      {row("Reprojection RMSE", number(diagnostics?.reprojectionRmsePx) ? `${diagnostics.reprojectionRmsePx.toFixed(2)} px at ${size ? `${size.width}×${size.height}` : "live resolution"}` : undefined)}
      {row("Image coverage", diagnostics?.coverage && number(diagnostics.coverage.spanX) && number(diagnostics.coverage.spanY) ? `${percent(diagnostics.coverage.spanX)} × ${percent(diagnostics.coverage.spanY)}${number(diagnostics.coverage.cells) ? ` · ${diagnostics.coverage.cells} cells` : ""}` : undefined)}
      {row("References checked", number(diagnostics?.referencesChecked) ? diagnostics.referencesChecked : undefined)}
      {row("Intrinsics", diagnostics?.intrinsicsSource ? intrinsicsLabel(diagnostics.intrinsicsSource) : undefined)}
      {failed && row("Reason", <>{alignment.errorCode ? <><strong>{alignment.errorCode}</strong> · {errorText(alignment.errorCode).title}</> : "No error code reported"}{alignment.error && <small>{alignment.error}</small>}</>)}
      {row("Request id", <code>{alignment.id}</code>)}
      {row("Frame id", alignment.frameId ? <code>{alignment.frameId}</code> : undefined)}
    </dl></section>}
    {(alignment || camera) && <section><h4>Revisions</h4><dl>
      {row("Scene version", camera?.sceneVersion ?? sceneVersion)}
      {row("Geometry revision", size ? `${size.width}×${size.height} (browser source)` : undefined)}
      {row("Calibration id", camera ? <code>{camera.revision}</code> : "Not saved yet")}
    </dl></section>}
    {camera && <section><h4>Saved camera</h4><dl>
      {row("Method", methodLabel(cameraMethod))}
      {geometry && row("Inliers", geometry.inliers)}
      {geometry && row("Inlier ratio", percent(geometry.inlierRatio))}
      {geometry && row("Reprojection RMSE", number(geometry.reprojectionErrorPx) ? `${geometry.reprojectionErrorPx.toFixed(2)} px at ${camera.imageWidth}×${camera.imageHeight}` : undefined)}
      {!geometry && row("Floor fit residual", `${(camera.fitErrorMeters * 100).toFixed(1)} cm (reference consistency, not accuracy)`)}
      {row("Intrinsics", cameraIntrinsics ? intrinsicsLabel(cameraIntrinsics) : geometry ? "Not reported" : undefined)}
      {row(geometry?.localizedAt ? "Localized at" : "Saved at", Number.isFinite(localizedTime) ? `${new Date(localizedTime).toLocaleString()} (${formatAge(now - localizedTime)})` : undefined)}
      {camera.sceneVersion !== sceneVersion && sceneVersion !== undefined && row("State", "Located for an older room version; locate it again")}
    </dl>{exportUrl && geometry && <a className="room-link-button" href={exportUrl} download={`localization-${camera.id}.json`}>Export localization (contract v1 JSON)</a>}</section>}
    {onOverlay && <label className="room-alignment-overlay-toggle"><input type="checkbox" checked={!!overlay} onChange={event => onOverlay(event.target.checked)} /> Show match overlay <small>green dot = matched image point, red cross = room point projected by the found pose</small></label>}
  </details>;
}
