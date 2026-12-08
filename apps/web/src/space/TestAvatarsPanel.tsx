import { useEffect, useState, type RefObject } from "react";
import type { RoomRenderer, TestAvatarSpec } from "./renderer";
import { CLIPS, clipLabel, type ClipName } from "../gaussian/clips";
import { avatarChoiceUrl, DEFAULT_AVATAR, useAvatarChoices } from "./PeopleAvatarPicker";
import { avatarLabel } from "./tracking/recognition";

/** Measured 2026-12-08 (headless Chromium, synthetic rigs in a 43k-Gaussian room): 8 avatars of 60k Gaussians ~237 fps (unchanged
 * from none), 8 of 150k ~135 fps. Real rooms of 1-3 M Gaussians leave less headroom, so the limit stays at eight. */
export const TEST_AVATAR_LIMIT = 8;
const storageKey = (jobId: string) => `room-test-avatars:${jobId}`;
/** Test avatars are kept per room for this tab (positions and animation settings only), so a reload keeps the scene. */
export const testModeSaved = (jobId: string) => { try { return sessionStorage.getItem(storageKey(jobId)) !== null; } catch { return false; } };
export const forgetTestAvatars = (jobId: string) => { try { sessionStorage.removeItem(storageKey(jobId)); } catch { /* storage unavailable */ } };
const valid = (spec: TestAvatarSpec) => !!spec && typeof spec.id === "string" && typeof spec.url === "string" && typeof spec.name === "string" && [spec.x, spec.z, spec.yaw, spec.min, spec.max].every(Number.isFinite) && CLIPS.some(clip => clip.name === spec.clip);
/**
 * The saved scene of this room version. Positions from another version (the room was rescaled or its floor or walking area
 * changed) are dropped, and so is every avatar that no longer stands on open floor.
 */
export function restoreTestAvatars(stored: string | null, version: number, standsAt: (x: number, z: number) => string): { specs: TestAvatarSpec[]; dropped: number } {
  let value: { version?: unknown; specs?: unknown } | null;
  try { value = JSON.parse(stored ?? "null"); } catch { return { specs: [], dropped: 0 }; }
  const list = (Array.isArray(value?.specs) ? value.specs : []) as TestAvatarSpec[];
  if (value?.version !== version) return { specs: [], dropped: list.length };
  const ids = new Set<string>(), specs = list.filter(spec => valid(spec) && !ids.has(spec.id) && !!ids.add(spec.id)).slice(0, TEST_AVATAR_LIMIT);
  const kept = specs.filter(spec => !standsAt(spec.x, spec.z));
  return { specs: kept, dropped: list.length - kept.length };
}

/**
 * Test mode of the room viewer: avatars placed by hand that play procedural animations, to try the room with people in it.
 * They exist only in this browser; live tracked people are untouched and keep their own markers.
 */
