import { describe, expect, it } from "vitest";
import { Motion } from "./motion";

describe("Motion", () => {
  it("follows a steady walk without lagging behind it", () => {
    const motion = new Motion(0, 0, 0.15);
    for (let i = 1; i <= 15; i++) { motion.predict(1 / 3); motion.update(i * 0.3, 0, 0.15); }
    expect(motion.x).toBeCloseTo(4.5, 1); expect(motion.vx).toBeCloseTo(0.9, 1);
  });
  it("keeps a still person steadier than the measurements", () => {
    const motion = new Motion(0, 0, 0.2), noise = [0.2, -0.15, 0.1, -0.2, 0.18, -0.1, 0.05, -0.18, 0.2, -0.05, 0.12, -0.2];
    const seen: number[] = [];
    noise.forEach(n => { motion.predict(1 / 3); motion.update(n, 0, 0.2); seen.push(motion.x); });
    // Measurements spread over 0.4 m; the filter follows people closely (tuned on the bench) but still steadies them.
    const tail = seen.slice(4), spread = Math.max(...tail) - Math.min(...tail);
    expect(spread).toBeLessThan(0.7 * 0.4);
  });
  it("keeps moving through a short gap and stops extrapolating after a long one", () => {
    const motion = new Motion(0, 0, 0.1);
    for (let i = 1; i <= 10; i++) { motion.predict(0.25); motion.update(i * 0.25, 0, 0.1); }
    expect(motion.at(0.5).x).toBeCloseTo(motion.x + 0.5, 1);
    expect(motion.at(5).x).toBeCloseTo(motion.at(1).x, 5);
    expect(motion.sigmaAfter(1)).toBeGreaterThan(motion.sigma);
  });
  it("never claims more certainty than the given floor", () => {
    const motion = new Motion(0, 0, 0.5);
    for (let i = 0; i < 20; i++) { motion.predict(0.3); motion.update(0, 0, 0.5); motion.floor(0.35); }
    expect(motion.sigma).toBeGreaterThanOrEqual(0.35 - 1e-9);
  });
});
