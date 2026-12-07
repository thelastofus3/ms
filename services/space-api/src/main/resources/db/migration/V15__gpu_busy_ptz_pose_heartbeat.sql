-- GPU_BUSY: the LHC alignment dispatcher found the shared graphics card held by a room or avatar build (or busy past its short wait).
DO $$
DECLARE constraint_name text;
BEGIN
  FOR constraint_name IN SELECT conname FROM pg_constraint
      WHERE conrelid='room_camera_alignments'::regclass AND contype='c' AND pg_get_constraintdef(oid) LIKE '%error_code%' LOOP
    EXECUTE format('ALTER TABLE room_camera_alignments DROP CONSTRAINT %I',constraint_name);
  END LOOP;
END $$;
ALTER TABLE room_camera_alignments ADD CONSTRAINT room_camera_alignments_error_code_check
    CHECK (error_code IN ('NO_MATCH','INSUFFICIENT_INLIERS','AMBIGUOUS_POSE','INTRINSICS_MISSING','SCENE_MISMATCH','CAMERA_MOVING','FRAME_STALE',
                          'WORKER_TIMEOUT','MAP_UNAVAILABLE','INVALID_FRAME','CALIBRATION_CHANGED','CANCELLED','WORKER_ERROR','GPU_BUSY'));
-- Measured PTZ pose an LHC camera was located or calibrated at ({pan, tilt, zoom, source}): LHC's measured state_revision churns
-- (a 1-3 s transient after idle polling), so a pose is compared by revision OR by pan/tilt within a tolerance.
ALTER TABLE room_tracking_cameras ADD COLUMN ptz_pose jsonb CHECK (ptz_pose IS NULL OR jsonb_typeof(ptz_pose)='object');
ALTER TABLE room_camera_alignments ADD COLUMN ptz_pose jsonb CHECK (ptz_pose IS NULL OR jsonb_typeof(ptz_pose)='object');
-- Liveness of background services the API depends on (room_localizer: the LHC alignment dispatcher, every 30 s).
CREATE TABLE room_service_heartbeats (
 name text PRIMARY KEY CHECK (name ~ '^[a-z_]{1,64}$'),
 beat_at timestamptz NOT NULL DEFAULT now()
);
