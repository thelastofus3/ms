package room;

import com.fasterxml.jackson.databind.*;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.web.bind.annotation.*;
import java.sql.Timestamp;
import java.util.*;

/** Read-only export of a saved camera's pose in the LHC Digital Twin contract v1 format (see {@link LocalizationExport}). */
@RestController
@RequestMapping("/v1/rooms/jobs/{job}/tracking/cameras/{id}/localization")
public class LocalizationExportController {
    private final JdbcTemplate db;
    private final ObjectMapper json;
    private final TrackingController tracking;

    public LocalizationExportController(JdbcTemplate db,ObjectMapper json,TrackingController tracking) { this.db=db;this.json=json;this.tracking=tracking; }

    @GetMapping
    public Map<String,Object> export(@PathVariable UUID job,@PathVariable UUID id,HttpServletRequest request) {
        var scene=tracking.scene(job,(String)request.getAttribute("roomOwner"),null,false);var camera=tracking.camera(job,id,false);
        JsonNode geometry;
        try { geometry=camera.get("geometry")==null ? null:json.readTree(camera.get("geometry").toString()); }
        catch(java.io.IOException e) { throw new IllegalStateException("Invalid saved camera geometry",e); }
        var updated=(Timestamp)camera.get("updated_at");
        // The automatic alignment that produced this pose was applied in the same transaction that wrote the camera row (same now()).
        String frame=geometry!=null && geometry.path("frameId").isTextual() ? geometry.path("frameId").asText():null;
        if(frame==null && geometry!=null && "sfm".equals(geometry.path("source").asText()))
            frame=db.queryForList("SELECT id FROM room_camera_alignments WHERE job_id=? AND applied_camera_id=? AND state='APPLIED' AND updated_at=? ORDER BY created_at DESC LIMIT 1",job,id,updated)
                    .stream().findFirst().map(row -> "alignment:"+row.get("id")).orElse(null);
        return LocalizationExport.result("local:"+job,"local:"+id,job,((Number)camera.get("scene_version")).intValue(),scene.version(),
                camera.get("image_width")+"x"+camera.get("image_height"),(UUID)camera.get("revision"),geometry,scene.navigation().floorY(),frame,updated.toInstant());
    }
}
