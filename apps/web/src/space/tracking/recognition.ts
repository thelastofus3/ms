import { useEffect, useSyncExternalStore } from "react";
import { type Capture, FACE_GALLERY_CHANGED, type GalleryAvatar, photoApi } from "../../gaussian/avatarJobs";
import { FaceGallery, type GallerySource } from "./faces";
import type { ImageDetection, PoseLandmark } from "./types";

const SETTING = "room-face-recognition", CHANGED = "room-face-recognition-change";
/** Recognition is on unless the user turned it off; the choice is shared by Live cameras and Room viewer. */
export const recognitionEnabled = () => { try { return localStorage.getItem(SETTING) !== "off"; } catch { return true; } };
export const setRecognitionEnabled = (enabled: boolean) => { try { localStorage.setItem(SETTING, enabled ? "on" : "off"); } catch { /* Applies to this page only. */ } dispatchEvent(new Event(CHANGED)); };
export const useRecognitionEnabled = () => useSyncExternalStore(listener => { addEventListener(CHANGED, listener); addEventListener("storage", listener); return () => { removeEventListener(CHANGED, listener); removeEventListener("storage", listener); }; }, recognitionEnabled);

export const avatarLabel = (item: Pick<Capture, "kind" | "photo_count" | "created_at">) => `Avatar · ${item.kind === "video" ? "video" : `${item.photo_count} photos`} · ${new Date(item.created_at).toLocaleDateString("en-US")}`;
export const rigUrl = (avatarId: string) => `${photoApi}/${avatarId}/avatar/rig`;
export type GalleryState = { status: "idle" | "loading" | "ready" | "failed"; done: number; total: number; error?: string; avatars: { id: string; label: string; faces: number }[] };
let state: GalleryState = { status: "idle", done: 0, total: 0, avatars: [] }, requested = false, started = false;
const listeners = new Set<() => void>(), publish = (next: GalleryState) => { state = next; listeners.forEach(listener => listener()); };
/** Faces of the account's avatars whose owner did not opt out, read from the photos they were built from. */
export const gallery = new FaceGallery();
/** Avatars taken out of the gallery during this page: a person already recognised as one stops wearing it (see `FaceIdentifier.identity`). */
export const revokedAvatars = new Set<string>();
/** The server decides which avatars may be recognised (`recognition-gallery`); the client never builds a gallery from the plain list. */
export const gallerySources = (items: GalleryAvatar[]): GallerySource[] => items.filter(item => item.frames > 0)
  .map(item => ({ id: item.id, label: avatarLabel(item), version: item.version, photoCount: item.frames, photoUrl: index => `${photoApi}/${item.id}/photos/${index}` }));
