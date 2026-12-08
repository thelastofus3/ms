import { useEffect, useRef, useState } from "react";
import * as api from "./api";
import { RoomRenderer } from "./renderer";
import type { Job, RoomManifest } from "./types";
import * as trackingApi from "./tracking/api";
import { PeopleAvatarPicker } from "./PeopleAvatarPicker";
import { forgetTestAvatars, TestAvatarsPanel, testModeSaved } from "./TestAvatarsPanel";
import { PeopleFusion, sharedPeople, type CameraObservation } from "./tracking/fusion";
import type { CameraCalibration, LiveCameraState, TrackingSnapshot, WorldPerson } from "./tracking/types";
import { DEFAULT_DISPLAY_MODE, DISPLAY_MODES, RateMeter, type DisplayMode } from "./tracking/interpolation";
import "./style.css";
import "./viewer.css";

export function RoomViewer({ jobId, localCamera, stopCamera }: { jobId: string; localCamera?: LiveCameraState | null; stopCamera?: () => void }) {
  const container = useRef<HTMLElement>(null), host = useRef<HTMLDivElement>(null), renderer = useRef<RoomRenderer | undefined>(undefined);
  const [room, setRoom] = useState<Job | null>(null), [scene, setScene] = useState<RoomManifest | null>(null), [rooms, setRooms] = useState<Job[]>([]);
  const [loading, setLoading] = useState(true), [error, setError] = useState(""), [status, setStatus] = useState("Opening your room…");
  const [walking, setWalking] = useState(false), [fullscreen, setFullscreen] = useState(false), [live, setLive] = useState(true);
  const [people, setPeople] = useState<WorldPerson[]>([]), [cameraCount, setCameraCount] = useState(0), [trackingError, setTrackingError] = useState("");
  const [cameras, setCameras] = useState<CameraCalibration[]>([]), [referenceCamera, setReferenceCamera] = useState("");
  const fusion = useRef(new PeopleFusion()), camerasRef = useRef<CameraCalibration[]>([]);
  camerasRef.current = cameras;
  const [showReferences, setShowReferences] = useState(true);
  /** Hand-placed animated avatars, local to this browser (kept for the tab, per room, until test mode is left). */
  const [testing, setTesting] = useState(() => testModeSaved(jobId));
  const [showCameraPositions, setShowCameraPositions] = useState(true);
  /** Measured update rates of the live people, refreshed once a second. */
  const [rates, setRates] = useState<{ cameraHz: number; fixHz: number; renderHz: number; ingestMs: number; mode: DisplayMode } | null>(null);
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const view = jobId && host.current ? new RoomRenderer(host.current) : undefined;
    renderer.current = view;
    if (view) view.onStatus = setStatus;
    // `#room-viewer?job=…&display=off|interpolate|predict` compares how markers move between measurements.
    const requested = new URLSearchParams(location.hash.split("?")[1] || "").get("display") as DisplayMode | null;
    view?.setDisplayMode(requested && DISPLAY_MODES.includes(requested) ? requested : DEFAULT_DISPLAY_MODE);
    const load = async () => {
      try {
        if (!jobId) { const list = await api.jobs(controller.signal); if (active) setRooms(list.filter(job => ["READY", "IMPORTED"].includes(job.state) && job.manifestUrl)); return; }
        const job = await api.job(jobId);
        if (!active) return;
        setRoom(job);
        if (!job.manifestUrl) throw Error("This room is still reconstructing. Open its setup page to see progress.");
        const manifest = await api.manifest(job.manifestUrl);
        if (!active) return;
        if (!manifest.ready && manifest.sourceType !== "gaussian-ply") throw Error("Finish the room scale, floor and walking-area setup before opening the viewer.");
        await view!.load(manifest);
        if (!active) return;
        view!.setTool("review"); setScene(manifest); setStatus(manifest.sourceType === "gaussian-ply" && !manifest.ready ? "Imported PLY ready. Drag to orbit, right-drag to pan and scroll to zoom." : "Room ready. Start walking or explore from above.");
      } catch (e) { if (active) setError(e instanceof Error ? e.message : String(e)); }
      finally { if (active) setLoading(false); }
    };
    void load();
    const changed = () => setFullscreen(document.fullscreenElement === container.current);
    document.addEventListener("fullscreenchange", changed);
    return () => { active = false; controller.abort(); document.removeEventListener("fullscreenchange", changed); view?.dispose(); renderer.current = undefined; };
  }, [jobId]);
  useEffect(() => {
    setCameras([]);
    if (!scene || !scene.ready) return;
    let active = true, timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    const refresh = async () => {
      try {
        const configs = await trackingApi.cameras(jobId, controller.signal);
        if (!active) return;
        const current = configs.filter(camera => camera.sceneVersion === scene.version);
        setCameras(current);
        setReferenceCamera(selected => current.some(camera => camera.id === selected && camera.points.length) ? selected : current.find(camera => camera.points.length)?.id ?? "");
      } catch { /* Live snapshot errors are displayed separately. */ }
      finally { if (active) timer = setTimeout(() => void refresh(), 5000); }
    };
    void refresh();
    return () => { active = false; controller.abort(); clearTimeout(timer); };
  }, [jobId, scene, localCamera?.calibrationUsable]);
  useEffect(() => {
    renderer.current?.setTrackingCameras(showCameraPositions ? cameras : []);
  }, [cameras, scene, showCameraPositions]);
  useEffect(() => {
    renderer.current?.markFloorReferences(showReferences ? cameras.find(camera => camera.id === referenceCamera)?.points.map(pair => pair.world) ?? [] : []);
  }, [cameras, referenceCamera, showReferences, scene]);
  useEffect(() => {
    renderer.current?.setPeople([]); setPeople([]); setCameraCount(0); setTrackingError(""); fusion.current.reset();
    if (!scene || !live || !scene.ready) return;
    let active = true, timer: ReturnType<typeof setTimeout> | undefined, lastSuccess = Date.now();
    const controller = new AbortController();
    let remote: CameraObservation[] = [], failure = "";
    // Per camera: capture time of the newest frame seen. A server snapshot's capture time is rebuilt from its age on every
    // poll and wobbles by the request time, so only a step of more than 100 ms is a new frame.
    const newest = new Map<string, number>(), cameraRate = new RateMeter(), ages: number[] = [];
    // Cameras running in this browser are read directly: fresher than the server's copy, and they carry the body pose
    // that makes an avatar repeat the person's movement. A failed request no longer wipes everyone off the room.
    const show = () => {
      if (!active) return;
      const now = Date.now(), local = sharedPeople(jobId).observations(now), seen = [...local, ...remote.filter(camera => camera.expiresAt > now && !local.some(own => own.cameraId === camera.cameraId))];
      let fresh = false;
      for (const camera of seen) if (camera.capturedAt !== undefined && camera.capturedAt > (newest.get(camera.cameraId) ?? -Infinity) + 100) { newest.set(camera.cameraId, camera.capturedAt); cameraRate.tick(now); fresh = true; }
      // One marker per person: cameras that see the same person are combined where their views cross. Each camera keeps the
      // capture time of its newest frame, so a person's `measuredAt` advances only when a camera that sees them has a new one.
      const observations = fusion.current.update(seen.map(camera => camera.capturedAt === undefined ? camera : { ...camera, capturedAt: newest.get(camera.cameraId) ?? camera.capturedAt }), now);
      renderer.current?.setPeople(observations, fresh); setPeople(observations); setCameraCount(seen.length); setTrackingError(seen.length ? "" : failure);
    };
    // Shown the moment a camera here has a new frame, not at the next quarter-second poll.
    const unsubscribe = sharedPeople(jobId).subscribe(show);
    const poll = async () => {
      const started = Date.now();
      failure = "";
      try {
        const snapshot = await api.request<TrackingSnapshot>(`/v1/rooms/jobs/${jobId}/tracking?sceneVersion=${scene.version}`, undefined, controller.signal);
        if (!active) return;
        const delay = Date.now() - started;
        remote = snapshot.cameras.map(camera => {
          const center = camerasRef.current.find(saved => saved.id === camera.cameraId)?.geometry?.center;
          return { cameraId: camera.cameraId, name: camera.name, people: camera.people, expiresAt: Date.now() + Math.max(0, 3000 - camera.ageMs - delay), capturedAt: Date.now() - camera.ageMs - delay, center: center && { x: center.x, z: center.z }, height: center && center.y - (scene.navigation?.floorY ?? 0) };
        });
        lastSuccess = Date.now();
      } catch (e) { if (!active) return; failure = e instanceof Error ? e.message : String(e); }
      show();
      if (active) timer = setTimeout(() => void poll(), 250);
    };
    void poll();
    const expiry = setInterval(() => {
      setPeople(current => current.some(person => person.expiresAt <= Date.now()) ? current.filter(person => person.expiresAt > Date.now()) : current);
      if (Date.now() - lastSuccess >= 3000 && !sharedPeople(jobId).observations(Date.now()).length) setCameraCount(0);
      // Sampled at a random phase to the frames, the newest measurement's age averages to the ingest-to-render latency.
      const latest = Math.max(...newest.values()); if (Number.isFinite(latest) && Date.now() - latest < 3000) ages.push(Date.now() - latest); if (ages.length > 25) ages.shift();
    }, 200);
    const report = setInterval(() => {
      const stats = renderer.current?.displayStats(), cameras = Math.max(1, [...newest.values()].filter(at => Date.now() - at < 3000).length);
      if (stats) setRates({ cameraHz: cameraRate.hz(Date.now()) / cameras, fixHz: stats.fixHz, renderHz: stats.renderHz, ingestMs: ages.length ? ages.reduce((a, b) => a + b, 0) / ages.length : NaN, mode: stats.mode });
    }, 1000);
    return () => { active = false; unsubscribe(); controller.abort(); clearTimeout(timer); clearInterval(expiry); clearInterval(report); setRates(null); renderer.current?.setPeople([]); };
  }, [scene, live, jobId]);
  const walk = async () => {
    try { setError(""); await renderer.current?.walk(); setWalking(true); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  };
  const inspect = () => { renderer.current?.inspect(); setWalking(false); };
  const toggleFullscreen = async () => {
    try {
      if (document.fullscreenElement === container.current) await document.exitFullscreen();
      else { if (document.pointerLockElement) document.exitPointerLock(); await container.current?.requestFullscreen(); }
    } catch (e) { setError(e instanceof Error ? e.message : "Fullscreen is unavailable in this browser."); }
  };
  const local = localCamera?.jobId === jobId ? localCamera : null;
  // An imported PLY stays an orbit-only scene until its room setup is saved; then it is walked and tracked like any room.
  const imported = scene ? scene.sourceType === "gaussian-ply" && !scene.ready : room?.state === "IMPORTED";
  const estimatedCount = people.filter(person => person.positionMethod === "estimated").length;
  const referenceCameras = cameras.filter(camera => camera.points.length > 0);
  const liveStatus = !live ? "Live markers are hidden. Camera capture continues until you stop it."
    : people.length ? `${people.length - estimatedCount} floor-based position${people.length - estimatedCount === 1 ? "" : "s"} and ${estimatedCount} body-depth estimate${estimatedCount === 1 ? "" : "s"}. Amber estimates include an uncertainty radius. Use Find humans to bring markers into view.`
    : local?.cameraRunning ? local.error ? local.error
      : local.detectionState === "failed" ? "Person detection stopped. Open camera controls to retry."
      : local.detectionState === "paused" ? "Manual camera calibration is in progress. Save the floor matches or return to automatic camera alignment."
      : local.positionMessage ? local.positionMessage
      : !local.calibrationUsable ? "People are recognized automatically. Open Camera controls and automatically locate this camera once to display room positions."
      : !local.fixedConfirmed ? "Confirm that the saved camera has not moved in Camera controls."
      : local.starting || local.detectionState === "loading" ? "Starting live person tracking..."
      : !local.tracking ? "Camera is on, but 3D tracking is stopped. Enable it in Camera controls."
      : Date.now() - local.lastDetectionAt >= 1500 ? "Waiting for a fresh camera frame. Old positions have expired."
      : !local.detectedCount ? "Camera tracking is live. No person is detected in the video."
      : "Human detected, but no usable room position is available. Camera controls show the positioning reason."
    : cameraCount ? "A camera is live, but has no usable human positions yet. Open its Camera controls to see the positioning reason."
    : cameras.length ? "Camera calibration is saved. Start its camera and confirm it is still fixed to display live human positions."
    : "Connect and automatically locate a fixed camera to display live human positions.";
  if (!jobId) return <main className="room-studio room-viewer-library"><header className="room-heading"><div><p className="eyebrow">Room viewer</p><h1>Explore a room</h1><p>Choose a calibrated room to walk through, or an imported PLY scene to orbit.</p></div></header>
    {loading && <p role="status">Loading your rooms…</p>}{error && <p className="room-error" role="alert">{error}</p>}
    <div className="room-viewer-choices">{rooms.map(job => <a key={job.id} href={`#room-viewer?job=${job.id}`}><strong>{job.name}</strong><span>Open viewer →</span></a>)}</div>
    {!loading && !rooms.length && <p>No viewable scenes yet. <a href="#rooms">Open room reconstruction</a> to finish setup.</p>}
  </main>;
  return <main className="room-studio room-viewer-page">
    <header className="room-viewer-heading"><div><p className="eyebrow">Room viewer</p><h1>{room?.name || "Your room"}</h1><p>{imported ? "Drag to orbit · Right-drag to pan · Scroll to zoom" : "WASD to move · Mouse to look · Escape releases the mouse"}</p></div>{!imported && <div className="room-tool-actions"><a href={`#rooms?job=${jobId}`}>Edit room setup</a><a href={`#room-tracking?job=${jobId}`}>Set up live cameras</a></div>}</header>
    <section className="room-explorer" ref={container} aria-label={imported ? "Imported PLY orbit viewer" : "Room walking viewer"}>
      <div className="room-explorer-canvas" ref={host} />
      <div className="room-explorer-toolbar">
        <div className="room-tool-actions">{!imported && <button className="room-primary" disabled={loading || !scene} onClick={() => void walk()}>{walking ? "Restart at start point" : "Start walking"}</button>}<button disabled={!scene} onClick={inspect}>Orbit view</button><button disabled={!scene} onClick={() => { inspect(); renderer.current?.topView(); }}>Top view</button><button disabled={!scene} onClick={() => { inspect(); renderer.current?.resetView(); }}>Reset view</button>{!imported && <button disabled={!people.length} onClick={() => { if (renderer.current?.focusPeople()) { setWalking(false); setStatus("Showing current human positions."); } }}>Find humans</button>}{!imported && <button aria-pressed={testing} disabled={!scene?.ready} title="Place avatars by hand and play animations. Only you see them." onClick={() => { if (testing) forgetTestAvatars(jobId); else { inspect(); setStatus("Test mode: click the floor to place an avatar."); } setTesting(!testing); }}>{testing ? "Leave test mode" : "Test avatars"}</button>}</div>
        <button disabled={!document.fullscreenEnabled} onClick={() => void toggleFullscreen()}>{fullscreen ? "Exit fullscreen" : "Fullscreen"}</button>
      </div>
      {testing && scene?.ready && <TestAvatarsPanel jobId={jobId} sceneVersion={scene.version} renderer={renderer} livePeople={people.length} />}
      <div className="room-explorer-status" role="status">{loading ? "Downloading reconstructed room…" : status}</div>
      {error && <p className="room-error room-explorer-error" role="alert">{error} <a href={`#rooms?job=${jobId}`}>Open setup</a></p>}
      {!imported && <div className="room-explorer-live"><label><input type="checkbox" checked={live} onChange={e => setLive(e.target.checked)} /> Live human markers</label>{scene && <span>{people.length - estimatedCount} floor-based · {estimatedCount} estimated · {cameraCount} active camera{cameraCount === 1 ? "" : "s"}</span>}
        {scene && live && rates && cameraCount > 0 && <span className="room-explorer-rates" title="Measured: new frames per camera, new combined positions, frames drawn (each one moves the markers unless motion is off), and the age of the newest measurement when drawn (exposure time not included).">Measured {rates.cameraHz.toFixed(1)} Hz per camera · positions {rates.fixHz.toFixed(1)} Hz · drawn {rates.renderHz.toFixed(0)} Hz ({rates.mode === "off" ? "no motion between measurements" : rates.mode}){Number.isFinite(rates.ingestMs) ? ` · ingest-to-render ${Math.round(rates.ingestMs)} ms` : ""}</span>}{live && !cameraCount && !loading && <a href={`#room-tracking?job=${jobId}`}>{cameras.length ? "Camera controls" : "Connect a camera"}</a>}
        <PeopleAvatarPicker renderer={renderer} ready={!!scene} /></div>}
    </section>
    {imported && <p className="room-help">Imported Gaussian PLY · uncalibrated units · orbit viewing only. Walking, collision calibration and live camera localization require a reconstructed room.</p>}
    {trackingError && live && <p className="room-help" role="status">Live tracking unavailable: {trackingError}</p>}
    {!loading && scene && !imported && <div className="room-viewer-camera-status" role="status"><p>{liveStatus}</p><a href={`#room-tracking?job=${jobId}`}>Camera controls</a>{local?.cameraRunning && stopCamera && <button onClick={stopCamera}>Stop camera</button>}</div>}
    {cameras.some(camera => camera.geometry) && <div className="room-viewer-reference-controls"><label><input type="checkbox" checked={showCameraPositions} onChange={e => setShowCameraPositions(e.target.checked)} /> Show camera positions</label><span>Blue cameras show their saved location and viewing direction. Green and amber markers show people.</span></div>}
    {!!referenceCameras.length && <div className="room-viewer-reference-controls"><label><input type="checkbox" checked={showReferences} onChange={e => setShowReferences(e.target.checked)} /> Show manual camera floor matches</label>{referenceCameras.length > 1 && <select aria-label="Camera floor matches" value={referenceCamera} onChange={e => setReferenceCamera(e.target.value)}>{referenceCameras.map(camera => <option key={camera.id} value={camera.id}>{camera.name}</option>)}</select>}<span>The gold reference points calibrate a camera. They do not mark a person.</span></div>}
    {!imported && <p className="room-help">Your started camera keeps tracking while you use this viewer. Green markers use visible feet on the floor; amber body-depth estimates use assumed adult body dimensions and show uncertainty. A person seen by several cameras is one marker, placed where their views cross. People recognized by face in Live cameras wear their own avatar; everyone else is an anonymous track. Stop camera or close this tab to end capture; stale detections disappear automatically.</p>}
  </main>;
}
