import type { Navigation } from "../types";
import { insideBoundary } from "./geometry";
import { crownSlope, feetToHips, locateBox, locatePerson, measureEyeHeight, withinBoundary, type PositionDetection } from "./positioning";
import type { CameraCalibration, ImageDetection, PoseLandmark, TrackedPerson, WorldFloorPoint } from "./types";
import { Motion } from "./motion";

type Detection = PositionDetection & { poseIndex?: number; box?: ImageDetection;
  /** Moved from the feet to the hips (seated): eye height cannot be measured from this point. */
  hips?: boolean };
type Track = Detection & { id: string; seen: number; hits: number; motion: Motion;
  /** Last frame whose measurement was taken into the position (stray frames only advance `seen`). */
  measured: number;
  /** Other tracks measured in the same frame as this one, and how often: two people, not one followed twice. */
  together?: Map<string, number>;
  /** Other tracks measured in turn with this one (one of the two in a frame), and how often: one person followed twice. */
  apart?: Map<string, number>;
  /** Where the feet last put this person: the position counts as measured on the floor while it stays near there. */
  floorAt?: WorldFloorPoint;
  /** Started from a weak box only: followed, but not shown until it has been seen three times. */
  tentative?: boolean;
  /** How well the position is known, metres: about 0.1 right after feet were seen on the floor, the estimate's own error otherwise. */
  sigma: number; lastFloor?: number; strays?: number;
  /** How much farther than a body-size estimate this person really is, learned when their feet were last seen. */
  depthRatio?: number; crownHeight?: number; crownSlope?: number;
  /** Learned while the feet were visible; makes later head-only positions of this person far more precise. */
  eyeHeight?: number };
const dist = (a: WorldFloorPoint, b: WorldFloorPoint) => Math.hypot(a.x - b.x, a.z - b.z);
/**
 * A confirmed person stays visible at the last position through short detection gaps (turning, brief occlusion).
 * A loaded machine analyses two frames a second, not eight: at 1.2 s one missed frame ended the track, and the live room
 * showed people blinking with a new id every few seconds (ids 1 to 39 within half a minute, 2026-11-15).
 */