export function TestAvatarsPanel({ jobId, sceneVersion, renderer, livePeople }: { jobId: string; sceneVersion: number; renderer: RefObject<RoomRenderer | undefined>; livePeople: number }) {
  const { avatars, defaultAvailable, loaded } = useAvatarChoices();
  const [restored] = useState(() => { let stored: string | null = null; try { stored = sessionStorage.getItem(storageKey(jobId)); } catch { /* unavailable */ } return restoreTestAvatars(stored, sceneVersion, (x, z) => renderer.current?.testSpot(x, z) ?? ""); });
  const [look, setLook] = useState(DEFAULT_AVATAR), [specs, setSpecs] = useState(restored.specs);
  const [selected, setSelected] = useState(() => specs[0]?.id ?? ""), [playing, setPlaying] = useState<Record<string, ClipName>>({});
  const [moving, setMoving] = useState(false), [message, setMessage] = useState(restored.dropped ? `${restored.dropped} saved test avatar${restored.dropped === 1 ? " was" : "s were"} removed: the room setup changed or the spot is no longer open floor.` : "");
  const lookChoice = look === DEFAULT_AVATAR ? defaultAvailable ? DEFAULT_AVATAR : avatars[0]?.id ?? "" : avatars.some(item => item.id === look) ? look : defaultAvailable ? DEFAULT_AVATAR : "";
  const current = specs.find(spec => spec.id === selected);
  const update = (id: string, change: Partial<TestAvatarSpec>) => setSpecs(list => list.map(spec => spec.id === id ? { ...spec, ...change } : spec));
  useEffect(() => {
    const view = renderer.current;
    view?.setTestMode(true);
    return () => view?.setTestMode(false);
  }, [renderer]);
  useEffect(() => {
    renderer.current?.setTestAvatars(specs);
    try { sessionStorage.setItem(storageKey(jobId), JSON.stringify({ version: sceneVersion, specs })); } catch { /* storage full or unavailable: the scene just does not survive a reload */ }
  }, [specs, jobId, sceneVersion, renderer]);
  useEffect(() => {
    if (!moving) return;
    const cancel = (e: KeyboardEvent) => { if (e.key === "Escape") setMoving(false); };
    window.addEventListener("keydown", cancel);
    return () => window.removeEventListener("keydown", cancel);
  }, [moving]);
  useEffect(() => { renderer.current?.setTestSelection(selected); }, [selected, specs, renderer]);
  useEffect(() => {
    const view = renderer.current;
    if (!view) return;
    view.onTestPick = spot => {
      setMessage("");
      if (moving && current) { update(current.id, { x: spot.x, z: spot.z }); setMoving(false); return; }
      // Until the account's avatars are known, a new avatar would silently get the default look.
      if (!loaded) { setMessage("Still loading the avatar list. Click again in a moment."); return; }
      if (specs.length >= TEST_AVATAR_LIMIT) { setMessage(`At most ${TEST_AVATAR_LIMIT} test avatars. Remove one first.`); return; }
      const number = Math.max(0, ...specs.map(spec => Number(spec.name.replace(/\D+/g, "")) || 0)) + 1, id = `test-${Date.now().toString(36)}-${number}`;
      setSpecs(list => [...list, { id, name: `Avatar ${number}`, url: avatarChoiceUrl(lookChoice), x: spot.x, z: spot.z, yaw: spot.yaw, clip: "idle", random: false, min: 2, max: 5 }]);
      setSelected(id);
    };
    view.onTestSelect = id => { setSelected(id); setMoving(false); };
    view.onTestMoved = (id, x, z) => update(id, { x, z });
    view.onTestClip = (id, clip) => setPlaying(state => ({ ...state, [id]: clip }));
    return () => { view.onTestPick = view.onTestSelect = view.onTestMoved = view.onTestClip = undefined; };
  });
  const remove = (id: string) => { setSpecs(list => list.filter(spec => spec.id !== id)); if (id === selected) { setSelected(specs.find(spec => spec.id !== id)?.id ?? ""); setMoving(false); } };
  const seconds = (value: string) => { const number = Number(value); return Number.isFinite(number) && number > 0 ? Math.min(120, number) : undefined; };
  return <aside className="room-test-panel" aria-label="Test avatars">
    <header><strong>Test avatars</strong><span>Only in this browser · not sent to the server or to other people</span></header>
    <p className="room-test-hint">{moving && current ? `Click the floor to move ${current.name} there (Escape cancels).` : specs.length >= TEST_AVATAR_LIMIT ? `${TEST_AVATAR_LIMIT} avatars placed, the most this mode allows.` : "Click the floor to place an avatar facing you. Drag an avatar to move it, click it to select it."}</p>
    <label>New avatars wear <select aria-label="Test avatar look" value={lookChoice} disabled={!loaded} onChange={e => setLook(e.target.value)}>
      {defaultAvailable && <option value={DEFAULT_AVATAR}>Default avatar · 24 photos</option>}
      {avatars.map(item => <option key={item.id} value={item.id}>{avatarLabel(item)}</option>)}
      {!defaultAvailable && !avatars.length && <option value="">{loaded ? "Marker (no avatar available)" : "Loading avatars…"}</option>}
    </select></label>
    {message && <p className="room-test-message" role="status">{message}</p>}
    {!!specs.length && <ul aria-label="Placed test avatars">{specs.map(spec => <li key={spec.id}><button aria-pressed={spec.id === selected} onClick={() => { setSelected(spec.id); setMoving(false); }}><strong>{spec.name}</strong><small>{clipLabel(playing[spec.id] ?? spec.clip)}{spec.random ? " · random loop" : ""}</small></button></li>)}</ul>}
    {current && <fieldset aria-label={`${current.name} settings`}>
      <label>Animation <select aria-label="Animation" value={current.clip} onChange={e => update(current.id, { clip: e.target.value as ClipName })}>{CLIPS.map(clip => <option key={clip.name} value={clip.name}>{clip.label}</option>)}</select></label>
      {current.clip === "sit" && <small className="room-test-note">Sits on the open floor where it stands: chairs and beds are not looked for.</small>}
      <label className="room-test-check"><input type="checkbox" checked={current.random} onChange={e => update(current.id, { random: e.target.checked })} /> Random loop</label>
      <div className="room-test-range"><label>Each clip <input type="number" aria-label="Shortest clip, seconds" min={0.5} max={120} step={0.5} value={current.min} disabled={!current.random} onChange={e => { const value = seconds(e.target.value); if (value !== undefined) update(current.id, { min: value }); }} /></label><label>to <input type="number" aria-label="Longest clip, seconds" min={0.5} max={120} step={0.5} value={current.max} disabled={!current.random} onChange={e => { const value = seconds(e.target.value); if (value !== undefined) update(current.id, { max: value }); }} /> s</label></div>
      <label>Facing <input type="range" aria-label="Facing" min={-180} max={180} step={5} value={Math.round(current.yaw * 180 / Math.PI)} onChange={e => update(current.id, { yaw: Number(e.target.value) * Math.PI / 180 })} /></label>
      <div className="room-test-actions">
        <button onClick={() => { const view = renderer.current; if (view) update(current.id, { yaw: view.facingCamera(current.x, current.z) }); }}>Face me</button>
        <button aria-pressed={moving} onClick={() => setMoving(value => !value)}>{moving ? "Cancel move" : "Move…"}</button>
        <button onClick={() => remove(current.id)}>Remove</button>
      </div>
    </fieldset>}
    <footer><button disabled={!specs.length} onClick={() => { setSpecs([]); setSelected(""); setMoving(false); }}>Remove all</button><span>{livePeople} live {livePeople === 1 ? "person" : "people"} from cameras, unaffected</span></footer>
  </aside>;
}
