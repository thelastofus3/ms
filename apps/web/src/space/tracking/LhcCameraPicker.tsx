import { selectable, type LhcCamera, type LhcRoom } from "./lhc";

const time = (value: string | null) => { const parsed = value ? Date.parse(value) : NaN; return Number.isFinite(parsed) ? new Date(parsed).toLocaleTimeString() : "never"; };
/** LHC room choice and its cameras; the deck owns polling and selection, this only shows them. */
export function LhcCameraPicker({ rooms, roomId, onRoom, cameras, loaded, selected, onToggle, max, thumbnails, error, onLocate, locating }: {
  rooms: LhcRoom[]; roomId: string; onRoom: (roomId: string) => void; cameras: LhcCamera[]; loaded: boolean; selected: string[]; onToggle: (cameraId: string, on: boolean) => void; max: number;
  thumbnails: Record<string, string>; error: string; onLocate: () => void; locating: boolean }) {
  return <section className="lhc-picker" aria-label="LHC cameras">
    <label>LHC room<select value={roomId} onChange={event => onRoom(event.target.value)}><option value="" disabled>Choose an LHC room</option>{rooms.map(room => <option key={room.roomId} value={room.roomId}>{room.name}</option>)}</select></label>
    {error && <p className="room-notice" role="status">{error}</p>}
    {roomId && !loaded && !error && <p className="room-help" role="status">Loading LHC cameras...</p>}
    {roomId && loaded && !cameras.length && <p className="room-help">This LHC room has no cameras available to this service.</p>}
    {!!cameras.length && <ul className="lhc-camera-list">{cameras.map(camera => {
      const on = selected.includes(camera.cameraId), usable = selectable(camera), full = !on && selected.length >= max;
      return <li key={camera.cameraId} data-status={camera.status} data-selected={on}>
        <label><input type="checkbox" checked={on} disabled={!on && (!usable || full)} onChange={event => onToggle(camera.cameraId, event.target.checked)} aria-label={`Use LHC camera ${camera.name}`} />
          {thumbnails[camera.cameraId] ? <img src={thumbnails[camera.cameraId]} alt="" /> : <span className="lhc-thumb-empty" aria-hidden="true" />}
          <span className="lhc-camera-text"><strong>{camera.name}</strong><span className="lhc-status" data-status={camera.status}>{camera.status}</span>
            <small>{camera.video.width && camera.video.height ? `${camera.video.width}×${camera.video.height}` : "size unknown"}{camera.video.fps ? ` · ${camera.video.fps} fps` : ""} · {camera.kind === "ptz" ? "PTZ" : "fixed"} · telemetry {camera.capabilities.ptzTelemetry ? "yes" : "no"} · last frame {time(camera.lastFrameAt)}</small>
            {!usable && <small>{camera.capabilities.snapshot ? "Unavailable while offline or unknown." : "Gives no snapshots."}</small>}</span></label>
      </li>;
    })}</ul>}
    {!!cameras.length && <p className="room-help">Choose up to {max} cameras. Each one gets its own tab above with snapshots, locating and people.</p>}
    {selected.length > 0 && <button className="primary" disabled={locating} onClick={onLocate}>{locating ? "Locating selected cameras..." : "Locate selected"}</button>}
  </section>;
}
