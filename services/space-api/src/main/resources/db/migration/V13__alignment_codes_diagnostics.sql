ALTER TABLE room_camera_alignments ADD COLUMN error_code text
    CHECK (error_code IN ('NO_MATCH','INSUFFICIENT_INLIERS','AMBIGUOUS_POSE','INTRINSICS_MISSING','SCENE_MISMATCH','CAMERA_MOVING','FRAME_STALE',
                          'WORKER_TIMEOUT','MAP_UNAVAILABLE','INVALID_FRAME','CALIBRATION_CHANGED','CANCELLED','WORKER_ERROR'));
ALTER TABLE room_camera_alignments ADD COLUMN timings jsonb NOT NULL DEFAULT '{}';
ALTER TABLE room_camera_alignments ADD COLUMN diagnostics jsonb;
ALTER TABLE room_camera_alignments ADD COLUMN frame_id text CHECK (length(frame_id) BETWEEN 1 AND 128);
UPDATE room_camera_alignments SET error_code=CASE WHEN stage='expired' OR error LIKE '%expired%' THEN 'WORKER_TIMEOUT' ELSE 'WORKER_ERROR' END WHERE state='FAILED';
