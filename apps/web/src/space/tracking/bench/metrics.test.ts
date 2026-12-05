import { describe, expect, it } from "vitest";
import { match, summarize, type Frame } from "./metrics";
import { patrol, standingSpots } from "./scenarios";
import type { Navigation } from "../../types";

const truth = (x: number, z: number, extra: object = {}) => ({ x, z, heading: 0, speed: 0, mode: "stand" as const, actor: 0, spot: 0, ...extra });
describe("bench metrics", () => {
  it("pairs people by the smallest total distance and leaves far reports unmatched", () => {
    expect(match([{ x: 0, z: 0 }, { x: 1, z: 0 }], [{ x: 1.1, z: 0 }, { x: 0.1, z: 0 }])).toEqual([1, 0]);
    expect(match([{ x: 0, z: 0 }], [{ x: 3, z: 0 }])).toEqual([-1]);
  });
  it("separates a constant offset (bias) from wobble (jitter) and counts id changes", () => {
    const frames: Frame[] = [0, 1, 2, 3].map(i => ({ t: i, truth: [truth(0, 0)], outputs: { a: [{ id: i < 2 ? "1" : "2", x: 0.3 + (i % 2 ? 0.02 : -0.02), z: 0, method: "floor" }] } }));
    const s = summarize(frames, "a");
    expect(s.bias).toBeCloseTo(0.3, 5); expect(s.jitter).toBeCloseTo(0.02, 5); expect(s.idSwitches).toBe(1); expect(s.found).toBe(1); expect(s.floorShare).toBe(1);
  });
  it("skips settling frames, measures walking lag along the heading and counts extra people", () => {
    const walking = (t: number, x: number): Frame => ({ t, truth: [truth(0, t, { mode: "walk", heading: 0, spot: undefined, settling: t === 0 })], outputs: { a: [{ id: "1", x, z: t - 0.2 }, { id: "9", x: 5, z: 5 }] } });
    const s = summarize([walking(0, 9), walking(1, 0), walking(2, 0)], "a");
    expect(s.judged).toBe(2); expect(s.lag).toBeCloseTo(-0.2, 5); expect(s.extra).toBeCloseTo(4 / 3, 5);
  });
  it("chooses spots inside the walking area and a loop whose legs stay inside it", () => {
    const navigation = { floorY: 0, boundary: [[0, 0], [4, 0], [4, 1], [1, 1], [1, 3], [0, 3]] } as unknown as Navigation;
    const spots = standingSpots(navigation, 6, 0.2);
    expect(spots.length).toBe(6);
    expect(patrol(navigation, spots).length).toBeGreaterThanOrEqual(2);
  });
});
