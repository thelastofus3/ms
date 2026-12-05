import { mkdir, cp, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import { fileURLToPath } from "node:url";

const output = fileURLToPath(new URL("../public/tracking/", import.meta.url));
const wasm = fileURLToPath(new URL("../node_modules/@mediapipe/tasks-vision/wasm/", import.meta.url));
const models = [
  {
    // Full (not Lite): markedly steadier heel/toe/ankle landmarks for floor positions.
    name: "Pose Landmarker Full v1", file: "pose_landmarker_full.task",
    url: "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_full/float16/1/pose_landmarker_full.task",
    sha256: "5134a3aad27a58b93da0088d431f366da362b44e3ccfbe3462b3827a839011b1",
  },
  {
    name: "EfficientDet Lite0 int8 v1", file: "efficientdet_lite0.tflite",
    url: "https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite0/int8/1/efficientdet_lite0.tflite",
    sha256: "0720bf247bd76e6594ea28fa9c6f7c5242be774818997dbbeffc4da460c723bb",
  },
];
const digest = data => createHash("sha256").update(data).digest("hex");
// Top-down body keypoints for people the whole-frame model misses (turned away): RTMPose-s, Halpe-26 (heels and toes),
// published by OpenMMLab only inside a zip; the one file used is extracted and pinned.
const archives = [{
  // The small model: as accurate as RTMPose-m on the tracking bench, a third of the time per box and 22 MB, not 56.
  name: "RTMPose-s Halpe-26 256x192", file: "rtmpose-s-halpe26.onnx", entry: "end2end.onnx",
  url: "https://download.openmmlab.com/mmpose/v1/projects/rtmposev1/onnx_sdk/rtmpose-s_simcc-body7_pt-body7-halpe26_700e-256x192-7f134165_20230605.zip",
  sha256: "85c5d669aa0b0c7969799ea9e0620d3b8c1d3c2b6878243e98a1ef8351457986",
}];
/** One file out of a zip (stored or deflated), by its name's ending. */
const unzip = (zip, ending) => {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06])), count = zip.readUInt16LE(end + 10);
  for (let i = 0, at = zip.readUInt32LE(end + 16); i < count; i++) {
    const method = zip.readUInt16LE(at + 10), size = zip.readUInt32LE(at + 20), nameLength = zip.readUInt16LE(at + 28), extra = zip.readUInt16LE(at + 30), comment = zip.readUInt16LE(at + 32), local = zip.readUInt32LE(at + 42);
    const name = zip.toString("utf8", at + 46, at + 46 + nameLength);
    if (name.endsWith(ending)) {
      const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28), data = zip.subarray(start, start + size);
      return method === 0 ? data : inflateRawSync(data);
    }
    at += 46 + nameLength + extra + comment;
  }
  throw new Error(`${ending} is missing from the archive`);
};
await mkdir(output, { recursive: true });
await cp(wasm, `${output}wasm`, { recursive: true });
// Face recognition (dlib ResNet descriptors via face-api) ships in its npm package; only the three models in use are served.
const faceModels = fileURLToPath(new URL("../node_modules/@vladmandic/face-api/model/", import.meta.url));
await mkdir(`${output}face`, { recursive: true });
for (const model of ["ssd_mobilenetv1_model", "face_landmark_68_model", "face_recognition_model"])
  for (const suffix of ["-weights_manifest.json", ".bin"]) await cp(`${faceModels}${model}${suffix}`, `${output}face/${model}${suffix}`);
console.log("Tracking assets ready: face detection, landmark and recognition models");
for (const specification of models) {
  const modelPath = `${output}${specification.file}`;
  let model;
  try { model = await readFile(modelPath); } catch { /* The first build downloads the pinned models. */ }
  if (!model || digest(model) !== specification.sha256) {
    const response = await fetch(specification.url, { signal: AbortSignal.timeout(120000) });
    if (!response.ok) throw new Error(`${specification.name} download failed (${response.status})`);
    model = Buffer.from(await response.arrayBuffer());
    if (digest(model) !== specification.sha256) throw new Error(`${specification.name} checksum does not match the pinned model`);
    await writeFile(modelPath, model);
  }
  console.log(`Tracking assets ready: ${specification.name}, ${model.byteLength} bytes, SHA-256 ${digest(model)}`);
}
// Optional: without it tracking still works (people turned away are found less often), so an offline build only warns.
for (const specification of archives) {
  const modelPath = `${output}${specification.file}`;
  try {
    let model;
    try { model = await readFile(modelPath); } catch { /* Downloaded on the first build. */ }
    if (!model || digest(model) !== specification.sha256) {
      const response = await fetch(specification.url, { signal: AbortSignal.timeout(300000) });
      if (!response.ok) throw new Error(`download failed (${response.status})`);
      model = unzip(Buffer.from(await response.arrayBuffer()), specification.entry);
      if (digest(model) !== specification.sha256) throw new Error("checksum does not match the pinned model");
      await writeFile(modelPath, model);
    }
    console.log(`Tracking assets ready: ${specification.name}, ${model.byteLength} bytes, SHA-256 ${digest(model)}`);
  } catch (error) { console.warn(`Tracking assets: ${specification.name} unavailable (${error.message}); people turned away from a camera will be found less often.`); }
}
