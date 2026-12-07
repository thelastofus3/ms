import { useEffect, useRef, useState, type MutableRefObject } from "react";
import { CameraTracking } from "./CameraTracking";
import { sharedPeople } from "./fusion";
import * as lhcApi from "./lhc";
import { LhcCameraPicker } from "./LhcCameraPicker";
import type { CameraCaptureControl, LiveCameraState } from "./types";

const MAX_CAMERAS = 4, LIST_POLL_MS = 3000, THUMBNAIL_MS = 10000;
type Mode = "browser" | "lhc";
const modeKey = (jobId: string) => `room-tracking-source-v1:${jobId}`;
const storedMode = (jobId: string): Mode => { try { return localStorage.getItem(modeKey(jobId)) === "lhc" ? "lhc" : "browser"; } catch { return "browser"; } };
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const pause = (milliseconds: number, signal: AbortSignal) => new Promise<void>(resolve => { const timer = setTimeout(resolve, milliseconds); signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true }); });
/** True while the page is shown; false after `pagehide` until it is shown again. */
function usePageVisible() {
  const [visible, setVisible] = useState(() => typeof document === "undefined" || !document.hidden);
  useEffect(() => {
    const update = () => setVisible(!document.hidden), hide = () => setVisible(false), show = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", update); window.addEventListener("pagehide", hide); window.addEventListener("pageshow", show);
    return () => { document.removeEventListener("visibilitychange", update); window.removeEventListener("pagehide", hide); window.removeEventListener("pageshow", show); };
  }, []);
  return visible;
}

