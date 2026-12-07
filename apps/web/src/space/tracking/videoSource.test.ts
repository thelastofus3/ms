import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LEGACY_RATES, lhcError, setRates, type LhcFrame } from "./lhc";
import { LhcSnapshotSource } from "./videoSource";

/** Pace of an older room service (no /lhc/config): one snapshot per 1.25 s. */
const SNAPSHOT_INTERVAL_MS = LEGACY_RATES.snapshotIntervalMs;
const frame = (id: number, geometryRevision = "g1", ageMs: number | null = null): LhcFrame => ({ blob: new Blob(), frameId: `f${id}`, capturedAt: null, timestampSource: "ingest", geometryRevision, ptzStateRevision: null, ageMs });
function harness(fetchFrame: (signal: AbortSignal) => Promise<LhcFrame>, extra: Partial<ConstructorParameters<typeof LhcSnapshotSource>[0]> = {}) {
  const track = { stop: vi.fn(), onended: null as unknown };
  const drawImage = vi.fn(), closed = vi.fn(), surface = { width: 0, height: 0, getContext: () => ({ drawImage }), captureStream: () => ({ getTracks: () => [track] }) as unknown as MediaStream };
  const frames: string[] = [];
  const source = new LhcSnapshotSource({ fetchFrame, decode: async () => ({ width: 640, height: 480, close: closed }), createSurface: () => surface, onFrame: value => frames.push(value.frameId!), ...extra });
  return { source, track, drawImage, surface, frames, closed };
}

