import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GalleryAvatar } from "../../gaussian/avatarJobs";
import type { GallerySource } from "./faces";

const avatar = (id: string, version = `2026-11-14T10:00:00+00:00:120:`): GalleryAvatar => ({ id, created_at: "2026-11-14T10:00:00+00:00", kind: "video", photo_count: 0, frames: 120, version });
const storage = () => {
  const values = new Map<string, string>();
  return { get length() { return values.size; }, key: (i: number) => [...values.keys()][i] ?? null, getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value), removeItem: (key: string) => void values.delete(key), values };
};

describe("face gallery source", () => {
  let served: GalleryAvatar[] | number, store: ReturnType<typeof storage>;
  const fetchMock = vi.fn(async (url: string) => typeof served === "number" ? new Response("{}", { status: served }) : new Response(JSON.stringify(served), { status: 200 }));
  const load = async () => {
    const recognition = await import("./recognition"), { FaceIdentifier } = await import("./identity");
    // Enrolment reads photos through the face worker; here every source simply becomes an entry with one descriptor.
    vi.spyOn(recognition.gallery, "enrol").mockImplementation(async (sources: GallerySource[]) => { recognition.gallery.entries = sources.map(source => ({ avatarId: source.id, label: source.label, descriptors: [new Float32Array(128)] })); });
    return { ...recognition, FaceIdentifier };
  };
  beforeEach(() => { vi.resetModules(); store = storage(); vi.stubGlobal("sessionStorage", store); vi.stubGlobal("fetch", fetchMock); fetchMock.mockClear(); });
  afterEach(() => vi.unstubAllGlobals());

  it("maps the server's opted-in avatars to gallery sources keyed by the consent version", async () => {
    const { gallerySources } = await load();
    const [source] = gallerySources([avatar("a", "t:120:2026-12-06T09:00:00+00:00"), { ...avatar("b"), frames: 0 }]);
    expect(source).toMatchObject({ id: "a", version: "t:120:2026-12-06T09:00:00+00:00", photoCount: 120, label: expect.stringContaining("video") });
    expect(source.photoUrl(7)).toBe("/v1/photo-captures/a/photos/7");
  });

  it("reads only the recognition gallery and drops an avatar that opted out on reload", async () => {
    const { loadFaceGallery, gallery, FaceIdentifier } = await load();
    served = [avatar("a"), avatar("b")];
    store.setItem("face-gallery:1:a:2026-11-14T10:00:00+00:00:120:", "[]");
    store.setItem("face-gallery:1:b:old", "[]");
    await loadFaceGallery();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe("/v1/photo-captures/recognition-gallery");
    expect(gallery.entries.map(entry => entry.avatarId)).toEqual(["a", "b"]);
    // Cached descriptors of an earlier consent state are removed.
    expect([...store.values.keys()]).toEqual(["face-gallery:1:a:2026-11-14T10:00:00+00:00:120:"]);
    const faces = new FaceIdentifier();
    faces.observe("1", { avatarId: "b", distance: 0.2, margin: 0.3 }, 0);
    expect(faces.identity("1")).toBe("b");
    // A second call is served from memory; a forced one asks the server again.
    await loadFaceGallery();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    served = [avatar("a")];
    await loadFaceGallery(true);
    expect(gallery.entries.map(entry => entry.avatarId)).toEqual(["a"]);
    expect(store.values.size).toBe(1);
    // The person already recognised as "b" stops wearing it; opting back in restores it.
    expect(faces.identity("1")).toBeUndefined();
    served = [avatar("a"), avatar("b", "t:120:later")];
    await loadFaceGallery(true);
    expect(faces.identity("1")).toBe("b");
  });

  it("recognises nobody when the gallery cannot be read", async () => {
    const { loadFaceGallery, gallery } = await load();
    served = [avatar("a")];
    await loadFaceGallery();
    served = 503;
    await loadFaceGallery(true);
    expect(gallery.entries).toEqual([]);
  });
});
