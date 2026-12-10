package room;

import com.fasterxml.jackson.databind.*;
import jakarta.servlet.http.HttpServletRequest;
import org.slf4j.LoggerFactory;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import javax.imageio.ImageIO;
import javax.imageio.stream.MemoryCacheImageInputStream;
import java.io.ByteArrayInputStream;
import java.sql.Timestamp;
import java.util.*;

@RestController
@RequestMapping("/v1/rooms/jobs/{job}/tracking/alignments")
public class AlignmentController {
    private static final int MAX_JPEG_BYTES=2*1024*1024, MAX_SNAPSHOT_SIDE=1280;
    private final JdbcTemplate db;
    private final ObjectStorage storage;
    private final ObjectMapper json;
    private final TrackingController tracking;
    private final RoomQuotaService quota;
    private final TransactionTemplate tx;
    @org.springframework.beans.factory.annotation.Value("${room.localizer.enabled:true}") boolean localizerEnabled=true;
    @org.springframework.beans.factory.annotation.Value("${room.localizer.heartbeat:none}") String localizerHeartbeat="none";
    public record Request(String name,UUID cameraId,Integer sceneVersion,Integer imageWidth,Integer imageHeight,String imageDataUrl,String frameId) {}
    private static final java.util.regex.Pattern FRAME_ID=java.util.regex.Pattern.compile("[A-Za-z0-9:._-]{1,128}");
    private static final Map<String,String> STAGES=Map.of("load_room_map","loading_map","extract_features","extracting","match_room","matching",
            "estimate_pose","estimating_pose","validate_pose","validating");
    /** The worker publishes its warm/cold processing budget in progress.deadlineAt (epoch ms); the alignment's expiry stays the upper bound. */
    static java.time.Instant deadlineAt(java.time.Instant created,JsonNode progress) { return deadlineAt(created,created.plusSeconds(600),progress); }
    static java.time.Instant deadlineAt(java.time.Instant created,java.time.Instant expiry,JsonNode progress) {
        var budget=progress==null ? null:progress.path("deadlineAt");
        if(budget==null || !budget.isIntegralNumber() || budget.asLong()<=created.toEpochMilli() || budget.asLong()>=expiry.toEpochMilli())return expiry;
        return java.time.Instant.ofEpochMilli(budget.asLong());
    }
    /** Public contract status, derived from the stored state, worker stage and failure code (never stored). */
    static String publicStatus(String state,String stage,String errorCode) {
        return switch(state==null ? "":state) {
            case "QUEUED" -> "queued";
            case "RUNNING" -> stage==null ? "loading_map":STAGES.getOrDefault(stage,"loading_map");
            case "READY" -> "localized";
            case "APPLIED" -> "applied";
            case "CANCELLED" -> "cancelled";
            default -> "WORKER_TIMEOUT".equals(errorCode) ? "timeout":"failed";
        };
    }