export const HOLD_MS = 2500;
export class PersonTracker {
  diagnostics: string[] = [];
  private tracks: Track[] = [];
  private context = "";
  private lastTimestamp = -Infinity;
  private nextId = 0;
  reset(): void { this.tracks = []; this.context = ""; this.lastTimestamp = -Infinity; this.nextId = 0; this.diagnostics = []; }
  /** `boxes` are the object detector's person boxes; one without a usable pose is located from its head. */
  /** `world`: the pose model's metric 3D bodies, by pose (empty for poses read from a box). */
  update(landmarks: PoseLandmark[][], camera: CameraCalibration, navigation: Navigation, timestamp: number, boxes: ImageDetection[] = [], world: PoseLandmark[][] = []): TrackedPerson[] {
    this.diagnostics = [];
    if (!Number.isFinite(timestamp) || !Number.isFinite(navigation.floorY)) return [];
    const context = `${camera.id}:${camera.revision}:${camera.sceneVersion}:${navigation.floorY}`;
    if (context !== this.context) { this.reset(); this.context = context; }
    if (timestamp <= this.lastTimestamp) return [];
    this.lastTimestamp = timestamp;
    this.tracks = this.tracks.filter(track => timestamp - track.seen <= HOLD_MS).slice(-10);
    const detections: Detection[] = [];
    // One camera cannot tell two people apart by distance alone: a body-size estimate in the same direction as someone
    // already placed is that person again with another guess at their distance. Alone in the room, a person got a second
    // avatar on the line between them and the camera in one frame out of eight (2026-11-15).
    const eye = camera.geometry?.center;
    const inLine = (a: WorldFloorPoint, b: WorldFloorPoint) => {
      if (!eye) return false;
      const ax = a.x - eye.x, az = a.z - eye.z, bx = b.x - eye.x, bz = b.z - eye.z, la = Math.hypot(ax, az), lb = Math.hypot(bx, bz);
      return la > 0.05 && lb > 0.05 && ax * bx + az * bz > 0 && Math.abs(ax * bz - az * bx) / (la * lb) < 0.1 && la / lb > 0.25 && la / lb < 4;
    };
    const guess = (detection: Detection) => detection.positionMethod === "estimated";
    for (const [poseIndex, pose] of landmarks.slice(0, 5).entries()) {
      const result = locatePerson(pose, camera, navigation);
      let found: Detection | undefined = result.detection && { ...result.detection, poseIndex };
      // Feet on the floor, but the person is placed by the hips (where the avatar is drawn): seated, they differ by half a metre.
      const hips = found?.positionMethod === "floor" ? feetToHips(world[poseIndex], camera) : undefined;
      if (found && hips && Math.hypot(hips.x, hips.z) > 0.2 && Math.hypot(hips.x, hips.z) < 0.8) {
        const moved = withinBoundary({ x: found.x + hips.x, z: found.z + hips.z }, navigation.boundary, 0.25);
        if (moved) found = { ...found, ...moved, hips: true };
      }
      if (!found) { if (result.reason) this.diagnostics.push(result.reason); continue; }
      const same = detections.findIndex(other => dist(other, found) < 0.18 || (guess(other) || guess(found)) && inLine(other, found));
      if (same < 0) detections.push(found);
      else {
        // Feet on the floor beat a guess; between two guesses the surer one stays.
        if (guess(detections[same]) && (!guess(found) || (found.uncertaintyMeters ?? 1) < (detections[same].uncertaintyMeters ?? 1))) detections[same] = found;
        this.diagnostics.push("Overlapping person positions were merged to avoid duplicate markers.");
      }
    }
    // The pose model needs a visible torso. A head above furniture is still boxed by the object detector.
    const located = new Set(detections.map(detection => detection.poseIndex));
    const centres = landmarks.slice(0, 5).flatMap((pose, index) => {
      const seen = pose.filter(p => Number.isFinite(p.x) && Number.isFinite(p.y) && (p.visibility ?? 0) >= 0.5);
      return located.has(index) && seen.length ? [{ x: seen.reduce((sum, p) => sum + p.x, 0) / seen.length, y: seen.reduce((sum, p) => sum + p.y, 0) / seen.length }] : [];
    });
    for (const box of boxes.filter(box => box.source === "object" && box.confidence >= 0.4).slice(0, 5)) {
      const padX = box.width * 0.1, padY = box.height * 0.1;
      if (centres.some(p => p.x >= box.x - padX && p.x <= box.x + box.width + padX && p.y >= box.y - padY && p.y <= box.y + box.height + padY)) continue;
      const result = locateBox(box, camera, navigation);
      if (!result.detection) { if (result.reason) this.diagnostics.push(result.reason); continue; }
      const found: Detection = { ...result.detection, box };
      // A box estimate is coarse: anything it could be confused with is the better-measured person.
      if (!detections.some(other => dist(other, found) < Math.max(0.5, found.uncertaintyMeters ?? 0) || inLine(other, found))) detections.push(found);
    }
    const predictions = this.tracks.map(track => {
      return track.motion.at((timestamp - track.seen) / 1000);
    });
    const gates = this.tracks.map(track => Math.min(1.5, Math.max(0.45, (timestamp - track.seen) / 1000 * 3 + 0.15)));
    // A guess in line with a track is matched by how far it passes from that track, not by where along the line it fell.
    const aside = (detection: WorldFloorPoint, track: WorldFloorPoint) => {
      const dx = detection.x - eye!.x, dz = detection.z - eye!.z;
      return Math.abs((track.x - eye!.x) * dz - (track.z - eye!.z) * dx) / Math.hypot(dx, dz);
    };
    // The same holds the other way round: feet seen in line with a track that has only ever been a guess are that person,
    // found properly at last. A seated person first appeared a metre short as a guess, then again at the desk by their feet.
    // From the prediction or from the last measured spot, whichever is nearer: a person who turned a corner between two
    // frames is far from where they were heading but still within a walk of where they were.
    const distances = detections.map(detection => predictions.map((prediction, j) => (guess(detection) || this.tracks[j].lastFloor === undefined) && inLine(detection, prediction) ? aside(detection, prediction) : Math.min(dist(detection, prediction), dist(detection, this.tracks[j]))));
    // A body-size estimate is uncertain by half a metre or more, mostly along the camera ray, and two estimates of one person
    // differ by that much; with the 0.45 m gate alone they started a new track each time.
    // Nobody walks faster than 2 m/s; add what the measurement and the track may each be off by. A narrower gate split one
    // walker into a new track whenever a body-size estimate had pulled the old one aside, and left the old one as a ghost.
    const reach = (i: number, j: number) => Math.max(gates[j], Math.min(2.5, 0.3 + 2 * (timestamp - this.tracks[j].seen) / 1000 + (detections[i].uncertaintyMeters ?? 0.15) + (this.tracks[j].uncertaintyMeters ?? 0.1)));
    let bestCost = Infinity, best: number[] = [];
    const assign = (index: number, used: Set<number>, assignment: number[], cost: number) => {
      if (cost >= bestCost) return;
      if (index === detections.length) { bestCost = cost; best = [...assignment]; return; }
      for (let j = 0; j < this.tracks.length; j++) if (!used.has(j) && distances[index][j] <= reach(index, j)) {
        used.add(j); assignment.push(j); assign(index + 1, used, assignment, cost + distances[index][j] / reach(index, j)); assignment.pop(); used.delete(j);
      }
      assignment.push(-1); assign(index + 1, used, assignment, cost + 1.1); assignment.pop();
    };
    assign(0, new Set(), [], 0);
    const visible: TrackedPerson[] = [];
    detections.forEach((measured, i) => {
      let detection = measured;
      const chosen = best[i] ?? -1, pose = detection.poseIndex !== undefined ? landmarks[detection.poseIndex] : undefined;
      if (chosen >= 0) {
        const closestAlternatives = distances[i].filter((_, j) => j !== chosen && distances[i][j] <= reach(i, j));
        const alternativeDetections = distances.map((row, j) => ({ value: row[chosen], j })).filter(({ value, j }) => j !== i && value <= reach(j, chosen)).map(({ value }) => value);
        const chosenDistance = distances[i][chosen];
        // Suppress ambiguous crossings rather than attaching a confident wrong ID.
        if (closestAlternatives.some(value => Math.abs(value - chosenDistance) < 0.12) || alternativeDetections.some(value => Math.abs(value - chosenDistance) < 0.12)) {
          this.diagnostics.push("People overlap or cross in the camera view. Waiting for an unambiguous track."); return;
        }
        const track = this.tracks[chosen], dt = Math.max(0.01, (timestamp - track.seen) / 1000);
        if (detection.positionMethod === "floor" && pose && !detection.hips) {
          const eyeHeight = measureEyeHeight(pose, camera, detection, navigation.floorY);
          if (eyeHeight) track.eyeHeight = track.eyeHeight === undefined ? eyeHeight : track.eyeHeight + 0.2 * (eyeHeight - track.eyeHeight);
        } else if (track.eyeHeight !== undefined && !detection.hips) {
          // Feet are hidden now, but this person's height is known: measure again with it instead of the adult average.
          const profile = { eyeHeight: track.eyeHeight }, refined = (pose ? locatePerson(pose, camera, navigation, profile) : detection.box ? locateBox(detection.box, camera, navigation, profile) : undefined)?.detection;
          if (refined?.positionMethod === "estimated" && dist(refined, predictions[chosen]) <= Math.max(gates[chosen], 1)) detection = { ...detection, ...refined };
        }
        // Each measurement moves the track in proportion to how much better it is than what is already known. Feet on the
        // floor are good to a decimetre, a body-size estimate to half a metre. The estimate used to replace the position
        // outright and restart the smoothing, so a seated person jumped and turned amber whenever a foot went out of sight.
        // Feet the pose model is unsure of are not an anchor: someone lying on a bed, only their head in view, got "feet" at
        // 0.36 confidence for one frame, jumped 0.9 m and was then held there by the distance learned from that frame.
        const feet = detection.positionMethod === "floor", floor = feet && detection.confidence >= 0.5, centre = camera.geometry?.center;
        // Heel and toe points wander by a few pixels, and a few pixels are 20 cm on the floor three metres from the camera.
        const footing = 0.08 + 0.04 * (centre ? Math.hypot(detection.x - centre.x, detection.z - centre.z) : 1);
        if (floor) track.depthRatio = undefined;
        else if (centre) {
          // An estimate gives the direction to the person well and the distance badly: it assumes a standing adult, and
          // someone seated at a desk was drawn a metre nearer the camera as soon as their feet went under it (2026-11-15).
          // While the feet were visible the true distance was known; keep the factor between the two for this person.
          const ex = detection.x - centre.x, ez = detection.z - centre.z, range = Math.hypot(ex, ez), tx = track.x - centre.x, tz = track.z - centre.z;
          if (range > 0.05) {
            const along = (tx * ex + tz * ez) / range, aside = Math.abs(tx * ez - tz * ex) / range, ratio = along / range;
            if (track.depthRatio === undefined && track.lastFloor !== undefined && timestamp - track.lastFloor <= 4000 && aside <= 0.4 && ratio >= 0.4 && ratio <= 3.5) track.depthRatio = ratio;
            if (track.depthRatio !== undefined) detection = { ...detection, x: centre.x + ex * track.depthRatio, z: centre.z + ez * track.depthRatio };
          }
        }
        const measured = floor ? footing : feet ? Math.max(0.5, footing) : Math.max(0.25, detection.uncertaintyMeters ?? 0.5);
        const motion = track.motion; motion.predict(dt);
        const known = Math.min(1.5, motion.sigma);
        // Far outside what both errors allow, three frames running: the person really is somewhere else.
        track.strays = dist(detection, motion) > 2.5 * Math.hypot(known, measured) ? (track.strays ?? 0) + 1 : 0;
        // Feet seen on the floor are worth more than a track that has been running on estimates: they win at once.
        const moved = track.strays >= 3 || track.strays > 0 && floor && (track.lastFloor === undefined || timestamp - track.lastFloor > 1000);
        if (moved) { track.strays = 0; track.measured = timestamp; motion.reset(detection.x, detection.z, measured); }
        else if (!track.strays) {
          track.measured = timestamp;
          motion.update(detection.x, detection.z, measured);
          // Estimates share their errors from frame to frame, so repeating them never makes the position better than one of them.
          if (!floor) motion.floor(Math.min(known, 0.7 * measured));
        }
        track.sigma = motion.sigma;
        if (floor) { track.lastFloor = timestamp; track.floorAt = { x: motion.x, z: motion.z }; }
        // A step between valid positions can cross the cutout of a concave room.
        if (!insideBoundary(motion, navigation.boundary)) motion.reset(detection.x, detection.z, measured);
        const nextX = motion.x, nextZ = motion.z;
        track.x = nextX; track.z = nextZ; track.seen = timestamp; track.confidence = detection.confidence; track.hits++;
        // Green means the position still rests on feet seen a moment ago, not that this very frame showed them.
        const anchored = track.lastFloor !== undefined && timestamp - track.lastFloor <= 4000 && !!track.floorAt && dist(track.floorAt, motion) <= 0.4;
        track.positionMethod = anchored ? "floor" : "estimated"; track.uncertaintyMeters = anchored ? undefined : Math.max(0.25, track.sigma);
        if (track.tentative && track.hits < 3 && detection.positionMethod === "floor" && !(detection.box && detection.box.confidence < 0.55)) track.tentative = false;
        if (track.tentative && track.hits >= 3) track.tentative = false;
        // Farther away than a standing person would be on that line of sight means lower down: seated, or lying.
        const top = camera.geometry ? camera.geometry.center.y - navigation.floorY : undefined;
        track.crownSlope = detection.box ? crownSlope(detection.box, camera) : undefined;
        track.crownHeight = track.crownSlope !== undefined && track.depthRatio !== undefined && top !== undefined && centre ? top - Math.hypot(track.x - centre.x, track.z - centre.z) * track.crownSlope : undefined;
        if (!track.tentative) visible.push({ id: track.id, position: { x: track.x, y: navigation.floorY, z: track.z }, confidence: track.confidence, positionMethod: track.positionMethod, uncertaintyMeters: track.uncertaintyMeters, poseIndex: detection.poseIndex, imageBox: detection.box, crownHeight: track.crownHeight, crownSlope: track.crownSlope, measuredAt: track.measured });
      } else {
        // Unmatched observations near an existing track may be a split/occlusion.
        if (predictions.some(prediction => dist(prediction, detection) < 0.3 || guess(detection) && inLine(detection, prediction))) { this.diagnostics.push("A nearby observation may be the same person. Waiting for a distinct track."); return; }
        // One weak box must not invent a person, but someone seated or showing only a head is never more than a weak box:
        // follow it unseen and show it once it has come back twice.
        // Nor must one stray skeleton without feet next to someone already followed: a second, false pose 1.4 m off for one
        // frame started a second track that then took turns with the real one at every measurement (bench, 2026-11-20).
        // Shown once seen three times; far from everyone it is simply a new person.
        const tentative = !!detection.box && detection.box.confidence < 0.55 || detection.positionMethod === "estimated" && this.tracks.some(other => dist(other, detection) < 1.5);
        const sigma = detection.positionMethod === "floor" && detection.confidence >= 0.5 ? 0.12 : Math.max(0.25, detection.uncertaintyMeters ?? 0.5);
        const track: Track = { ...detection, id: String(++this.nextId), seen: timestamp, measured: timestamp, hits: 1, motion: new Motion(detection.x, detection.z, sigma), tentative,
          sigma, lastFloor: detection.positionMethod === "floor" && detection.confidence >= 0.5 ? timestamp : undefined, floorAt: detection.positionMethod === "floor" ? { x: detection.x, z: detection.z } : undefined };
        this.tracks.push(track);
        if (!tentative) visible.push({ id: track.id, position: { x: track.x, y: navigation.floorY, z: track.z }, confidence: track.confidence, positionMethod: track.positionMethod, uncertaintyMeters: track.uncertaintyMeters, poseIndex: detection.poseIndex, imageBox: detection.box, measuredAt: timestamp });
      }
    });
    // One person followed twice (a stray skeleton, a split after an occlusion): the tracks take turns at the measurements
    // and both live on. Merge them: the older id stays, with the freshest position. Tracks measured in the same frame more
    // than once are two people, however close (merging a person hidden for a frame by someone walking past lost them at
    // every crossing); without turns taken there is no sign of one person either, unless one track is a single sighting.
    const fresh = (t: Track) => t.seen === timestamp && t.measured === timestamp, alive = new Set(this.tracks.map(t => t.id));
    const count = (map: Map<string, number> | undefined, id: string) => map?.get(id) ?? 0;
    const bump = (t: Track, key: "together" | "apart", id: string) => (t[key] ??= new Map()).set(id, count(t[key], id) + 1);
    for (const a of this.tracks) {
      for (const map of [a.together, a.apart]) if (map) for (const id of [...map.keys()]) if (!alive.has(id)) map.delete(id);
      for (const b of this.tracks) if (a !== b) { if (fresh(a) && fresh(b)) bump(a, "together", b.id); else if (fresh(a) !== fresh(b)) bump(a, "apart", b.id); }
    }
    const renamed = new Map<string, Track>();
    for (let i = 0; i < this.tracks.length; i++) for (let j = this.tracks.length - 1; j > i; j--) {
      const a = this.tracks[i], b = this.tracks[j], close = dist(a, b), both = fresh(a) && fresh(b);
      if (count(a.together, b.id) > 1 || count(a.apart, b.id) < 2 && Math.min(a.hits, b.hits) > 1 || close > (both ? 0.5 : 0.8)) continue;
      const [keep, drop] = a.hits >= b.hits ? [a, b] : [b, a];
      if (fresh(drop) && !fresh(keep)) Object.assign(keep, { x: drop.x, z: drop.z, motion: drop.motion, seen: drop.seen, measured: drop.measured, sigma: drop.sigma, positionMethod: drop.positionMethod, uncertaintyMeters: drop.uncertaintyMeters, confidence: drop.confidence });
      keep.hits += drop.hits; keep.tentative = keep.tentative && drop.tentative;
      if (drop.lastFloor !== undefined && drop.lastFloor > (keep.lastFloor ?? 0)) { keep.lastFloor = drop.lastFloor; keep.floorAt = drop.floorAt; }
      // The merged track keeps both histories, and everyone else's history with the dropped id now belongs to it.
      for (const key of ["together", "apart"] as const) {
        for (const [id, n] of drop[key] ?? []) if (id !== keep.id) (keep[key] ??= new Map()).set(id, count(keep[key], id) + n);
        for (const other of this.tracks) {
          const map = other[key]; if (!map?.has(drop.id)) continue;
          if (other !== keep) map.set(keep.id, count(map, keep.id) + count(map, drop.id));
          map.delete(drop.id);
        }
      }
      for (const [id, target] of renamed) if (target === drop) renamed.set(id, keep);
      renamed.set(drop.id, keep); this.tracks.splice(this.tracks.indexOf(drop), 1);
      if (drop === a) { i--; break; }
    }
    for (let k = visible.length - 1; k >= 0; k--) {
      const keep = renamed.get(visible[k].id);
      if (!keep) continue;
      const own = visible.findIndex(person => person.id === keep.id), position = { x: keep.x, y: navigation.floorY, z: keep.z };
      // The kept track's entry (if any) takes the merged, freshest position; the dropped entry goes.
      if (own >= 0) { visible[own] = { ...visible[own], position }; visible.splice(k, 1); }
      else visible[k] = { ...visible[k], id: keep.id, position };
    }
    // A track missed in this frame (turning, brief occlusion, out of the picture) keeps going the way it went for a moment,
    // with reduced confidence; it used to stand still for the whole hold while the person walked on, 1-3 m away.
    for (const track of this.tracks) if (track.seen < timestamp && track.hits >= 2 && !track.tentative && !visible.some(person => person.id === track.id)) {
      const age = (timestamp - track.seen) / 1000, ahead = track.motion.at(age), at = insideBoundary(ahead, navigation.boundary) ? ahead : track, sigma = Math.min(1.5, track.motion.sigmaAfter(age));
      visible.push({ id: track.id, position: { x: at.x, y: navigation.floorY, z: at.z }, confidence: track.confidence * 0.6, positionMethod: track.positionMethod, uncertaintyMeters: track.positionMethod === "estimated" ? Math.max(track.uncertaintyMeters ?? 0.25, sigma) : track.uncertaintyMeters, crownHeight: track.crownHeight, crownSlope: track.crownSlope, measuredAt: track.measured });
    }
    return visible;
  }
}
