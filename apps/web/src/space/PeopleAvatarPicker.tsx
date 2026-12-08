import { useEffect, useState, type RefObject } from "react";
import { type Capture, photoApi } from "../gaussian/avatarJobs";
import type { RoomRenderer } from "./renderer";
import { avatarLabel, rigUrl, setRecognitionEnabled, useRecognitionEnabled } from "./tracking/recognition";

const STORAGE_KEY = "room-viewer-people-avatar";
/**
 * The avatar built from the 24-photo capture, served to every account as static files next to the app (not from anyone's
 * library, and not in git: it is a photographic likeness). It is the look of people until a user picks another one.
 */
export const DEFAULT_AVATAR = "default", DEFAULT_AVATAR_URL = "/default-avatar";

type Choices = { avatars: Capture[]; defaultAvailable: boolean };
let shared: { at: number; request: Promise<Choices> } | undefined;
/** One request for every picker opened together (people picker and test-avatar panel); asked again after a few seconds. */
function loadChoices(): Promise<Choices> {
  if (shared && Date.now() - shared.at < 5000) return shared.request;
  // Optional list: a failure (or 401 from the photo service) must not sign the user out.
  const avatars = fetch(photoApi).then(response => response.ok ? response.json() : []).then((items: Capture[]) => items.filter(item => item.job?.state === "done" && item.job.result?.rig)).catch(() => [] as Capture[]);
  // A single-page fallback answers unknown paths with index.html and 200, so the answer must also be JSON.
  const fallback = fetch(`${DEFAULT_AVATAR_URL}/manifest.json`, { method: "HEAD" }).then(response => response.ok && !!response.headers.get("content-type")?.includes("json")).catch(() => false);
  shared = { at: Date.now(), request: Promise.all([avatars, fallback]).then(([avatars, defaultAvailable]) => ({ avatars, defaultAvailable })) };
  return shared.request;
}
/** The looks an avatar in the room can have: the account's finished rigged avatars and, when the server has it, the default one. */
export function useAvatarChoices() {
  const [choices, setChoices] = useState<Choices & { loaded: boolean }>({ avatars: [], defaultAvailable: false, loaded: false });
  useEffect(() => {
    let active = true;
    void loadChoices().then(result => { if (active) setChoices({ ...result, loaded: true }); });
    return () => { active = false; };
  }, []);
  return choices;
}
/** Rig package URL of a choice ("default" or an avatar id), or "" for none. */
export const avatarChoiceUrl = (choice: string) => choice === DEFAULT_AVATAR ? DEFAULT_AVATAR_URL : choice ? rigUrl(choice) : "";

/**
 * How people appear in the room: someone recognised by face wears their own avatar (only avatars that did not opt out of
 * recognition in the library), everyone else the look chosen here
 * (a green marker or one of the account's avatars). The choices are shared by Room viewer and Live cameras.
 */
export function PeopleAvatarPicker({ renderer, ready }: { renderer: RefObject<RoomRenderer | undefined>; ready: boolean }) {
  const [error, setError] = useState("");
  // Nothing stored yet means nobody chose: the default avatar. An explicit "Green markers" is stored as "".
  const [chosen, setChosen] = useState(() => localStorage.getItem(STORAGE_KEY) ?? DEFAULT_AVATAR);
  const { avatars, defaultAvailable } = useAvatarChoices();
  const recognize = useRecognitionEnabled();
  const selected = chosen === DEFAULT_AVATAR ? defaultAvailable ? DEFAULT_AVATAR : "" : avatars.some(item => item.id === chosen) ? chosen : "";
  useEffect(() => {
    if (!ready) return;
    setError("");
    renderer.current?.setPeopleAvatar(selected === DEFAULT_AVATAR ? DEFAULT_AVATAR_URL : selected ? rigUrl(selected) : null)
      .catch(e => setError(e instanceof Error ? e.message : String(e)));
  }, [ready, selected, renderer]);
  useEffect(() => { if (ready) renderer.current?.setPersonalAvatars(recognize ? rigUrl : null); }, [ready, recognize, renderer]);
  return <>
    <label className="room-people-recognition"><input type="checkbox" checked={recognize} onChange={e => setRecognitionEnabled(e.target.checked)} /> Recognize people by face <small title="Avatar library → Recognise me by face in rooms">(only avatars that opted in)</small></label>
    <label className="room-people-avatar">{recognize ? "Unrecognized people as" : "Show people as"} <select aria-label="Show people as" value={selected} onChange={e => { setChosen(e.target.value); localStorage.setItem(STORAGE_KEY, e.target.value); }}>
      <option value="">Green markers</option>
      {defaultAvailable && <option value={DEFAULT_AVATAR}>Default avatar · 24 photos</option>}
      {avatars.map(item => <option key={item.id} value={item.id}>{avatarLabel(item)}</option>)}
    </select>{!avatars.length && !defaultAvailable && <a href="#photos">Build an avatar</a>}</label>
    {error && <p className="room-help" role="status">The avatar could not be shown: {error} Markers are used instead.</p>}
  </>;
}
