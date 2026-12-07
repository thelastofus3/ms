import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lhcError, type LhcFrame } from "./lhc";
import { LhcSnapshotSource, SNAPSHOT_INTERVAL_MS } from "./videoSource";

const frame = (id: number, geometryRevision = "g1"): LhcFrame => ({ blob: new Blob(), frameId: `f${id}`, capturedAt: null, timestampSource: "ingest", geometryRevision, ptzStateRevision: null });
function harness(fetchFrame: (signal: AbortSignal) => Promise<LhcFrame>, extra: Partial<ConstructorParameters<typeof LhcSnapshotSource>[0]> = {}) {
  const track = { stop: vi.fn(), onended: null as unknown };
  const drawImage = vi.fn(), closed = vi.fn(), surface = { width: 0, height: 0, getContext: () => ({ drawImage }), captureStream: () => ({ getTracks: () => [track] }) as unknown as MediaStream };
  const frames: string[] = [];
  const source = new LhcSnapshotSource({ fetchFrame, decode: async () => ({ width: 640, height: 480, close: closed }), createSurface: () => surface, onFrame: value => frames.push(value.frameId!), ...extra });
  return { source, track, drawImage, surface, frames, closed };
}

describe("LHC snapshot source", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("polls at most once per second and paints each frame", async () => {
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