describe("LHC snapshot source", () => {
  beforeEach(() => { vi.useFakeTimers(); setRates(null); });
  afterEach(() => { vi.useRealTimers(); setRates(null); });

  it("polls at the advertised tracking rate, spaced from the end of the previous request, one request at a time", async () => {
    setRates({ snapshotIntervalMs: 100, trackingFps: 5 });
    let id = 0, inFlight = 0, most = 0; const started: number[] = [], ended: number[] = [];
    const fetchFrame = vi.fn(async () => {
      started.push(Date.now()); most = Math.max(most, ++inFlight);
      await new Promise(resolve => setTimeout(resolve, id % 3 === 0 ? 450 : 50));
      inFlight--; ended.push(Date.now()); return frame(++id);
    });
    const { source, frames } = harness(fetchFrame);
    const starting = source.start(); await vi.advanceTimersByTimeAsync(450); await starting;
    expect(source.interval).toBe(200);
    await vi.advanceTimersByTimeAsync(5000);
    expect(most).toBe(1);
    for (let i = 1; i < started.length; i++) expect(started[i] - ended[i - 1]).toBeGreaterThanOrEqual(200);
    expect(fetchFrame.mock.calls.length).toBeGreaterThanOrEqual(12);
    expect(frames.length).toBe(fetchFrame.mock.calls.length - (inFlight ? 1 : 0));
    source.stop();
  });

  it("never polls faster than the room service's spacing, and an explicit rate is kept", async () => {
    setRates({ snapshotIntervalMs: 300, trackingFps: 10 });
    expect(harness(async () => frame(1)).source.interval).toBe(300);
    setRates({ snapshotIntervalMs: 100, trackingFps: 10 });
    expect(harness(async () => frame(1), { intervalMs: 500 }).source.interval).toBe(500);
  });

  it("skips repeated frame ids and keeps frame ages for diagnostics", async () => {
    setRates({ snapshotIntervalMs: 100, trackingFps: 5 });
    const ids = [1, 1, 1, 2, 2, 3]; let call = 0;
    const { source, frames, drawImage } = harness(async () => frame(ids[Math.min(call++, ids.length - 1)], "g1", 100 + call * 10));
    await source.start();
    await vi.advanceTimersByTimeAsync(200 * 5 + 10);
    expect(frames).toEqual(["f1", "f2", "f3"]);
    expect(source.stats).toMatchObject({ frames: 3, duplicates: 3, lastAgeMs: 160 });
    expect(source.stats.medianAgeMs).toBe(140);
    expect(drawImage.mock.calls.length).toBeGreaterThanOrEqual(3);
    source.stop();
  });

  it("polls at most once per 1.25 s with an older room service and paints each frame", async () => {
    let id = 0; const requested: number[] = [];
    const fetchFrame = vi.fn(async () => { requested.push(Date.now()); return frame(++id); });
    const { source, surface, frames } = harness(fetchFrame);
    await source.start();
    expect(surface).toMatchObject({ width: 640, height: 480 });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchFrame.mock.calls.length).toBeGreaterThanOrEqual(9);
    expect(fetchFrame.mock.calls.length).toBeLessThanOrEqual(11);
    for (let i = 1; i < requested.length; i++) expect(requested[i] - requested[i - 1]).toBeGreaterThanOrEqual(SNAPSHOT_INTERVAL_MS);
    expect(frames[0]).toBe("f1");
    expect(source.geometryRevision).toBe("g1");
    source.stop();
  });

  it("stop releases timers, the request and the stream", async () => {
    const signals: AbortSignal[] = [];
    const { source, track, closed } = harness(async signal => { signals.push(signal); return frame(signals.length); });
    await source.start();
    await vi.advanceTimersByTimeAsync(3000);
    source.stop();
    expect(track.stop).toHaveBeenCalled();
    expect(signals.at(-1)!.aborted).toBe(true);
    expect(closed).toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    const calls = signals.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(signals.length).toBe(calls);
  });

  it("backs off after 429 and offline answers, and skips while paused", async () => {
    let call = 0, paused = false; const errors: (string | null)[] = []; const requested: number[] = [];
    const fetchFrame = vi.fn(async () => { requested.push(Date.now()); call++; if (call === 2 || call === 3) throw lhcError(429, {}); if (call === 4) throw lhcError(503, { code: "CAMERA_OFFLINE" }); return frame(call); });
    const { source } = harness(fetchFrame, { onError: error => errors.push(error?.kind ?? null), paused: () => paused });
    await source.start();
    await vi.advanceTimersByTimeAsync(SNAPSHOT_INTERVAL_MS); // second request: 429
    expect(errors).toEqual(["rate_limited"]);
    await vi.advanceTimersByTimeAsync(SNAPSHOT_INTERVAL_MS); // third: 429 again → 10 s wait
    expect(requested[2] - requested[1]).toBeGreaterThanOrEqual(1000);
    await vi.advanceTimersByTimeAsync(9000);
    expect(fetchFrame).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchFrame).toHaveBeenCalledTimes(4);
    expect(errors.at(-1)).toBe("unavailable");
    paused = true;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(fetchFrame).toHaveBeenCalledTimes(4);
    paused = false;
    await vi.advanceTimersByTimeAsync(SNAPSHOT_INTERVAL_MS + 10);
    expect(fetchFrame).toHaveBeenCalledTimes(5);
    expect(errors.at(-1)).toBeNull();
    source.stop();
  });

  it("drops frames of another geometry revision than the camera state", async () => {
    let id = 0;
    const { source, frames } = harness(async () => frame(++id, id > 1 ? "g2" : "g1"));
    source.expectedGeometry = "g1";
    await source.start();
    await vi.advanceTimersByTimeAsync(3 * SNAPSHOT_INTERVAL_MS);
    expect(frames).toEqual(["f1"]);
    source.expectedGeometry = "g2";
    await vi.advanceTimersByTimeAsync(SNAPSHOT_INTERVAL_MS);
    expect(frames.at(-1)).toMatch(/^f\d+$/);
    expect(frames.length).toBe(2);
    source.stop();
  });

  it("fails to start when the camera is offline and leaves nothing running", async () => {
    const { source } = harness(async () => { throw lhcError(503, { code: "CAMERA_OFFLINE" }); });
    await expect(source.start()).rejects.toMatchObject({ kind: "unavailable" });
    expect(source.active).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});
