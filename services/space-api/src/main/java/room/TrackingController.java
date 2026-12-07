package room;

import com.fasterxml.jackson.databind.*;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import java.sql.Timestamp;
import java.util.*;
import java.util.concurrent.ConcurrentHashMap;

@RestController
@RequestMapping("/v1/rooms/jobs/{job}/tracking")
public class TrackingController {
    private static final long FRESH_MS=3000, MAX_CAPTURE_AGE_MS=3000, MAX_FUTURE_MS=5000;
    private final JdbcTemplate db;
    private final ObjectStorage storage;
    private final ObjectMapper json;
    private final TransactionTemplate tx;
    private final Map<String,Navigation> navigationCache=new ConcurrentHashMap<>();
    private final LhcClient lhc;

    public TrackingController(JdbcTemplate db,ObjectStorage storage,ObjectMapper json,PlatformTransactionManager manager) { this(db,storage,json,manager,null); }
    @org.springframework.beans.factory.annotation.Autowired
    public TrackingController(JdbcTemplate db,ObjectStorage storage,ObjectMapper json,PlatformTransactionManager manager,LhcClient lhc) {
        this.db=db;this.storage=storage;this.json=json;this.tx=new TransactionTemplate(manager);this.lhc=lhc;
    }
    /**
     * Floor-point calibration. For an LHC camera the browser sends source "lhc", lhcCameraId and the X-Geometry-Revision (and X-PTZ-State-Revision,
     * if any) of the snapshot it matched the points on, the camera's PTZ pose when that frame was frozen ({@code ptzPose}: pan, tilt, zoom,
     * source of its /state) and the frame's X-Capture-Timestamp ({@code frameCapturedAt}; required for a commanded PTZ camera, whose frame
     * must have been taken after it settled); source absent/"browser" = a webcam. Saving again as a browser camera clears the LHC fields.
     */
    public record CameraRequest(String name,Integer sceneVersion,Integer imageWidth,Integer imageHeight,List<TrackingHomography.Pair> points,
            String source,String lhcCameraId,String geometryRevision,String ptzStateRevision,PtzPoseBody ptzPose,String frameCapturedAt) {
        public CameraRequest(String name,Integer sceneVersion,Integer imageWidth,Integer imageHeight,List<TrackingHomography.Pair> points) { this(name,sceneVersion,imageWidth,imageHeight,points,null,null,null,null,null,null); }
        public CameraRequest(String name,Integer sceneVersion,Integer imageWidth,Integer imageHeight,List<TrackingHomography.Pair> points,String source,String lhcCameraId,String geometryRevision,String ptzStateRevision) {
            this(name,sceneVersion,imageWidth,imageHeight,points,source,lhcCameraId,geometryRevision,ptzStateRevision,null,null);
        }
    }
    /** PTZ pose an LHC frame was frozen at, as the browser read it from /state (LHC device units). */
    public record PtzPoseBody(Double pan,Double tilt,Double zoom,String source) {}
    record Source(String source,String lhcRoomId,String lhcCameraId,String geometryRevision,String ptzStateRevision,String ptzPose) { static final Source BROWSER=new Source("browser",null,null,null,null,null); }
    public record StopRequest(UUID streamId) {}
    public record Position(Double x,Double y,Double z) {}
    /** avatarId: the photo capture whose avatar this person was recognised as in the browser; absent for anonymous tracks. */
    public record Person(String id,Position position,Double confidence,String positionMethod,Double uncertaintyMeters,String avatarId) {}
    public record Frame(Integer sceneVersion,UUID calibrationRevision,UUID streamId,Long sequence,Long capturedAt,List<Person> people) {}
    record Navigation(double[][] boundary,double floorY) {}
    record Scene(int version,Navigation navigation,String manifestKey) {}

