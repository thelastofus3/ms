import { describe, expect, it } from "vitest";
import { drawRoom, type Finished } from "./display";

const base = 1.7e12;
/** One camera sees a person walking along x at 1 m/s; a frame every 0.3 s, analysed in 0.27 s. */
const walk: Finished[] = Array.from({ length: 33 }, (_, i) => {
  const shot = i * 0.3, at = base + Math.round(shot * 1000);
  return { camera: 0, shot, ready: shot + 0.27, observation: { cameraId: "c", name: "c", capturedAt: at, expiresAt: at + 3000,
    people: [{ id: "1", position: { x: shot, y: 0, z: 0 }, confidence: 0.9, positionMethod: "floor" as const, measuredAt: at }] } };
});
const judge = Array.from({ length: 27 }, (_, i) => 1 + i / 3);
const along = (judged: { x: number }[][]) => judged.map((out, i) => out[0].x - judge[i]).reduce((a, b) => a + b, 0) / judged.length;

describe("drawRoom", () => {
  it("measures the camera and fix rates and the capture-to-screen age", () => {
    const { rates } = drawRoom(walk, 1, "chase", 10, base, judge, () => true);
    expect(rates.cameraHz[0]).toBeCloseTo(3.3, 1);
    expect(rates.fixHz).toBeGreaterThan(3); expect(rates.fixHz).toBeLessThan(3.6);
    // Newest frame is 0.27 s old when it arrives and 0.57 s old when the next one replaces it.
    expect(rates.displayLagMs).toBeGreaterThan(380); expect(rates.displayLagMs).toBeLessThan(460);
  });
  it("prediction glides evenly and lags less than chasing each fix", () => {
    const chase = drawRoom(walk, 1, "chase", 10, base, judge, () => true), predict = drawRoom(walk, 1, "predict", 10, base, judge, () => true);
    expect(predict.rates.displayHz).toBeGreaterThan(55);
    expect(predict.rates.stepCv!).toBeLessThan(chase.rates.stepCv!);
    expect(Math.abs(along(predict.judged))).toBeLessThan(Math.abs(along(chase.judged)));
  });
  it("off draws each fix as it is: the marker moves only when a result arrives", () => {
    const { rates } = drawRoom(walk, 1, "off", 10, base, judge);
    expect(rates.displayHz).toBeLessThan(4);
  });
});
