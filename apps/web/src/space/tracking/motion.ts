/**
 * Constant-velocity Kalman filter on the floor plane. Measurement noise is the same in x and z, so both axes share one
 * 2×2 covariance (position, velocity). A walking person is followed without lag, a standing one is held steady, and
 * between detections the position keeps moving the way it was going instead of freezing.
 * The expected acceleration adapts: small while measurements agree with the prediction (steady), large as soon as they
 * keep disagreeing (the person started, stopped or turned), so neither standing nor walking needs a compromise.
 */
export class Motion {
  vx = 0; vz = 0;
  /** Covariance [position², position·velocity, velocity²] per axis. */
  private p: [number, number, number];
  /** Current expected acceleration, m/s². */
  private accel = CALM;
  constructor(public x: number, public z: number, sigma: number) { this.p = [sigma * sigma, 0, INITIAL_SPEED ** 2]; }
  /** Position error, metres (one sigma). */
  get sigma() { return Math.sqrt(this.p[0]); }
  get speed() { return Math.hypot(this.vx, this.vz); }
  /** Where the person is expected after `dt` seconds, without changing the filter; long gaps stop extrapolating. */
  at(dt: number) { const t = Math.min(Math.max(0, dt), COAST); return { x: this.x + this.vx * t, z: this.z + this.vz * t }; }
  /** Position error after `dt` seconds without a measurement. */
  sigmaAfter(dt: number) { const t = Math.max(0, dt), q = this.accel ** 2; return Math.sqrt(this.p[0] + 2 * t * this.p[1] + t * t * this.p[2] + q * t ** 4 / 4); }
  predict(dt: number) {
    const t = Math.max(0, dt), coast = Math.min(t, COAST), q = this.accel ** 2, [pp, pv, vv] = this.p;
    this.x += this.vx * coast; this.z += this.vz * coast;
    this.p = [pp + 2 * t * pv + t * t * vv + q * t ** 4 / 4, pv + t * vv + q * t ** 3 / 2, vv + q * t * t];
    // A long gap means the old velocity says nothing any more.
    if (t > COAST) { this.vx = 0; this.vz = 0; this.p = [this.p[0], 0, INITIAL_SPEED ** 2]; }
  }
  /** Folds in a measured position with error `sigma` (metres). */
  update(x: number, z: number, sigma: number) {
    const [pp, pv, vv] = this.p, s = pp + sigma * sigma, kp = pp / s, kv = pv / s, ex = x - this.x, ez = z - this.z;
    // Normalised innovation: about 1 when the prediction was right within its errors.
    const surprise = (ex * ex + ez * ez) / (2 * s);
    this.accel = surprise > 1.5 ? Math.min(AGILE, this.accel * 2.5) : Math.max(CALM, this.accel * 0.75);
    this.x += kp * ex; this.z += kp * ez; this.vx += kv * ex; this.vz += kv * ez;
    this.p = [(1 - kp) * pp, (1 - kp) * pv, vv - kv * pv];
    const speed = this.speed; if (speed > MAX_SPEED) { this.vx *= MAX_SPEED / speed; this.vz *= MAX_SPEED / speed; }
  }
  /** Starts over at a measured position (the person is clearly somewhere else). */
  reset(x: number, z: number, sigma: number) { this.x = x; this.z = z; this.vx = 0; this.vz = 0; this.accel = CALM; this.p = [sigma * sigma, 0, INITIAL_SPEED ** 2]; }
  /** Never claims to know the position better than `sigma`: estimates share their errors from frame to frame. */
  floor(sigma: number) { if (this.p[0] < sigma * sigma) { const k = Math.sqrt(sigma * sigma / this.p[0]); this.p = [sigma * sigma, this.p[1] * k, this.p[2]]; } }
}
/** Expected acceleration while measurements agree and while they keep disagreeing, m/s². Tuned on the tracking bench:
 * feet measurements are already good to about 10 cm, so heavier smoothing (0.5-2) only added lag and id switches. */
const CALM = 3, AGILE = 6;
/** Speed uncertainty of a new track, m/s. */
const INITIAL_SPEED = 0.8;
const MAX_SPEED = 3;
/** Seconds a lost person is assumed to keep walking. */
export const COAST = 1;
