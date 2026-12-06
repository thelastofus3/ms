import { describe, expect, it } from "vitest";
import { COAST } from "./motion";
import { MAX_DELAY_MS, PoseInterpolator, RateMeter, SNAP_METERS } from "./interpolation";

const at = (x: number, z = 0) => [{ id: "a", position: { x, z } }];
/** Feeds a walk along x at `speed` m/s, one fix every `step` ms, until `until` ms; returns the time of the last fix. */
const walk = (p: PoseInterpolator, speed: number, step: number, until: number) => { let t = 0; for (; t <= until; t += step) p.push(at(speed * t / 1000), t); return t - step; };

describe("PoseInterpolator", () => {
  it("off shows the latest fix as it is", () => {
    const p = new PoseInterpolator("off"); p.push(at(0), 0); p.push(at(1), 300);
    expect(p.sample("a", 450)).toEqual({ x: 1, z: 0 });
  });
  it("interpolate draws between the last two fixes, one interval in the past", () => {
    const p = new PoseInterpolator("interpolate"); p.push(at(0), 0); p.push(at(1), 100);
    expect(p.delay("a")).toBe(100);
    expect(p.sample("a", 150)!.x).toBeCloseTo(0.5);
    expect(p.sample("a", 250)!.x).toBe(1);
  });
  it("interpolate never waits more than the delay cap", () => {
    const p = new PoseInterpolator("interpolate"); p.push(at(0), 0); p.push(at(4), 400);
    expect(p.delay("a")).toBe(MAX_DELAY_MS);
    expect(p.sample("a", 400 + MAX_DELAY_MS)!.x).toBe(4);
    expect(p.sample("a", 400)!.x).toBeCloseTo(4 * (400 - MAX_DELAY_MS) / 400);
  });
  it("forgets a person who is no longer reported", () => {
    const p = new PoseInterpolator(); p.push(at(0), 0); p.push([], 100);
    expect(p.sample("a", 100)).toBeUndefined();
    expect(p.ids()).toEqual([]);
  });
  it("predict follows a walking person between fixes", () => {
    const p = new PoseInterpolator("predict"), last = walk(p, 1, 300, 3000);
    expect(p.sample("a", last + 200)!.x).toBeCloseTo(last / 1000 + 0.2, 1);
  });
  it("predict never carries a fix further than a frame and a half, nor past the coast limit", () => {
    const p = new PoseInterpolator("predict"), last = walk(p, 1, 300, 3000), far = p.sample("a", last + 10_000)!.x - last / 1000;
    expect(far).toBeLessThanOrEqual(0.45 * 1.1);
    const slow = new PoseInterpolator("predict"), end = walk(slow, 1, 900, 9000);
    expect(slow.sample("a", end + 10_000)!.x - end / 1000).toBeLessThanOrEqual(COAST * 1.1);
  });
  it("predict keeps a standing person in place", () => {
    const p = new PoseInterpolator("predict"); for (let t = 0; t <= 3000; t += 300) p.push(at(2, 1), t);
    const s = p.sample("a", 3200)!; expect(Math.hypot(s.x - 2, s.z - 1)).toBeLessThan(0.01);
  });
  it("predict eases a small correction in without a jump", () => {
    const p = new PoseInterpolator("predict"), last = walk(p, 1, 300, 3000), before = p.sample("a", last + 300)!;
    p.push(at(last / 1000 + 0.2), last + 300);
    const after = p.sample("a", last + 300)!; expect(Math.hypot(after.x - before.x, after.z - before.z)).toBeLessThan(1e-9);
    expect(p.sample("a", last + 300 + 1000)!.x).toBeGreaterThan(last / 1000 + 0.2);
  });
  it("snaps to a fix that disagrees by more than the snap distance", () => {
    const p = new PoseInterpolator("predict"); walk(p, 1, 300, 3000);
    p.push(at(10), 3300);
    expect(p.sample("a", 3300)).toEqual({ x: 10, z: 0 });
    expect(p.sample("a", 3500)!.x).toBeCloseTo(10, 6);
    expect(SNAP_METERS).toBeLessThan(10);
  });
  it("a repeated snapshot without new measurements moves nobody", () => {
    const p = new PoseInterpolator("off"); p.push(at(0), 0); p.push(at(0.3), 250, false);
    expect(p.sample("a", 250)!.x).toBe(0);
  });
});

describe("RateMeter", () => {
  it("counts events per second over its window", () => {
    const meter = new RateMeter(2000); for (let t = 0; t < 5000; t += 100) meter.tick(t);
    expect(meter.hz(5000)).toBeCloseTo(10, 0);
    expect(meter.hz(9000)).toBe(0);
  });
});
