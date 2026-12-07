package room;

import com.fasterxml.jackson.databind.*;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import java.sql.Timestamp;
import java.time.Instant;
import java.util.*;

/**
 * Read-only export of a saved camera's pose in the LHC Digital Twin contract v1 format (see {@link LocalizationExport}). An LHC camera's pose
 * is stale when its room version is old, its LHC room was relinked, or LHC's current /state (cached up to 1.5 s) shows another image
 * geometry, another commanded PTZ revision, or a still measured pose that is not the saved one ({@link PtzPose#same}); a moving or unknown
 * PTZ state, or LHC not answering, does not change the published status.
 */
@RestController
@RequestMapping("/v1/rooms/jobs/{job}/tracking/cameras/{id}/localization")
public class LocalizationExportController {
    private final JdbcTemplate db;
    private final ObjectMapper json;
    private final TrackingController tracking;
    private final LhcClient lhc;

    public LocalizationExportController(JdbcTemplate db,ObjectMapper json,TrackingController tracking) { this(db,json,tracking,null); }
    @org.springframework.beans.factory.annotation.Autowired
    public LocalizationExportController(JdbcTemplate db,ObjectMapper json,TrackingController tracking,LhcClient lhc) { this.db=db;this.json=json;this.tracking=tracking;this.lhc=lhc; }

    /** Whether LHC's current state shows that the saved LHC camera pose no longer holds; false when it cannot tell. */
    boolean movedSince(String room,String camera,String geometryRevision,String ptzRevision,Object storedPose) {
        if(lhc==null || !lhc.configured())return false;
        try {
            var state=lhc.state(room,camera,false);
            String geometry=LhcClient.revision(state.path("video").path("geometry_revision"));
            if(geometry!=null && geometryRevision!=null && !geometry.equals(geometryRevision))return true;
            var now=PtzPose.of(state);
            if(now==null || ptzRevision==null || !now.settled())return false;
            if(now.commanded())return !ptzRevision.equals(now.revision());
            JsonNode stored=storedPose==null ? null:json.readTree(storedPose.toString());
            return !PtzPose.same(PtzPose.saved(ptzRevision,stored,geometryRevision),now,lhc.settings.poseTolerance());
        } catch(RuntimeException | java.io.IOException e) { return false; }
    }

    @GetMapping
    public Map<String,Object> export(@PathVariable UUID job,@PathVariable UUID id,HttpServletRequest request) {
        TrackingController.Scene scene;
        // The owner check comes first (404); a newest room version that is not ready yet only means this camera's pose is stale.
        try { scene=tracking.scene(job,(String)request.getAttribute("roomOwner"),null,false); }
        catch(ResponseStatusException e) { if(e.getStatusCode()!=HttpStatus.CONFLICT)throw e;scene=null; }
        var camera=tracking.camera(job,id,false);
        JsonNode geometry;
        try { geometry=camera.get("geometry")==null ? null:json.readTree(camera.get("geometry").toString()); }
        catch(java.io.IOException e) { throw new IllegalStateException("Invalid saved camera geometry",e); }
        var updated=(Timestamp)camera.get("updated_at");
        // The frame the newest applied automatic alignment of this camera was solved from; older rows have none recorded.
        String frame=null;
        if(geometry!=null && "sfm".equals(geometry.path("source").asText()))
            frame=db.queryForList("SELECT frame_id FROM room_camera_alignments WHERE job_id=? AND applied_camera_id=? AND state='APPLIED' ORDER BY updated_at DESC LIMIT 1",job,id)
                    .stream().findFirst().map(row -> (String)row.get("frame_id")).orElse(null);
        if(frame==null && geometry!=null && geometry.path("frameId").isTextual())frame=geometry.path("frameId").asText();
        Instant localized=updated.toInstant();
        if(geometry!=null && geometry.path("localizedAt").isTextual())
            try { localized=Instant.parse(geometry.path("localizedAt").asText()); } catch(java.time.format.DateTimeParseException ignored) { /* Keep the row time. */ }
        int cameraVersion=((Number)camera.get("scene_version")).intValue();
        // A camera saved from an LHC camera is published under its LHC ids and revisions. Located for another LHC room than the one linked
        // now (relinked), its pose no longer applies: stale.
        String roomId="local:"+job,cameraId="local:"+id,geometryRevision=camera.get("image_width")+"x"+camera.get("image_height"),ptz=null;
        int latest=scene==null ? -1:scene.version();
        if(camera.get("lhc_camera_id")!=null) {
            roomId=(String)camera.get("lhc_room_id");cameraId=(String)camera.get("lhc_camera_id");
            if(camera.get("geometry_revision")!=null)geometryRevision=(String)camera.get("geometry_revision");
            ptz=(String)camera.get("ptz_state_revision");
            var link=db.queryForList("SELECT lhc_room_id FROM room_lhc_links WHERE job_id=?",job);
            if(link.isEmpty() || !Objects.equals(roomId,link.getFirst().get("lhc_room_id")))latest=-1;
            else if(latest==cameraVersion && geometry!=null && movedSince(roomId,cameraId,(String)camera.get("geometry_revision"),ptz,camera.get("ptz_pose")))latest=-1;
        }
        return LocalizationExport.result(roomId,cameraId,job,cameraVersion,latest,
                geometryRevision,ptz,(UUID)camera.get("revision"),geometry,scene==null ? 0:scene.navigation().floorY(),frame,localized);
    }
}