    private String owner(HttpServletRequest request) { return (String)request.getAttribute("roomOwner"); }
    private String encode(Object value) { try { return json.writeValueAsString(value); } catch(Exception e) { throw new IllegalStateException(e); } }
    private JsonNode decode(Object value) { try { return json.readTree(value.toString()); } catch(Exception e) { throw new IllegalStateException(e); } }
    private ResponseStatusException conflict(String reason) { return new ResponseStatusException(HttpStatus.CONFLICT,reason); }

    Scene scene(UUID job,String owner,Integer expected,boolean lock) {
        var jobs=db.queryForList("SELECT state FROM room_jobs WHERE id=? AND owner=?"+(lock ? " FOR UPDATE":""),job,owner);
        if(jobs.isEmpty()) throw new ResponseStatusException(HttpStatus.NOT_FOUND,"Room resource not found");
        var versions=db.queryForList("SELECT version,ready,manifest_key FROM room_versions WHERE job_id=? ORDER BY version DESC LIMIT 1",job);
        if(versions.isEmpty() || !"READY".equals(jobs.getFirst().get("state")) || !Boolean.TRUE.equals(versions.getFirst().get("ready")))
            throw conflict("Finish and save room calibration before tracking people.");
        var version=versions.getFirst();int number=((Number)version.get("version")).intValue();
        if(expected!=null && expected!=number) throw conflict("Room calibration changed. Reload the room and recalibrate this camera.");
        String key=version.get("manifest_key").toString();
        Navigation navigation=navigationCache.get(key);
        if(navigation==null) {
            try {
                var manifest=json.readTree(storage.read(key));var n=manifest.path("navigation");var polygon=n.path("boundary");
                if(!manifest.path("ready").asBoolean() || !polygon.isArray() || polygon.size()<3 || polygon.size()>128 || !n.path("floorY").isNumber())
                    throw new IllegalStateException("Saved room has no valid navigation floor");
                double floorY=n.path("floorY").asDouble();double[][] points=new double[polygon.size()][2];
                for(int i=0;i<points.length;i++) {
                    var p=polygon.get(i);
                    if(!p.isArray() || p.size()!=2 || !p.get(0).isNumber() || !p.get(1).isNumber()) throw new IllegalStateException("Invalid saved walking boundary");
                    points[i]=new double[]{p.get(0).asDouble(),p.get(1).asDouble()};
                    if(!TrackingHomography.finite(points[i])) throw new IllegalStateException("Invalid saved walking boundary");
                }
                if(!Double.isFinite(floorY)) throw new IllegalStateException("Invalid saved floor height");
                navigation=new Navigation(points,floorY);
                if(navigationCache.size()>=128)navigationCache.clear();
                navigationCache.put(key,navigation);
            } catch(java.io.IOException e) { throw new IllegalStateException(e); }
        }
        return new Scene(number,navigation,key);
    }
    Map<String,Object> camera(UUID job,UUID camera,boolean lock) {
        var rows=db.queryForList("SELECT * FROM room_tracking_cameras WHERE id=? AND job_id=?"+(lock ? " FOR UPDATE":""),camera,job);
        if(rows.isEmpty())throw new ResponseStatusException(HttpStatus.NOT_FOUND,"Tracking camera not found");
        return rows.getFirst();
    }
    Map<String,Object> view(Map<String,Object> row) {
        var result=new LinkedHashMap<String,Object>();
        result.put("id",row.get("id"));result.put("name",row.get("name"));result.put("sceneVersion",row.get("scene_version"));
        result.put("revision",row.get("revision"));result.put("imageWidth",row.get("image_width"));result.put("imageHeight",row.get("image_height"));
        result.put("points",decode(row.get("points")));result.put("homography",decode(row.get("homography")));
        result.put("geometry",row.get("geometry")==null ? null:decode(row.get("geometry")));
        result.put("fitErrorMeters",row.get("fit_error_meters"));result.put("updatedAt",((Timestamp)row.get("updated_at")).toInstant().toString());
        sourceFields(row,result);
        return result;
    }
    /**
     * source, lhcRoomId, lhcCameraId, geometryRevision, ptzStateRevision, ptzPose ({pan, tilt, zoom, source} measured when it was located): the
     * web compares them with LHC /state to notice a stale calibration.
     */
    private void sourceFields(Map<String,Object> row,Map<String,Object> result) {
        result.put("source",row.getOrDefault("source","browser"));result.put("lhcRoomId",row.get("lhc_room_id"));result.put("lhcCameraId",row.get("lhc_camera_id"));
        result.put("geometryRevision",row.get("geometry_revision"));result.put("ptzStateRevision",row.get("ptz_state_revision"));
        result.put("ptzPose",row.get("ptz_pose")==null ? null:decode(row.get("ptz_pose")));
    }
    /** Checks an LHC floor-point calibration against the camera's current LHC state (outside the database transaction). */
    private Source source(UUID job,CameraRequest body,HttpServletRequest request) {
        if(body!=null && body.source()!=null && !Set.of("browser","lhc").contains(body.source()))throw new IllegalArgumentException("Camera source must be browser or lhc.");
        boolean fromLhc=body!=null && ("lhc".equals(body.source()) || body.source()==null && body.lhcCameraId()!=null);
        if(!fromLhc) {
            if(body!=null && (body.lhcCameraId()!=null || body.geometryRevision()!=null || body.ptzStateRevision()!=null))
                throw new IllegalArgumentException("LHC camera id and revisions are only accepted with source lhc.");
            return Source.BROWSER;
        }
        if(body.geometryRevision()==null)throw new IllegalArgumentException("An LHC camera needs the X-Geometry-Revision of the snapshot its points were matched on.");
        if(lhc==null)throw new ApiErrors.Coded(HttpStatus.NOT_FOUND,"LHC_NOT_CONFIGURED","LHC cameras are not configured on this server.",false);
        lhc.requireAccount(request);String camera=LhcClient.camera(body.lhcCameraId());
        if(body.geometryRevision().isEmpty() || body.geometryRevision().length()>256 || body.ptzStateRevision()!=null && (body.ptzStateRevision().isEmpty() || body.ptzStateRevision().length()>256))
            throw new IllegalArgumentException("LHC revisions are 1 to 256 characters.");
        var frozenPose=body.ptzPose();
        if(frozenPose!=null && (frozenPose.source()!=null && frozenPose.source().length()>32 || !finite(frozenPose.pan()) || !finite(frozenPose.tilt()) || !finite(frozenPose.zoom())))
            throw new IllegalArgumentException("The PTZ pose has finite pan, tilt and zoom values and a short source.");
        if(body.frameCapturedAt()!=null && body.frameCapturedAt().length()>64)throw new IllegalArgumentException("The frame capture time is an ISO-8601 instant.");
        scene(job,owner(request),null,false);
        // A measured PTZ camera's short telemetry transient (moving=null for 1-3 s) is read again before the answer is CAMERA_MOVING.
        String room=LhcController.linkedRoom(db,job);var state=lhc.settledState(room,camera);
        String geometry=LhcClient.revision(state.path("video").path("geometry_revision"));
        if(geometry==null)throw new ApiErrors.Coded(HttpStatus.SERVICE_UNAVAILABLE,"CAMERA_OFFLINE","The LHC camera has no current image geometry (no frames). Retry when it is online.",true);
        if(!geometry.equals(body.geometryRevision()))
            throw new ApiErrors.Coded(HttpStatus.CONFLICT,"CALIBRATION_CHANGED","The LHC camera's image geometry changed since the snapshot these points were matched on. Take a new snapshot and match again.",false);
        var pose=LhcAlignmentController.ptz(state);String ptz=pose==null ? null:pose.revision();
        // The pose the points were matched at: the same revision, or (measured telemetry, whose revision churns) pan/tilt within the tolerance.
        var frozen=PtzPose.saved(body.ptzStateRevision(),frozenPose==null || pose==null || pose.commanded() ? null:json.valueToTree(frozenPose),body.geometryRevision());
        if(ptz!=null && body.ptzStateRevision()!=null && !PtzPose.same(frozen,pose,lhc.settings.poseTolerance()))
            throw new ApiErrors.Coded(HttpStatus.CONFLICT,"CAMERA_MOVING","The PTZ camera moved since the snapshot these points were matched on. Take a new snapshot and match again.",true);
        // A commanded PTZ camera: settled for ptz-settle-ms and its current image unchanged (LHC only knows where it was sent), and the frozen
        // frame was taken after it settled.
        if(pose!=null && pose.commanded()) {
            lhc.verifyCommanded(room,camera,ptz);
            long frozenAt=instant(body.frameCapturedAt()),settledAt=lhc.settledAtMs(room,camera,ptz);
            if(frozenAt==Long.MIN_VALUE || frozenAt<settledAt)
                throw new ApiErrors.Coded(HttpStatus.CONFLICT,"CAMERA_MOVING",frozenAt==Long.MIN_VALUE ? "The frame these points were matched on has no capture time, so it cannot be shown to follow the PTZ camera's last move. Take a new frame and match again."
                        :"The frame these points were matched on was taken while the PTZ camera was still settling. Take a new frame and match again.",false);
        }
        return new Source("lhc",room,camera,geometry,ptz,pose==null ? null:encode(PtzPose.stored(pose)));
    }
    private static boolean finite(Double value) { return value==null || Double.isFinite(value); }
    private static long instant(String value) {
        try { return value==null ? Long.MIN_VALUE:java.time.Instant.parse(value).toEpochMilli(); } catch(java.time.format.DateTimeParseException e) { return Long.MIN_VALUE; }
    }
    private static ApiErrors.Coded savedTwice() { return new ApiErrors.Coded(HttpStatus.CONFLICT,"LHC_CAMERA_SAVED","This LHC camera is already saved in this room. Update that camera instead.",false); }
    private void uniqueLhc(UUID job,UUID id,Source source) {
        if(source.lhcCameraId()!=null && !db.queryForList("SELECT id FROM room_tracking_cameras WHERE job_id=? AND lhc_room_id=? AND lhc_camera_id=? AND id<>?",job,source.lhcRoomId(),source.lhcCameraId(),id).isEmpty())
            throw savedTwice();
    }
    /** A concurrent save of the same LHC camera loses on the unique index (room_tracking_cameras_lhc); other duplicates stay server errors. */
    static RuntimeException duplicate(org.springframework.dao.DuplicateKeyException e) {
        return String.valueOf(e.getMessage()).contains("room_tracking_cameras_lhc") ? savedTwice():e;
    }
    /** Where the camera stands, worked out from the same floor matches; null when they do not describe an ordinary lens well. */
    private String geometry(TrackingHomography.Fit fit,CameraRequest body,Scene scene) {
        var pose=TrackingHomography.camera(fit.homography(),body.points(),body.imageWidth(),body.imageHeight(),scene.navigation().floorY());
        return pose==null ? null:encode(pose);
    }
    private TrackingHomography.Fit calibration(CameraRequest body) {
        if(body==null || body.name()==null || body.name().trim().isEmpty() || body.name().trim().length()>100)
            throw new IllegalArgumentException("Give this camera a name of 1 to 100 characters.");
        if(body.sceneVersion()==null || body.sceneVersion()<1 || body.imageWidth()==null || body.imageHeight()==null ||
                body.imageWidth()<32 || body.imageWidth()>16384 || body.imageHeight()<32 || body.imageHeight()>16384)
            throw new IllegalArgumentException("Supply the saved room version and camera image dimensions.");
        return TrackingHomography.fit(body.points());
    }