    public AlignmentController(JdbcTemplate db,ObjectStorage storage,ObjectMapper json,TrackingController tracking,PlatformTransactionManager manager,RoomQuotaService quota) {
        this.db=db;this.storage=storage;this.json=json;this.tracking=tracking;this.tx=new TransactionTemplate(manager);this.quota=quota;
    }
    private String owner(HttpServletRequest request) { return (String)request.getAttribute("roomOwner"); }
    private String encode(Object value) { try { return json.writeValueAsString(value); } catch(Exception e) { throw new IllegalStateException(e); } }
    private ResponseStatusException conflict(String message) { return new ResponseStatusException(HttpStatus.CONFLICT,message); }
    private void ownedJob(UUID job,String owner,boolean lock) {
        if(db.queryForList("SELECT id FROM room_jobs WHERE id=? AND owner=?"+(lock ? " FOR UPDATE":""),job,owner).isEmpty())
            throw new ResponseStatusException(HttpStatus.NOT_FOUND,"Room resource not found");
    }
    private Map<String,Object> alignment(UUID job,UUID id,boolean lock) {
        var rows=db.queryForList("SELECT * FROM room_camera_alignments WHERE id=? AND job_id=?"+(lock ? " FOR UPDATE":""),id,job);
        if(rows.isEmpty())throw new ResponseStatusException(HttpStatus.NOT_FOUND,"Camera alignment not found");
        return rows.getFirst();
    }
    private Map<String,Object> view(Map<String,Object> row) {
        var result=new LinkedHashMap<String,Object>();result.put("id",row.get("id"));result.put("state",row.get("state"));
        result.put("stage",row.get("stage"));result.put("error",row.get("error"));String code=(String)row.get("error_code");result.put("errorCode",code);
        result.put("status",publicStatus((String)row.get("state"),(String)row.get("stage"),code));
        var created=((Timestamp)row.get("created_at")).toInstant();result.put("createdAt",created.toString());var expiry=expiry(row);
        result.put("updatedAt",((Timestamp)row.get("updated_at")).toInstant().toString());result.put("deadlineAt",expiry.toString());result.put("expiresAt",expiry.toString());
        result.put("cameraId",row.get("camera_id"));result.put("name",row.get("name"));result.put("imageWidth",row.get("image_width"));result.put("imageHeight",row.get("image_height"));
        result.put("frameId",row.get("frame_id"));
        result.put("source",row.getOrDefault("source","browser"));result.put("lhcRoomId",row.get("lhc_room_id"));result.put("lhcCameraId",row.get("lhc_camera_id"));
        result.put("geometryRevision",row.get("geometry_revision"));result.put("ptzStateRevision",row.get("ptz_state_revision"));
        try {
            result.put("ptzPose",row.get("ptz_pose")==null ? null:json.readTree(row.get("ptz_pose").toString()));
            JsonNode progress=row.get("progress")==null ? json.createObjectNode():json.readTree(row.get("progress").toString());
            result.put("progress",progress);result.put("deadlineAt",deadlineAt(created,expiry,progress).toString());
            result.put("device",progress.path("device").isTextual() ? progress.path("device").asText():null);
            result.put("timings",row.get("timings")==null ? json.createObjectNode():json.readTree(row.get("timings").toString()));
            JsonNode diagnostics=row.get("diagnostics")==null ? null:json.readTree(row.get("diagnostics").toString());
            if(diagnostics!=null && diagnostics.isNull())diagnostics=null;
            result.put("diagnostics",diagnostics);
            var method=diagnostics==null ? null:diagnostics.path("method");
            result.put("method",method!=null && method.isTextual() ? method.asText():null);
        }
        catch(java.io.IOException e) { throw new IllegalStateException("Invalid camera progress",e); }
        return result;
    }
    /** expires_at (V16): ten minutes after creation unless the localizer extended it for a run on the server's processor. */
    static java.time.Instant expiry(Map<String,Object> row) {
        var value=row.get("expires_at");
        if(value instanceof Timestamp stamp)return stamp.toInstant();
        if(value instanceof java.time.OffsetDateTime time)return time.toInstant();
        return ((Timestamp)row.get("created_at")).toInstant().plusSeconds(600);
    }
    private void deleteFrame(Map<String,Object> row) {
        try {
            String key=row.get("frame_key").toString();
            if(row.get("frame_deleted_at")==null)storage.delete(key);
            if(!absent(key))return;
            db.update("UPDATE room_camera_alignments SET frame_deleted_at=now() WHERE id=? AND frame_deleted_at IS NULL",row.get("id"));
            String owner=db.queryForObject("SELECT owner FROM room_jobs WHERE id=?",String.class,row.get("job_id"));
            quota.releaseVerifiedAbsent(owner,key);
        }
        catch(RuntimeException e) { LoggerFactory.getLogger(AlignmentController.class).warn("Camera alignment frame cleanup will be retried for {}",row.get("id")); }
    }
    private boolean absent(String key) {
        try { storage.size(key);return false; }
        catch(software.amazon.awssdk.services.s3.model.S3Exception error) {
            if(error.statusCode()==404)return true;
            throw error;
        }
    }
    private void cleanupFrames(UUID job) {
        // Run only after resource transactions finish. The localizer may already
        // have deleted a READY frame; its marker permits absence reconciliation.
        try {
            for(var row:db.queryForList("SELECT * FROM room_camera_alignments WHERE job_id=? AND (state IN ('FAILED','CANCELLED','APPLIED') OR frame_deleted_at IS NOT NULL)",job))
                deleteFrame(row);
        } catch(RuntimeException error) {
            LoggerFactory.getLogger(AlignmentController.class).warn("Camera alignment allocation reconciliation will be retried for {}",job);
        }
    }
    /**
     * Camera frames may show people: none stays stored once its alignment is over, even when nobody polls it and no localizer ever runs.
     * Expires overdue alignments of every room, then deletes the frames of finished ones and of any alignment older than an hour, and
     * releases the storage quota of frames a localizer already deleted (idempotent: only allocations not released yet).
     */
    @org.springframework.scheduling.annotation.Scheduled(initialDelayString="${room.localizer.frame-cleanup-ms:300000}",fixedDelayString="${room.localizer.frame-cleanup-ms:300000}",scheduler="roomQuotaCleanupScheduler")
    public void sweepFrames() {
        try {
            var now=java.time.Instant.now();
            for(var job:db.queryForList("SELECT DISTINCT job_id FROM room_camera_alignments WHERE state IN ('QUEUED','RUNNING','READY') AND (expires_at<=? OR (state='RUNNING' AND lease_until<=?))",UUID.class,
                    Timestamp.from(now),Timestamp.from(now)))
                expire(job);
            for(var row:db.queryForList("SELECT * FROM room_camera_alignments WHERE frame_deleted_at IS NULL AND (state IN ('FAILED','CANCELLED','APPLIED') OR created_at<=?) ORDER BY created_at LIMIT 500",Timestamp.from(now.minusSeconds(3600))))
                deleteFrame(row);
            for(var row:db.queryForList("SELECT a.* FROM room_camera_alignments a JOIN room_storage_allocations s ON s.object_key=a.frame_key AND s.released_at IS NULL WHERE a.frame_deleted_at IS NOT NULL ORDER BY a.created_at LIMIT 500"))
                deleteFrame(row);
        } catch(RuntimeException error) { LoggerFactory.getLogger(AlignmentController.class).warn("Camera alignment frame sweep will be retried"); }
    }
    private void expire(UUID job) {
        db.queryForList("""
            UPDATE room_camera_alignments a SET state='FAILED',stage='expired',error='Camera alignment expired or its room/camera setup changed. Align automatically again.',
              error_code=CASE WHEN a.expires_at<=now() OR (a.state='RUNNING' AND a.lease_until<=now()) THEN 'WORKER_TIMEOUT'
                WHEN a.scene_version<>(SELECT version FROM room_versions WHERE job_id=a.job_id ORDER BY version DESC LIMIT 1) THEN 'SCENE_MISMATCH'
                ELSE 'CALIBRATION_CHANGED' END,
              lease_token=NULL,lease_until=NULL,result=NULL,updated_at=now()
            WHERE a.job_id=? AND a.state IN ('QUEUED','RUNNING','READY') AND (
              a.expires_at<=now() OR
              (a.state='RUNNING' AND a.lease_until<=now()) OR
              a.scene_version<>(SELECT version FROM room_versions WHERE job_id=a.job_id ORDER BY version DESC LIMIT 1) OR
              (a.camera_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM room_tracking_cameras c WHERE c.id=a.camera_id AND c.job_id=a.job_id AND c.revision=a.camera_revision)))
            RETURNING a.*
            """,job);
    }
    private static String pose(Map<String,Object> row) { return row.get("ptz_pose")==null ? null:row.get("ptz_pose").toString(); }
    static byte[] jpeg(Request body) {
        if(body==null || body.name()==null || body.name().trim().isEmpty() || body.name().trim().length()>100 || body.sceneVersion()==null || body.sceneVersion()<1 ||
                body.imageWidth()==null || body.imageHeight()==null || body.imageWidth()<32 || body.imageHeight()<32 || body.imageWidth()>4096 || body.imageHeight()>4096)
            throw new IllegalArgumentException("Supply a camera name, current scene version and original live dimensions from 32 to 4096 pixels.");
        if(body.frameId()!=null && !FRAME_ID.matcher(body.frameId()).matches())
            throw new IllegalArgumentException("A frame id has 1 to 128 letters, digits or the characters : . _ -");
        String data=body.imageDataUrl(),prefix="data:image/jpeg;base64,";
        if(data==null || !data.startsWith(prefix) || data.length()>prefix.length()+((MAX_JPEG_BYTES+2)/3)*4)
            throw new IllegalArgumentException("Send one JPEG camera snapshot of at most 2 MiB.");
        byte[] bytes;
        try { bytes=Base64.getDecoder().decode(data.substring(prefix.length())); }
        catch(IllegalArgumentException e) { throw new IllegalArgumentException("The camera snapshot is not valid base64 JPEG data."); }
        if(bytes.length<4 || bytes.length>MAX_JPEG_BYTES || (bytes[0]&255)!=255 || (bytes[1]&255)!=216 || (bytes[bytes.length-2]&255)!=255 || (bytes[bytes.length-1]&255)!=217)
            throw new IllegalArgumentException("The camera snapshot is not a complete JPEG image.");
        var readers=ImageIO.getImageReadersByFormatName("JPEG");
        if(!readers.hasNext())throw new IllegalStateException("JPEG image support is unavailable");
        var reader=readers.next();
        try(var input=new MemoryCacheImageInputStream(new ByteArrayInputStream(bytes))) {
            boolean[] malformed={false};reader.addIIOReadWarningListener((source,warning) -> malformed[0]=true);
            reader.setInput(input,true,true);int width=reader.getWidth(0),height=reader.getHeight(0);
            if(width<32 || height<32 || width>MAX_SNAPSHOT_SIDE || height>MAX_SNAPSHOT_SIDE)
                throw new IllegalArgumentException("Resize the camera snapshot to at most 1280 pixels per side, keeping its full image.");
            double aspectDifference=Math.abs((double)body.imageWidth()/width / ((double)body.imageHeight()/height)-1);
            if(aspectDifference>0.015)throw new IllegalArgumentException("The snapshot crop or aspect ratio differs from the live camera. Capture the full frame.");
            if(reader.read(0)==null || malformed[0])throw new IllegalArgumentException("The JPEG snapshot could not be decoded completely.");
            return bytes;
        } catch(java.io.IOException e) { throw new IllegalArgumentException("The JPEG snapshot is malformed or truncated."); }
        finally { reader.dispose(); }
    }
    /**
     * Where an alignment frame came from: null = uploaded by the browser; otherwise an LHC camera with the revisions its frames carried and
     * its measured PTZ pose ({pan, tilt, zoom, source}; null for a fixed camera).
     */
    record LhcFrame(String roomId,String cameraId,String geometryRevision,String ptzStateRevision,Map<String,Object> ptzPose) {
        LhcFrame(String roomId,String cameraId,String geometryRevision,String ptzStateRevision) { this(roomId,cameraId,geometryRevision,ptzStateRevision,null); }
    }
    @PostMapping
    public Map<String,Object> create(@PathVariable UUID job,@RequestBody Request body,HttpServletRequest request) {
        ownedJob(job,owner(request),false);
        // Without a localizer the frame would only wait (and may show people): refuse before storing anything.
        if(!LhcAlignmentController.localizerAvailable(db,localizerEnabled,localizerHeartbeat))throw LhcAlignmentController.localizerUnavailable();
        return enqueue(job,owner(request),body,jpeg(body),null);
    }
    /** Stores a validated JPEG ({@link #jpeg}) and queues its alignment for the localizer; shared by browser uploads and LHC snapshots. */
    Map<String,Object> enqueue(UUID job,String owner,Request body,byte[] frame,LhcFrame lhc) {
        UUID id=UUID.randomUUID();String key="camera-alignments/"+job+"/"+id+".jpg";
        quota.reserve(owner,"alignment",id,Map.of(key,(long)frame.length));
        boolean[] written={false};
        boolean[] writeSucceeded={false};
        try {
            return tx.execute(status -> {
                var scene=tracking.scene(job,owner,body.sceneVersion(),true);expire(job);
                // Automatic location matches the camera image against the photos a room was reconstructed from; an imported PLY has none.
                if("splat".equals(db.queryForObject("SELECT kind FROM room_jobs WHERE id=?",String.class,job)))
                    throw conflict("This room was imported as a PLY file, so the camera cannot be located automatically. Match four floor points instead.");
                if(!db.queryForList("SELECT id FROM room_camera_alignments WHERE job_id=? AND state IN ('QUEUED','RUNNING')",job).isEmpty())
                    throw new ApiErrors.Coded(HttpStatus.CONFLICT,"ALIGNMENT_RUNNING","A camera alignment is already running in this room. Follow it or cancel it before starting another.",true);
                UUID revision=null;
                if(body.cameraId()!=null)revision=(UUID)tracking.camera(job,body.cameraId(),true).get("revision");
                else if(db.queryForObject("SELECT count(*) FROM room_tracking_cameras WHERE job_id=?",Long.class,job)>=16)
                    throw new IllegalArgumentException("A room can have at most 16 tracking cameras.");
                written[0]=true;storage.writeJpeg(key,frame);
                writeSucceeded[0]=true;
                db.update("INSERT INTO room_camera_alignments(id,job_id,camera_id,camera_revision,name,scene_version,image_width,image_height,frame_key,manifest_key,frame_id,source,lhc_room_id,lhc_camera_id,geometry_revision,ptz_state_revision) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                        id,job,body.cameraId(),revision,body.name().trim(),body.sceneVersion(),body.imageWidth(),body.imageHeight(),key,scene.manifestKey(),body.frameId(),
                        lhc==null ? "browser":"lhc",lhc==null ? null:lhc.roomId(),lhc==null ? null:lhc.cameraId(),lhc==null ? null:lhc.geometryRevision(),lhc==null ? null:lhc.ptzStateRevision());
                if(lhc!=null && lhc.ptzPose()!=null)db.update("UPDATE room_camera_alignments SET ptz_pose=?::jsonb WHERE id=?",encode(lhc.ptzPose()),id);
                return view(alignment(job,id,false));
            });
        } catch(RuntimeException e) {
            // Once a write or publication is attempted, retain the object and
            // charge on uncertain outcomes, including a lost commit acknowledgement.
            if(!written[0])try {
                if(absent(key))quota.releaseVerifiedAbsent(owner,key);
            } catch(RuntimeException ignored) { LoggerFactory.getLogger(AlignmentController.class).warn("Unused alignment allocation will be reconciled for {}",id); }
            throw e;
        } finally {
            // The S3 result is known even when the resource commit acknowledgement
            // is uncertain. Confirm outside its locks without releasing capacity.
            if(writeSucceeded[0])try { quota.confirm(owner,key,frame.length); }
            catch(RuntimeException error) { LoggerFactory.getLogger(AlignmentController.class).warn("Frame byte confirmation will be reconciled for {}",id); }
            cleanupFrames(job);
        }
    }
    /**
     * The room's alignment that is still queued or running (one per room), so a page opened again, or another camera slot of the same
     * room, can follow or cancel it instead of failing to start a second one; {"alignment": null} when there is none.
     */
    @GetMapping("/active")
    public Map<String,Object> active(@PathVariable UUID job,HttpServletRequest request) {
        ownedJob(job,owner(request),false);expire(job);cleanupFrames(job);
        var rows=db.queryForList("SELECT * FROM room_camera_alignments WHERE job_id=? AND state IN ('QUEUED','RUNNING') ORDER BY created_at DESC LIMIT 1",job);
        var result=new HashMap<String,Object>();result.put("alignment",rows.isEmpty() ? null:view(rows.getFirst()));
        return result;
    }
    @GetMapping("/{id}")
    public Map<String,Object> status(@PathVariable UUID job,@PathVariable UUID id,HttpServletRequest request) {
        ownedJob(job,owner(request),false);expire(job);cleanupFrames(job);
        return view(alignment(job,id,false));
    }
    @PostMapping("/{id}/cancel")
    public Map<String,Object> cancel(@PathVariable UUID job,@PathVariable UUID id,HttpServletRequest request) {
        var result=tx.execute(status -> {
            ownedJob(job,owner(request),true);var row=alignment(job,id,true);
            if(Set.of("QUEUED","RUNNING","READY").contains(row.get("state")))db.update("UPDATE room_camera_alignments SET state='CANCELLED',stage='cancelled',error=NULL,error_code='CANCELLED',result=NULL,lease_token=NULL,lease_until=NULL,updated_at=now() WHERE id=? AND job_id=? AND state IN ('QUEUED','RUNNING','READY')",id,job);
            return view(alignment(job,id,false));
        });
        cleanupFrames(job);return result;
    }
    @PostMapping("/{id}/apply")
    public Map<String,Object> apply(@PathVariable UUID job,@PathVariable UUID id,HttpServletRequest request) {
        ownedJob(job,owner(request),false);expire(job);cleanupFrames(job);
        Map<String,Object> applied;
        try { applied=tx.execute(status -> {
            ownedJob(job,owner(request),true);var row=alignment(job,id,true);
            int version=((Number)row.get("scene_version")).intValue();var scene=tracking.scene(job,owner(request),version,false);
            if("APPLIED".equals(row.get("state")))return tracking.view(tracking.camera(job,(UUID)row.get("applied_camera_id"),false));
            if(!"READY".equals(row.get("state")))throw conflict("Wait for a successful camera alignment before applying it.");
            if(!expiry(row).isAfter(java.time.Instant.now()))throw conflict("Camera alignment expired. Align automatically again.");
            UUID camera=(UUID)row.get("camera_id");String lhcRoom=(String)row.get("lhc_room_id"),lhcCamera=(String)row.get("lhc_camera_id");
            // An LHC camera saved meanwhile (floor points or another alignment) is updated instead of duplicated.
            if(camera==null && lhcCamera!=null)camera=db.queryForList("SELECT id FROM room_tracking_cameras WHERE job_id=? AND lhc_room_id=? AND lhc_camera_id=? FOR UPDATE",job,lhcRoom,lhcCamera)
                    .stream().findFirst().map(r -> (UUID)r.get("id")).orElse(null);
            if(camera!=null && row.get("camera_id")!=null) {
                var current=tracking.camera(job,camera,true);
                if(!Objects.equals(current.get("revision"),row.get("camera_revision")))throw conflict("This camera was changed while aligning. Align it again.");
            } else if(camera==null && db.queryForObject("SELECT count(*) FROM room_tracking_cameras WHERE job_id=?",Long.class,job)>=16)
                throw conflict("A room can have at most 16 tracking cameras.");
            JsonNode result;
            try { result=row.get("result")==null ? null:json.readTree(row.get("result").toString()); }
            catch(java.io.IOException e) { throw new IllegalStateException("Invalid stored camera alignment result",e); }
            int width=((Number)row.get("image_width")).intValue(),height=((Number)row.get("image_height")).intValue();
            var fitted=AlignmentGeometry.validate(result,width,height,scene.navigation());UUID revision=UUID.randomUUID();
            if(camera==null) {
                camera=UUID.randomUUID();
                db.update("INSERT INTO room_tracking_cameras(id,job_id,name,scene_version,revision,image_width,image_height,points,homography,fit_error_meters,geometry,source,lhc_room_id,lhc_camera_id,geometry_revision,ptz_state_revision,ptz_pose) VALUES(?,?,?,?,?,?,?,?::jsonb,?::jsonb,?,?::jsonb,?,?,?,?,?,?::jsonb)",
                        camera,job,row.get("name"),version,revision,width,height,encode(fitted.points()),encode(fitted.homography()),fitted.fitErrorMeters(),encode(fitted.geometry()),
                        row.getOrDefault("source","browser"),lhcRoom,lhcCamera,row.get("geometry_revision"),row.get("ptz_state_revision"),pose(row));
            } else db.update("UPDATE room_tracking_cameras SET name=?,scene_version=?,revision=?,image_width=?,image_height=?,points=?::jsonb,homography=?::jsonb,fit_error_meters=?,geometry=?::jsonb,source=?,lhc_room_id=?,lhc_camera_id=?,geometry_revision=?,ptz_state_revision=?,ptz_pose=?::jsonb,active_stream=NULL,last_sequence=-1,last_captured_at=NULL,snapshot='[]',snapshot_at=NULL,updated_at=now() WHERE id=? AND job_id=?",
                    row.get("name"),version,revision,width,height,encode(fitted.points()),encode(fitted.homography()),fitted.fitErrorMeters(),encode(fitted.geometry()),
                    row.getOrDefault("source","browser"),lhcRoom,lhcCamera,row.get("geometry_revision"),row.get("ptz_state_revision"),pose(row),camera,job);
            db.update("UPDATE room_camera_alignments SET state='APPLIED',stage='applied',applied_camera_id=?,lease_token=NULL,lease_until=NULL,updated_at=now() WHERE id=? AND job_id=?",camera,id,job);
            return tracking.view(tracking.camera(job,camera,false));
        }); } catch(org.springframework.dao.DuplicateKeyException e) { throw TrackingController.duplicate(e); }
        cleanupFrames(job);return applied;
    }
}