const withdraw = (keep: Set<string>) => {
  for (const entry of gallery.entries) if (!keep.has(entry.avatarId)) revokedAvatars.add(entry.avatarId);
  gallery.entries = gallery.entries.filter(entry => keep.has(entry.avatarId));
};
async function load(signal: AbortSignal) {
  publish({ ...state, status: "loading", error: undefined });
  try {
    const response = await fetch(`${photoApi}/recognition-gallery`, { signal });
    if (!response.ok) throw Error(response.status === 401 ? "Sign in to recognise people by face." : "The face gallery is unavailable.");
    const sources = gallerySources(await response.json()), ids = new Set(sources.map(source => source.id));
    if (signal.aborted) return;
    // An avatar that opted out stops matching at once, before the remaining faces are read.
    withdraw(ids); ids.forEach(id => revokedAvatars.delete(id));
    await gallery.enrol(sources, signal, (done, total) => { if (!signal.aborted) publish({ ...state, status: "loading", done, total }); });
    if (signal.aborted) return;
    // Descriptors of avatars no longer in the gallery (or of an earlier consent state) leave this tab's cache too.
    const keep = sources.map(source => `:${source.id}:${source.version}`);
    try { for (let i = sessionStorage.length; i-- > 0;) { const key = sessionStorage.key(i); if (key?.startsWith("face-gallery:") && !keep.some(end => key.endsWith(end))) sessionStorage.removeItem(key); } } catch { /* Cache is optional. */ }
    publish({ status: "ready", done: sources.length, total: sources.length, avatars: gallery.entries.map(entry => ({ id: entry.avatarId, label: entry.label, faces: entry.descriptors.length })) });
  } catch (reason) {
    if (signal.aborted) return;
    // Unsure which avatars may be recognised: recognise nobody.
    withdraw(new Set()); started = false;
    publish({ ...state, status: "failed", error: reason instanceof Error ? reason.message : "Face recognition is unavailable." });
  }
}
let loading: Promise<void> | undefined, controller: AbortController | undefined;
/** Reads the avatars' faces once per page; a failed attempt may be repeated, `force` reads the gallery again (consent changed). */
export const loadFaceGallery = (force = false) => {
  requested = true;
  if (force || !started) { started = true; controller?.abort(); controller = new AbortController(); loading = load(controller.signal); }
  return loading!;
};
if (typeof window !== "undefined") {
  // An avatar opted in or out in the library (this tab or another one) takes effect without reloading the page.
  addEventListener(FACE_GALLERY_CHANGED, () => { if (requested) void loadFaceGallery(true); });
  addEventListener("storage", event => { if (event.key === FACE_GALLERY_CHANGED && requested) void loadFaceGallery(true); });
}
/** Starts reading the avatars' faces the first time recognition is wanted. */
export function useFaceGallery(wanted: boolean): GalleryState {
  useEffect(() => { if (wanted) void loadFaceGallery(); }, [wanted]);
  return useSyncExternalStore(listener => { listeners.add(listener); return () => { listeners.delete(listener); }; }, () => state);
}

export type Crop = { x: number; y: number; width: number; height: number };
/** Square region of the camera image around a person's head, in pixels; undefined when the head is too small to recognise. */
export function headCrop(pose: PoseLandmark[] | undefined, box: ImageDetection | undefined, imageWidth: number, imageHeight: number, minimumFace: number, scale = 6.5): Crop | undefined {
  let centerX: number, centerY: number, face: number;
  const points = (pose ?? []).slice(0, 11).filter(p => p && Number.isFinite(p.x) && Number.isFinite(p.y) && (p.visibility ?? 0) >= 0.5 && p.x > 0 && p.x < 1 && p.y > 0 && p.y < 1);
  if (points.length >= 3) {
    const xs = points.map(p => p.x * imageWidth), ys = points.map(p => p.y * imageHeight);
    // Nose, eyes, ears and mouth span roughly the width of the face.
    face = Math.max(Math.max(...xs) - Math.min(...xs), (Math.max(...ys) - Math.min(...ys)) * 1.6);
    centerX = (Math.max(...xs) + Math.min(...xs)) / 2; centerY = (Math.max(...ys) + Math.min(...ys)) / 2;
  } else if (box && box.height * imageHeight <= box.width * imageWidth * 1.8) {
    // A head-shaped box from the object detector, for people the pose model missed.
    face = box.width * imageWidth * 0.7; centerX = (box.x + box.width / 2) * imageWidth; centerY = (box.y + box.height * 0.5) * imageHeight;
  } else return;
  if (!(face >= minimumFace)) return;
  // The face detector misses a face that fills its input: on real captures it found none at 3x the face and nearly all at 6.5x.
  // The margin also covers the person moving between the analysed frame and this crop.
  const side = Math.min(imageWidth, imageHeight, face * scale), x = Math.round(Math.min(imageWidth - side, Math.max(0, centerX - side / 2))), y = Math.round(Math.min(imageHeight - side, Math.max(0, centerY - side / 2)));
  return { x, y, width: Math.floor(side), height: Math.floor(side) };
}
