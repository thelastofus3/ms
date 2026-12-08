import { describe, expect, it } from "vitest";
import { restoreTestAvatars } from "./TestAvatarsPanel";

const spec = (id: string, x: number) => ({ id, name: `Avatar ${id}`, url: "/default-avatar", x, z: 0, yaw: 0, clip: "idle", random: false, min: 2, max: 5 });
const open = (x: number) => x < 3 ? "" : "outside";

describe("restoring saved test avatars", () => {
  it("keeps avatars of the same room version that still stand on open floor, once per id", () => {
    const stored = JSON.stringify({ version: 4, specs: [spec("a", 1), spec("a", 2), spec("b", 5), spec("c", 0)] });
    const result = restoreTestAvatars(stored, 4, open);
    expect(result.specs.map(item => item.id)).toEqual(["a", "c"]);
    expect(result.dropped).toBe(2);
  });
  it("drops everything saved for another room version (rescaled, new floor or walking area) and old formats", () => {
    expect(restoreTestAvatars(JSON.stringify({ version: 3, specs: [spec("a", 1)] }), 4, open)).toEqual({ specs: [], dropped: 1 });
    expect(restoreTestAvatars(JSON.stringify([spec("a", 1)]), 4, open).specs).toEqual([]);
    expect(restoreTestAvatars("{not json", 4, open)).toEqual({ specs: [], dropped: 0 });
    expect(restoreTestAvatars(null, 4, open)).toEqual({ specs: [], dropped: 0 });
  });
});