/** Several cameras running at once in this browser; each keeps capturing while another one is on screen. Cameras come from this browser or from an LHC room. */
export function CameraDeck({ jobId, active = true, onState, controlRef }: { jobId: string; active?: boolean; onState?: (state: LiveCameraState | null) => void; controlRef?: MutableRefObject<CameraCaptureControl | null> }) {
  const [slots, setSlots] = useState([1]), [current, setCurrent] = useState("slot-1"), [states, setStates] = useState<Record<string, LiveCameraState | null>>({});
  const nextSlot = useRef(2), shared = useRef(sharedPeople(jobId)), controls = useRef(new Map<string, MutableRefObject<CameraCaptureControl | null>>()), onStateRef = useRef(onState);
  onStateRef.current = onState;
  const visible = usePageVisible();
  // LHC: null rooms = this server has no LHC source, and the selector stays hidden.
  const [mode, setMode] = useState<Mode>(() => storedMode(jobId)), [lhcRooms, setLhcRooms] = useState<lhcApi.LhcRoom[] | null>(null), [lhcRoomId, setLhcRoomId] = useState("");
  const [lhcCameras, setLhcCameras] = useState<lhcApi.LhcCamera[]>([]), [lhcLoaded, setLhcLoaded] = useState(false), [lhcError, setLhcError] = useState(""), [selectedLhc, setSelectedLhc] = useState<string[]>([]);
  const [thumbnails, setThumbnails] = useState<Record<string, string>>({}), [locating, setLocating] = useState(false);
  const lhcMode = mode === "lhc" && !!lhcRooms;
  const lhcCamerasRef = useRef(lhcCameras), selectedRef = useRef(selectedLhc);
  lhcCamerasRef.current = lhcCameras; selectedRef.current = selectedLhc;
  const keys = lhcMode ? selectedLhc.map(id => `lhc-${id}`) : slots.map(slot => `slot-${slot}`);
  const shownKey = keys.includes(current) ? current : keys[0];
  const control = (key: string) => { let ref = controls.current.get(key); if (!ref) { ref = { current: null }; controls.current.set(key, ref); } return ref; };
  useEffect(() => {
    if (!controlRef) return;
    const all = { stopCamera: () => controls.current.forEach(ref => ref.current?.stopCamera()) }; controlRef.current = all;
    return () => { if (controlRef.current === all) controlRef.current = null; };
  }, [controlRef]);
  useEffect(() => {
    // The rest of the app follows one summary: the camera that is tracking, else any running one.
    const known = keys.flatMap(key => states[key] ? [states[key]!] : []), running = known.filter(state => state.cameraRunning);
    const primary = running.find(state => state.tracking) ?? running[0] ?? (shownKey ? states[shownKey] : undefined) ?? known[0];
    onStateRef.current?.(primary ? { ...primary, name: running.length > 1 ? `${running.length} cameras` : primary.name, cameraRunning: running.length > 0, tracking: running.some(state => state.tracking),
      detectedCount: Math.max(0, ...known.map(state => state.detectedCount)), positionedCount: known.reduce((sum, state) => sum + state.positionedCount, 0), estimatedCount: known.reduce((sum, state) => sum + (state.estimatedCount ?? 0), 0) } : null);
  }, [states, keys.join(), shownKey]);
  useEffect(() => () => onStateRef.current?.(null), []);
  useEffect(() => {
    if (!jobId) return;
    const abort = new AbortController();
    void lhcApi.rooms(abort.signal).then(async rooms => {
      if (abort.signal.aborted) return;
      // The snapshot and tracking rates this room service allows (older services: the legacy one snapshot per 1.25 s).
      try { await lhcApi.config(abort.signal); } catch { /* Keep the legacy pace. */ }
      if (abort.signal.aborted) return;
      setLhcRooms(rooms);
      try {
        const linked = await lhcApi.linkedRoom(jobId, abort.signal);
        if (!abort.signal.aborted && linked && rooms.some(room => room.roomId === linked)) setLhcRoomId(value => value || linked);
      } catch (error) { if (!abort.signal.aborted) setLhcError(`The LHC room linked to this room could not be read: ${message(error)}`); }
    }).catch(error => {
      if (abort.signal.aborted) return;
      // Not configured, an older room service, or an account without LHC access: no LHC source at all. Other failures show it, with the reason.
      if (error instanceof lhcApi.LhcError && error.hidesSource) { setLhcRooms(null); return; }
      setLhcRooms([]); setLhcError(message(error));
    });
    return () => abort.abort();
  }, [jobId]);
  const polling = lhcMode && !!lhcRoomId && visible && (active || selectedLhc.length > 0);
  useEffect(() => {
    if (!polling) return;
    const abort = new AbortController();
    void (async () => {
      let failures = 0;
      while (!abort.signal.aborted) {
        let wait = LIST_POLL_MS;
        try { const list = await lhcApi.cameras(lhcRoomId, abort.signal); if (abort.signal.aborted) return; setLhcCameras(list); setLhcLoaded(true); setLhcError(""); failures = 0; }
        catch (error) {
          if (abort.signal.aborted) return;
          const failure = error instanceof lhcApi.LhcError ? error : null;
          wait = Math.max(LIST_POLL_MS, failure ? lhcApi.retryDelay(failure, ++failures) : LIST_POLL_MS); setLhcError(message(error));
        }
        await pause(wait, abort.signal);
      }
    })();
    return () => abort.abort();
  }, [polling, lhcRoomId]);
  useEffect(() => {
    // Thumbnails of cameras not in use, one snapshot each per 10 s (a selected camera's own slot is already taking its snapshots).
    if (!polling || !active) return;
    const abort = new AbortController();
    void (async () => {
      while (!abort.signal.aborted) {
        for (const camera of lhcCamerasRef.current.filter(camera => lhcApi.selectable(camera) && !selectedRef.current.includes(camera.cameraId))) {
          try {
            const frame = await lhcApi.snapshot(lhcRoomId, camera.cameraId, abort.signal); if (abort.signal.aborted) return;
            const url = URL.createObjectURL(frame.blob);
            setThumbnails(value => { if (value[camera.cameraId]) URL.revokeObjectURL(value[camera.cameraId]); return { ...value, [camera.cameraId]: url }; });
          } catch { if (abort.signal.aborted) return; }
        }
        await pause(THUMBNAIL_MS, abort.signal);
      }
    })();
    return () => abort.abort();
  }, [polling, active, lhcRoomId, lhcLoaded]);
  useEffect(() => () => { setThumbnails(value => { Object.values(value).forEach(url => URL.revokeObjectURL(url)); return {}; }); }, [lhcRoomId]);

  const switchMode = (next: Mode) => {
    if (next === mode) return;
    if (keys.some(key => states[key]?.cameraRunning) && !window.confirm("Switching the camera source stops the cameras running now. Continue?")) return;
    keys.forEach(key => controls.current.get(key)?.current?.stopCamera());
    setMode(next); setStates({});
    try { localStorage.setItem(modeKey(jobId), next); } catch { /* The choice is only a convenience. */ }
  };
  const chooseRoom = async (roomId: string) => {
    if (roomId === lhcRoomId) return;
    setLhcError("");
    try {
      const linked = await lhcApi.linkedRoom(jobId);
      if (linked && linked !== roomId && !window.confirm(`This room is linked to the LHC room ${linked}. Link it to ${roomId} instead? Cameras located for ${linked} stay saved but no longer match (and their exported poses become stale) until you link ${linked} again.`)) return;
      if (linked !== roomId) await lhcApi.link(jobId, roomId);
      selectedLhc.forEach(id => controls.current.get(`lhc-${id}`)?.current?.stopCamera());
      setSelectedLhc([]); setLhcCameras([]); setLhcLoaded(false); setLhcRoomId(roomId);
    } catch (error) { setLhcError(message(error)); }
  };
  const toggleLhc = (cameraId: string, on: boolean) => {
    if (on) { if (selectedLhc.length < MAX_CAMERAS && !selectedLhc.includes(cameraId)) { setSelectedLhc(value => [...value, cameraId]); setCurrent(`lhc-${cameraId}`); } return; }
    controls.current.get(`lhc-${cameraId}`)?.current?.stopCamera(); controls.current.delete(`lhc-${cameraId}`);
    setSelectedLhc(value => value.filter(id => id !== cameraId)); setStates(({ [`lhc-${cameraId}`]: _removed, ...kept }) => kept);
  };
  const locateSelected = async () => {
    // The room API runs one alignment per room at a time.
    setLocating(true);
    try { for (const id of selectedLhc) { setCurrent(`lhc-${id}`); await controls.current.get(`lhc-${id}`)?.current?.locate?.(); } }
    finally { setLocating(false); }
  };
  const add = () => { const slot = nextSlot.current++; setSlots(value => [...value, slot]); setCurrent(`slot-${slot}`); };
  const remove = (key: string) => {
    controls.current.get(key)?.current?.stopCamera(); controls.current.delete(key);
    const rest = slots.filter(value => `slot-${value}` !== key);
    setSlots(rest); setStates(({ [key]: _removed, ...kept }) => kept); if (current === key) setCurrent(`slot-${rest[0]}`);
  };
  const lhcName = (id: string) => lhcCameras.find(camera => camera.cameraId === id)?.name ?? id;
  const deck = jobId ? <nav className="camera-deck" aria-label="Cameras in this browser">
    {lhcRooms && <div className="camera-deck-source" role="group" aria-label="Camera source"><span>Source</span><button aria-pressed={mode === "browser"} onClick={() => switchMode("browser")}>Local browser</button><button aria-pressed={mode === "lhc"} onClick={() => switchMode("lhc")}>LHC room</button></div>}
    {keys.map((key, index) => {
      const state = states[key];
      return <button key={key} aria-pressed={key === shownKey} data-state={state?.tracking ? "tracking" : state?.cameraRunning ? "running" : "idle"} onClick={() => setCurrent(key)}>
        <span aria-hidden="true" />{lhcMode ? lhcName(key.slice(4)) : `Camera ${index + 1}`}<small>{state?.tracking ? `${state.name} · live` : state?.cameraRunning ? `${state.name} · on` : "Off"}</small>
      </button>;
    })}
    {!lhcMode && <button className="camera-deck-add" disabled={slots.length >= MAX_CAMERAS} onClick={add}>+ Add camera</button>}
    {!lhcMode && slots.length > 1 && <button className="camera-deck-remove" onClick={() => remove(shownKey)}>Remove this camera</button>}
    {!lhcMode && slots.length > 1 && <p>Give each camera its own video source and saved configuration. A person seen by several cameras becomes one marker, placed where their views cross.</p>}
    {lhcMode && lhcRooms && <LhcCameraPicker rooms={lhcRooms} roomId={lhcRoomId} onRoom={roomId => void chooseRoom(roomId)} cameras={lhcCameras} loaded={lhcLoaded} selected={selectedLhc} onToggle={toggleLhc} max={MAX_CAMERAS}
      thumbnails={thumbnails} error={lhcError} onLocate={() => void locateSelected()} locating={locating} />}
  </nav> : undefined;
  if (lhcMode && !selectedLhc.length) return <main className="room-tracking" hidden={!active}><header className="room-tracking-heading"><div><p className="eyebrow">Live camera tracking</p><h1>LHC cameras</h1><p>Choose the LHC room that shows this room, then pick up to four of its cameras.</p></div></header>{deck}</main>;
  return <>{lhcMode ? selectedLhc.map(id => <CameraTracking key={`lhc-${id}`} jobId={jobId} active={active && `lhc-${id}` === shownKey} deck={deck} shared={shared.current} source={`lhc-${id}`}
      input={{ kind: "lhc", roomId: lhcRoomId, cameraId: id, name: lhcName(id) }} lhcCamera={lhcCameras.find(camera => camera.cameraId === id) ?? null}
      onState={state => setStates(value => value[`lhc-${id}`] === state ? value : { ...value, [`lhc-${id}`]: state })} controlRef={control(`lhc-${id}`)} />)
    : slots.map(slot => <CameraTracking key={slot} jobId={jobId} active={active && `slot-${slot}` === shownKey} deck={deck} shared={shared.current} source={`slot-${slot}`}
      onState={state => setStates(value => value[`slot-${slot}`] === state ? value : { ...value, [`slot-${slot}`]: state })} controlRef={control(`slot-${slot}`)} />)}</>;
}