    @GetMapping("/cameras")
    public List<Map<String,Object>> cameras(@PathVariable UUID job,HttpServletRequest request) {
        scene(job,owner(request),null,false);
        return db.queryForList("SELECT * FROM room_tracking_cameras WHERE job_id=? ORDER BY created_at",job).stream().map(this::view).toList();
    }
    @PostMapping("/cameras")
    public Map<String,Object> create(@PathVariable UUID job,@RequestBody CameraRequest body,HttpServletRequest request) {
        var source=source(job,body,request);
        try { return tx.execute(status -> {
            var scene=scene(job,owner(request),body==null ? null:body.sceneVersion(),true);
            var fit=calibration(body);
            if(db.queryForObject("SELECT count(*) FROM room_tracking_cameras WHERE job_id=?",Long.class,job)>=16)
                throw new IllegalArgumentException("A room can have at most 16 tracking cameras.");
            UUID id=UUID.randomUUID(),revision=UUID.randomUUID();uniqueLhc(job,id,source);
            db.update("INSERT INTO room_tracking_cameras(id,job_id,name,scene_version,revision,image_width,image_height,points,homography,fit_error_meters,geometry,source,lhc_room_id,lhc_camera_id,geometry_revision,ptz_state_revision,ptz_pose) VALUES(?,?,?,?,?,?,?,?::jsonb,?::jsonb,?,?::jsonb,?,?,?,?,?,?::jsonb)",
                    id,job,body.name().trim(),body.sceneVersion(),revision,body.imageWidth(),body.imageHeight(),encode(body.points()),encode(fit.homography()),fit.fitErrorMeters(),geometry(fit,body,scene),
                    source.source(),source.lhcRoomId(),source.lhcCameraId(),source.geometryRevision(),source.ptzStateRevision(),source.ptzPose());
            return view(camera(job,id,false));
        }); } catch(org.springframework.dao.DuplicateKeyException e) { throw duplicate(e); }
    }
    @PostMapping("/cameras/{id}")
    public Map<String,Object> update(@PathVariable UUID job,@PathVariable UUID id,@RequestBody CameraRequest body,HttpServletRequest request) {
        var source=source(job,body,request);
        try { return tx.execute(status -> {
            var scene=scene(job,owner(request),body==null ? null:body.sceneVersion(),true);camera(job,id,true);
            var fit=calibration(body);uniqueLhc(job,id,source);
            db.update("UPDATE room_tracking_cameras SET name=?,scene_version=?,revision=?,image_width=?,image_height=?,points=?::jsonb,homography=?::jsonb,fit_error_meters=?,geometry=?::jsonb,source=?,lhc_room_id=?,lhc_camera_id=?,geometry_revision=?,ptz_state_revision=?,ptz_pose=?::jsonb,active_stream=NULL,last_sequence=-1,last_captured_at=NULL,snapshot='[]',snapshot_at=NULL,updated_at=now() WHERE id=? AND job_id=?",
                    body.name().trim(),body.sceneVersion(),UUID.randomUUID(),body.imageWidth(),body.imageHeight(),encode(body.points()),encode(fit.homography()),fit.fitErrorMeters(),geometry(fit,body,scene),
                    source.source(),source.lhcRoomId(),source.lhcCameraId(),source.geometryRevision(),source.ptzStateRevision(),source.ptzPose(),id,job);
            return view(camera(job,id,false));
        }); } catch(org.springframework.dao.DuplicateKeyException e) { throw duplicate(e); }
    }
    @DeleteMapping("/cameras/{id}")
    public Map<String,Object> delete(@PathVariable UUID job,@PathVariable UUID id,HttpServletRequest request) {
        return tx.execute(status -> {
            scene(job,owner(request),null,true);camera(job,id,true);
            if(!db.queryForList("SELECT id FROM room_camera_alignments WHERE job_id=? AND camera_id=? AND state IN ('QUEUED','RUNNING')",job,id).isEmpty())
                throw conflict("This camera is being located. Wait for it to finish, or cancel it, before deleting the camera.");
            // A finished alignment that was never applied must not turn into a new camera once its camera is gone.
            db.update("UPDATE room_camera_alignments SET state='FAILED',stage='expired',error='The camera was deleted.',error_code='CALIBRATION_CHANGED' WHERE job_id=? AND camera_id=? AND state='READY'",job,id);
            db.update("UPDATE room_camera_alignments SET camera_id=NULL,camera_revision=NULL WHERE job_id=? AND camera_id=?",job,id);
            db.update("UPDATE room_camera_alignments SET applied_camera_id=NULL WHERE job_id=? AND applied_camera_id=?",job,id);
            db.update("DELETE FROM room_tracking_cameras WHERE id=? AND job_id=?",id,job);
            return Map.of("deleted",true);
        });
    }
    @PostMapping("/cameras/{id}/start")
    public Map<String,Object> start(@PathVariable UUID job,@PathVariable UUID id,HttpServletRequest request) {
        return tx.execute(status -> {
            var scene=scene(job,owner(request),null,true);var camera=camera(job,id,true);
            if(((Number)camera.get("scene_version")).intValue()!=scene.version())throw conflict("Recalibrate this camera for the current room version.");
            UUID stream=UUID.randomUUID();
            db.update("UPDATE room_tracking_cameras SET active_stream=?,last_sequence=-1,last_captured_at=NULL,snapshot='[]',snapshot_at=NULL WHERE id=? AND job_id=?",stream,id,job);
            return Map.of("streamId",stream);
        });
    }
    @PostMapping("/cameras/{id}/stop")
    public Map<String,Object> stop(@PathVariable UUID job,@PathVariable UUID id,@RequestBody StopRequest body,HttpServletRequest request) {
        return tx.execute(status -> {
            scene(job,owner(request),null,true);camera(job,id,true);
            if(body==null || body.streamId()==null)throw new IllegalArgumentException("Supply the camera stream identifier.");
            // A delayed stop from another tab must never stop a replacement stream.
            db.update("UPDATE room_tracking_cameras SET active_stream=NULL,last_sequence=-1,last_captured_at=NULL,snapshot='[]',snapshot_at=NULL WHERE id=? AND job_id=? AND active_stream=?",id,job,body.streamId());
            return Map.of("stopped",true);
        });
    }
    @PostMapping("/cameras/{id}/frames")
    public Map<String,Object> frame(@PathVariable UUID job,@PathVariable UUID id,@RequestBody Frame body,HttpServletRequest request) {
        return tx.execute(status -> {
            var scene=scene(job,owner(request),body==null ? null:body.sceneVersion(),true);var camera=camera(job,id,true);
            if(body==null || body.sceneVersion()==null || body.calibrationRevision()==null || body.streamId()==null || body.sequence()==null || body.capturedAt()==null || body.people()==null || body.people().size()>5 || body.sequence()<0)
                throw new IllegalArgumentException("Supply scene version, camera revision, stream, sequence, capture time and at most five people.");
            if(((Number)camera.get("scene_version")).intValue()!=scene.version() || !body.calibrationRevision().equals(camera.get("revision")) || !body.streamId().equals(camera.get("active_stream")))
                throw conflict("This camera stream or calibration is no longer current.");
            long now=System.currentTimeMillis(),captured=body.capturedAt();
            if(captured<now-MAX_CAPTURE_AGE_MS || captured>now+MAX_FUTURE_MS)
                throw new IllegalArgumentException("The detection capture time is stale or ahead of the server clock.");
            if(body.sequence()<=((Number)camera.get("last_sequence")).longValue() || camera.get("last_captured_at")!=null && captured<((Number)camera.get("last_captured_at")).longValue())
                throw conflict("An older detection frame has already been superseded.");
            var people=new ArrayList<Person>();var ids=new HashSet<String>();
            for(var person:body.people()) {
                if(person==null || person.id()==null || !person.id().matches("[A-Za-z0-9_-]{1,64}") || !ids.add(person.id()) || person.position()==null || person.confidence()==null)
                    throw new IllegalArgumentException("Use distinct anonymous track identifiers and complete positions.");
                var p=person.position();double confidence=person.confidence();
                if(p.x()==null || p.y()==null || p.z()==null || !TrackingHomography.finite(p.x(),p.y(),p.z(),confidence) || confidence<0 || confidence>1)
                    throw new IllegalArgumentException("Detection coordinates and confidence must be finite and confidence must be between zero and one.");
                if(person.positionMethod()!=null && !Set.of("floor","estimated").contains(person.positionMethod()))
                    throw new IllegalArgumentException("Position method must be floor or estimated.");
                if(person.uncertaintyMeters()!=null && (!Double.isFinite(person.uncertaintyMeters()) || person.uncertaintyMeters()<0 || person.uncertaintyMeters()>3) ||
                        "estimated".equals(person.positionMethod()) && person.uncertaintyMeters()==null)
                    throw new IllegalArgumentException("Estimated positions require finite uncertainty between zero and three metres.");
                if(person.avatarId()!=null && !person.avatarId().matches("[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}"))
                    throw new IllegalArgumentException("A recognised person must reference an avatar by its identifier.");
                if(Math.abs(p.y()-scene.navigation().floorY())>0.15 || !nearFootprint(p.x(),p.z(),scene.navigation().boundary()))
                    throw new IllegalArgumentException("Detection positions must lie on or near the saved room's walking floor.");
                // The browser tracker already confirms people over several frames. A seated person or a head above furniture is
                // located from a detector box at 0.2-0.3 confidence; at 0.35 here they never reached the room viewer.
                if(confidence>=0.1)people.add(person);
            }
            db.update("UPDATE room_tracking_cameras SET last_sequence=?,last_captured_at=?,snapshot=?::jsonb,snapshot_at=now() WHERE id=? AND job_id=?",body.sequence(),captured,encode(people),id,job);
            return Map.of("accepted",true);
        });
    }
    @GetMapping
    public Map<String,Object> latest(@PathVariable UUID job,@RequestParam int sceneVersion,HttpServletRequest request) {
        var scene=scene(job,owner(request),sceneVersion,false);long now=System.currentTimeMillis();var cameras=new ArrayList<Map<String,Object>>();
        for(var row:db.queryForList("SELECT * FROM room_tracking_cameras WHERE job_id=? AND scene_version=? AND active_stream IS NOT NULL AND snapshot_at>now()-interval '3000 milliseconds'",job,scene.version())) {
            if(row.get("last_captured_at")==null)continue;
            long received=((Timestamp)row.get("snapshot_at")).getTime(),captured=((Number)row.get("last_captured_at")).longValue();
            long age=Math.max(0,Math.max(now-received,now-captured));if(age>FRESH_MS)continue;
            var value=new LinkedHashMap<String,Object>();value.put("cameraId",row.get("id"));value.put("name",row.get("name"));value.put("calibrationRevision",row.get("revision"));
            value.put("streamId",row.get("active_stream"));value.put("ageMs",age);value.put("people",decode(row.get("snapshot")));sourceFields(row,value);cameras.add(value);
        }
        return Map.of("sceneVersion",scene.version(),"serverTime",now,"cameras",cameras);
    }

    private static boolean nearFootprint(double x,double z,double[][] boundary) {
        boolean inside=false;
        for(int i=0,j=boundary.length-1;i<boundary.length;j=i++) {
            var a=boundary[j];var b=boundary[i];
            if((a[1]>z)!=(b[1]>z) && x<(b[0]-a[0])*(z-a[1])/(b[1]-a[1])+a[0])inside=!inside;
            double dx=b[0]-a[0],dz=b[1]-a[1],length=dx*dx+dz*dz;
            double t=length==0 ? 0:Math.max(0,Math.min(1,((x-a[0])*dx+(z-a[1])*dz)/length));
            if(Math.hypot(x-(a[0]+dx*t),z-(a[1]+dz*t))<=0.25)return true;
        }
        return inside;
    }
}
