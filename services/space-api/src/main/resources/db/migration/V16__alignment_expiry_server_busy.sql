-- An alignment's own expiry: ten minutes after creation as before, extended by the LHC dispatcher when it aligns on the server's
-- processor (the graphics card is busy; up to ~20 min, never past 55 min after creation) and for alignments queued behind that run.
ALTER TABLE room_camera_alignments ADD COLUMN expires_at timestamptz;
UPDATE room_camera_alignments SET expires_at=created_at+interval '10 minutes';
ALTER TABLE room_camera_alignments ALTER COLUMN expires_at SET DEFAULT now()+interval '10 minutes';
ALTER TABLE room_camera_alignments ALTER COLUMN expires_at SET NOT NULL;
-- SERVER_BUSY: neither the graphics card nor enough free memory for the processor fallback.
ALTER TABLE room_camera_alignments DROP CONSTRAINT room_camera_alignments_error_code_check;
ALTER TABLE room_camera_alignments ADD CONSTRAINT room_camera_alignments_error_code_check
    CHECK (error_code IN ('NO_MATCH','INSUFFICIENT_INLIERS','AMBIGUOUS_POSE','INTRINSICS_MISSING','SCENE_MISMATCH','CAMERA_MOVING','FRAME_STALE',
                          'WORKER_TIMEOUT','MAP_UNAVAILABLE','INVALID_FRAME','CALIBRATION_CHANGED','CANCELLED','WORKER_ERROR','GPU_BUSY','SERVER_BUSY'));
