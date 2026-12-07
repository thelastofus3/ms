CREATE TABLE room_lhc_links (
 job_id uuid PRIMARY KEY REFERENCES room_jobs(id) ON DELETE CASCADE,
 lhc_room_id text NOT NULL CHECK (lhc_room_id ~ '^room-[1-9][0-9]{0,8}$'),
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now()
);
-- An LHC camera is identified by (lhc_room_id, lhc_camera_id): relinking a room to another LHC room keeps the old cameras, which then no longer match.
ALTER TABLE room_tracking_cameras ADD COLUMN source text NOT NULL DEFAULT 'browser' CHECK (source IN ('browser','lhc'));
ALTER TABLE room_tracking_cameras ADD COLUMN lhc_room_id text CHECK (lhc_room_id ~ '^room-[1-9][0-9]{0,8}$');
ALTER TABLE room_tracking_cameras ADD COLUMN lhc_camera_id text CHECK (lhc_camera_id ~ '^cam-[1-9][0-9]{0,8}$');
ALTER TABLE room_tracking_cameras ADD COLUMN geometry_revision text CHECK (length(geometry_revision) BETWEEN 1 AND 256);
ALTER TABLE room_tracking_cameras ADD COLUMN ptz_state_revision text CHECK (length(ptz_state_revision) BETWEEN 1 AND 256);
ALTER TABLE room_tracking_cameras ADD CONSTRAINT room_tracking_cameras_lhc_source CHECK (
 (source='lhc' AND lhc_room_id IS NOT NULL AND lhc_camera_id IS NOT NULL) OR (source='browser' AND lhc_room_id IS NULL AND lhc_camera_id IS NULL));
CREATE UNIQUE INDEX room_tracking_cameras_lhc ON room_tracking_cameras(job_id,lhc_room_id,lhc_camera_id) WHERE lhc_camera_id IS NOT NULL;
ALTER TABLE room_camera_alignments ADD COLUMN source text NOT NULL DEFAULT 'browser' CHECK (source IN ('browser','lhc'));
ALTER TABLE room_camera_alignments ADD COLUMN lhc_room_id text CHECK (lhc_room_id ~ '^room-[1-9][0-9]{0,8}$');
ALTER TABLE room_camera_alignments ADD COLUMN lhc_camera_id text CHECK (lhc_camera_id ~ '^cam-[1-9][0-9]{0,8}$');
ALTER TABLE room_camera_alignments ADD COLUMN geometry_revision text CHECK (length(geometry_revision) BETWEEN 1 AND 256);
ALTER TABLE room_camera_alignments ADD COLUMN ptz_state_revision text CHECK (length(ptz_state_revision) BETWEEN 1 AND 256);
ALTER TABLE room_camera_alignments ADD CONSTRAINT room_camera_alignments_lhc_source CHECK (
 (source='lhc' AND lhc_room_id IS NOT NULL AND lhc_camera_id IS NOT NULL) OR (source='browser' AND lhc_room_id IS NULL AND lhc_camera_id IS NULL));
