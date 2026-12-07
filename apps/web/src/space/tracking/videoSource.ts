import { LhcError, retryDelay, SNAPSHOT_SPACING_MS, type LhcFrame } from "./lhc";

/** Where a tracking slot's video comes from. The detector, preview and floor-point calibration read `stream` through a video element either way. */
export type VideoSource = { kind: "browser" | "lhc"; stream: MediaStream; geometryRevision: string | null; ptzStateRevision: string | null; stop(): void };

/** Today's local camera path, unchanged: getUserMedia with the caller's constraints. */
export async function openBrowserSource(constraints: MediaStreamConstraints): Promise<VideoSource> {
  const stream = await navigator.mediaDevices.getUserMedia(constraints);
  return { kind: "browser", stream, geometryRevision: null, ptzStateRevision: null, stop: () => stream.getTracks().forEach(track => { track.onended = null; track.stop(); }) };
}

/** LHC allows one snapshot per camera per second; requests start at least this far apart. */
export const SNAPSHOT_INTERVAL_MS = SNAPSHOT_SPACING_MS;
type Drawable = { width: number; height: number; close?: () => void };
type Surface = { width: number; height: number; getContext(type: "2d"): { drawImage(image: never, x: number, y: number): void } | null; captureStream(): MediaStream };
export type SnapshotOptions = {
  fetchFrame: (signal: AbortSignal) => Promise<LhcFrame>;
  decode?: (blob: Blob) => Promise<Drawable>;
  createSurface?: () => Surface;
  intervalMs?: number;
  /** While true (page hidden, server-side localization using the same camera) no snapshot is requested. */
  paused?: () => boolean;
  onFrame?: (frame: Omit<LhcFrame, "blob"> & { width: number; height: number; receivedAt: number }) => void;
  onError?: (error: LhcError | null, retryInMs: number) => void;
};

/** Polls the proxied LHC snapshot (≤1 fps), paints it to a canvas and offers the canvas as a MediaStream. */
export class LhcSnapshotSource implements VideoSource {
  readonly kind = "lhc" as const;
  geometryRevision: string | null = null; ptzStateRevision: string | null = null;
  /** The `/state` geometry revision the frames must carry; frames of another revision are dropped (contract rule). */
  expectedGeometry: string | null = null;
  private surface: Surface; private timer?: ReturnType<typeof setTimeout>; private repaint?: ReturnType<typeof setInterval>; private last?: Drawable; private abort = new AbortController(); private stopped = false; private failures = 0; private streamValue?: MediaStream;
  private readonly interval: number;
  constructor(private readonly options: SnapshotOptions) {
    this.interval = Math.max(SNAPSHOT_INTERVAL_MS, options.intervalMs ?? SNAPSHOT_INTERVAL_MS);
    this.surface = options.createSurface?.() ?? document.createElement("canvas") as unknown as Surface;
  }
  get stream() { return this.streamValue ??= this.surface.captureStream(); }
  get active() { return !this.stopped; }
  /** Resolves after the first frame is painted (so the video has its size); rejects when the first snapshot cannot be had. */
  async start(): Promise<void> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 3 && !this.stopped; attempt++) {
      const startedAt = Date.now();
      try { await this.poll(); this.schedule(startedAt); return; }
      catch (error) {
        lastError = error;
        if (this.stopped || !(error instanceof LhcError) || error.kind !== "rate_limited") break;
        await new Promise<void>(resolve => { this.timer = setTimeout(resolve, retryDelay(error, attempt + 1)); this.abort.signal.addEventListener("abort", () => resolve(), { once: true }); });
      }
    }
    this.stop();
    throw this.stopped && !lastError ? new DOMException("Snapshot source stopped", "AbortError") : lastError;
  }
  stop() {
    if (this.stopped) return;
    this.stopped = true; clearTimeout(this.timer); this.timer = undefined; clearInterval(this.repaint); this.repaint = undefined; this.abort.abort();
    this.last?.close?.(); this.last = undefined;
    this.streamValue?.getTracks().forEach(track => { track.onended = null; track.stop(); });
  }
  private schedule(startedAt: number, delay?: number) {
    if (this.stopped) return;
    this.timer = setTimeout(() => void this.tick(), delay ?? Math.max(0, startedAt + this.interval - Date.now()));
  }
  private async tick() {
    if (this.stopped) return;
    const startedAt = Date.now();
    if (this.options.paused?.()) { this.schedule(startedAt); return; }
    try { await this.poll(); this.failures = 0; this.options.onError?.(null, 0); this.schedule(startedAt); }
    catch (error) {
      if (this.stopped) return;
      const failure = error instanceof LhcError ? error : new LhcError("unavailable", "Snapshot could not be read, retrying.", 0);
      const wait = Math.max(this.interval, retryDelay(failure, ++this.failures));
      this.options.onError?.(failure, wait); this.schedule(startedAt, wait);
    }
  }
  private async poll() {
    const frame = await this.options.fetchFrame(this.abort.signal);
    if (this.stopped) return;
    if (this.expectedGeometry && frame.geometryRevision && frame.geometryRevision !== this.expectedGeometry) return;
    const image = await (this.options.decode ?? (blob => createImageBitmap(blob)))(frame.blob);
    if (this.stopped) { image.close?.(); return; }
    if (this.surface.width !== image.width || this.surface.height !== image.height) { this.surface.width = image.width; this.surface.height = image.height; }
    void this.stream;
    this.last?.close?.(); this.last = image; this.paint();
    // A canvas stream only delivers a frame when the canvas is painted; repainting keeps the video element playing between snapshots.
    this.repaint ??= setInterval(() => this.paint(), 250);
    this.geometryRevision = frame.geometryRevision; this.ptzStateRevision = frame.ptzStateRevision;
    const { blob: _blob, ...meta } = frame;
    this.options.onFrame?.({ ...meta, width: image.width, height: image.height, receivedAt: Date.now() });
  }
  private paint() { if (this.last && !this.stopped) this.surface.getContext("2d")?.drawImage(this.last as never, 0, 0); }
}
/** What a tracking slot captures from: a camera of this browser, or an LHC camera through the room API. */
export type TrackingInput = { kind: "browser" } | { kind: "lhc"; roomId: string; cameraId: string; name: string };
