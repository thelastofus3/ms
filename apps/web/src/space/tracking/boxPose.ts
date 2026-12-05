import * as ort from "onnxruntime-web/wasm";
import type { ImageDetection, PoseLandmark } from "./types";

/**
 * Top-down body keypoints for a person box (RTMPose, Halpe-26 with heels and toes). Unlike the whole-frame pose model,
 * which finds people by their face first, it needs only the box: someone turned away or sideways gets a skeleton and feet.
 * The result uses the 33-point landmark layout of the pose model, so positioning treats both alike; points it does not
 * have are left invisible.
 */
const WIDTH = 192, HEIGHT = 256, SPLIT = 2, PADDING = 1.25;
/** RTMPose peaks for clearly seen joints sit lower than MediaPipe visibilities, which the downstream gates are set for. */
const SCALE = 1.3;
const MEAN = [123.675, 116.28, 103.53], STD = [58.395, 57.12, 57.375];
/** Halpe-26 keypoint → 33-point landmark index. */
const LAYOUT: [number, number][] = [[0, 0], [1, 2], [2, 5], [3, 7], [4, 8], [5, 11], [6, 12], [7, 13], [8, 14], [9, 15], [10, 16], [11, 23], [12, 24], [13, 25], [14, 26], [15, 27], [16, 28], [24, 29], [25, 30], [20, 31], [21, 32]];

export class BoxPose {
  private canvas = new OffscreenCanvas(WIDTH, HEIGHT);
  private context = this.canvas.getContext("2d", { alpha: false, willReadFrequently: true })!;
  private input = new Float32Array(3 * WIDTH * HEIGHT);
  private constructor(private session: ort.InferenceSession) {}
  static async create(modelUrl: string): Promise<BoxPose> {
    // No cross-origin isolation here, so one thread. The runtime's wasm binary is emitted by Vite next to the worker.
    ort.env.wasm.numThreads = 1;
    return new BoxPose(await ort.InferenceSession.create(modelUrl, { executionProviders: ["wasm"], graphOptimizationLevel: "all" }));
  }
  /** `box` in normalised image coordinates; landmarks come back normalised to the whole image. */
  async estimate(bitmap: ImageBitmap, box: ImageDetection): Promise<PoseLandmark[]> {
    // The box, padded and widened to the model's 3:4 aspect, mapped onto the input (parts outside the image stay black).
    let w = box.width * bitmap.width * PADDING, h = box.height * bitmap.height * PADDING;
    if (w * HEIGHT > h * WIDTH) h = w * HEIGHT / WIDTH; else w = h * WIDTH / HEIGHT;
    const left = (box.x + box.width / 2) * bitmap.width - w / 2, top = (box.y + box.height / 2) * bitmap.height - h / 2;
    this.context.fillStyle = "#000"; this.context.fillRect(0, 0, WIDTH, HEIGHT);
    this.context.drawImage(bitmap, left, top, w, h, 0, 0, WIDTH, HEIGHT);
    const pixels = this.context.getImageData(0, 0, WIDTH, HEIGHT).data, plane = WIDTH * HEIGHT;
    for (let i = 0; i < plane; i++) for (let c = 0; c < 3; c++) this.input[c * plane + i] = (pixels[i * 4 + c] - MEAN[c]) / STD[c];
    const output = await this.session.run({ input: new ort.Tensor("float32", this.input, [1, 3, HEIGHT, WIDTH]) });
    const sx = output.simcc_x.data as Float32Array, sy = output.simcc_y.data as Float32Array, nx = WIDTH * SPLIT, ny = HEIGHT * SPLIT;
    const landmarks: PoseLandmark[] = Array.from({ length: 33 }, () => ({ x: 0.5, y: 0.5, z: 0, visibility: 0, presence: 0 }));
    for (const [k, index] of LAYOUT) {
      let bx = 0, by = 0;
      for (let i = 1; i < nx; i++) if (sx[k * nx + i] > sx[k * nx + bx]) bx = i;
      for (let i = 1; i < ny; i++) if (sy[k * ny + i] > sy[k * ny + by]) by = i;
      // RTMPose's confidence is the weaker of the two axis peaks; it is not a probability and can exceed 1.
      const score = Math.max(0, Math.min(1, SCALE * Math.min(sx[k * nx + bx], sy[k * ny + by])));
      // No per-point depth: z is unknown (NaN), so positioning cannot tell a turned body's narrow shoulders from a far one.
      landmarks[index] = { x: (left + bx / SPLIT / WIDTH * w) / bitmap.width, y: (top + by / SPLIT / HEIGHT * h) / bitmap.height, z: NaN, visibility: score, presence: score };
    }
    return landmarks;
  }
  close() { void this.session.release(); }
}
