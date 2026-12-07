package room;

import com.fasterxml.jackson.databind.JsonNode;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.http.*;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import java.sql.Timestamp;
import java.util.*;

/**
 * Server-side proxy of the LHC Digital Twin API (the token must never reach the browser) and the link of a room job to an LHC room.
 * Proxy bodies are the LHC contract JSON unchanged (snake_case, schema_version 1); failures are {message,code,retryable}. Every
 * endpoint answers 404 LHC_NOT_CONFIGURED while the server has no LHC base URL/token file. Login is enforced by the JWT filter; LHC access
 * (admin or room.lhc.accounts) by {@link LhcClient#requireAccount}.
 */
@RestController
public class LhcController {
    private final JdbcTemplate db;
    private final LhcClient lhc;
    public record LinkRequest(String lhcRoomId) {}
    public record StreamRequest(String preferred_transport) {}
    @org.springframework.beans.factory.annotation.Value("${room.localizer.enabled:true}") boolean localizerEnabled=true;
    @org.springframework.beans.factory.annotation.Value("${room.localizer.heartbeat:none}") String localizerHeartbeat="none";

    public LhcController(JdbcTemplate db,LhcClient lhc) { this.db=db;this.lhc=lhc; }

    static String linkedRoom(JdbcTemplate db,UUID job) {
        var rows=db.queryForList("SELECT lhc_room_id FROM room_lhc_links WHERE job_id=?",job);
        if(rows.isEmpty())throw new ApiErrors.Coded(HttpStatus.CONFLICT,"LHC_NOT_LINKED","Link this room to an LHC room first.",false);
        return (String)rows.getFirst().get("lhc_room_id");
    }
    private void ownedJob(UUID job,HttpServletRequest request) {
        if(db.queryForList("SELECT id FROM room_jobs WHERE id=? AND owner=?",job,request.getAttribute("roomOwner")).isEmpty())
            throw new ResponseStatusException(HttpStatus.NOT_FOUND,"Room resource not found");
    }
    private Map<String,Object> link(UUID job) {
        var rows=db.queryForList("SELECT lhc_room_id,updated_at FROM room_lhc_links WHERE job_id=?",job);
        var out=new LinkedHashMap<String,Object>();out.put("jobId",job);
        out.put("lhcRoomId",rows.isEmpty() ? null:rows.getFirst().get("lhc_room_id"));
        out.put("linkedAt",rows.isEmpty() ? null:((Timestamp)rows.getFirst().get("updated_at")).toInstant().toString());
        return out;
    }

    /**
     * LHC access of this account for one LHC room: administrators see every room the server's token sees; allowed non-admin accounts
     * ({@code room.lhc.accounts}) only LHC rooms linked to one of their own room jobs.
     */
    private String room(String room,HttpServletRequest request) {
        lhc.requireAccount(request);LhcClient.room(room);
        if(!LhcClient.admin(request) && db.queryForList("SELECT 1 FROM room_lhc_links l JOIN room_jobs j ON j.id=l.job_id WHERE l.lhc_room_id=? AND j.owner=?",room,request.getAttribute("roomOwner")).isEmpty())
            throw new ApiErrors.Coded(HttpStatus.FORBIDDEN,"LHC_FORBIDDEN_ACCOUNT","Link one of your rooms to this LHC room first.",false);
        return room;
    }

    /**
     * Whether this server locates cameras automatically (a localizer runs: enabled and, with room.localizer.heartbeat=db, its heartbeat is
     * fresh); without one the web offers floor points only. Any account.
     */
    @GetMapping("/v1/rooms/tracking/config")
    public Map<String,Object> trackingConfig() { return Map.of("localizerEnabled",LhcAlignmentController.localizerAvailable(db,localizerEnabled,localizerHeartbeat)); }
    /**
     * Rates the browser polls the snapshot proxy at (the server's per-camera spacing, the tracking rate in frames per second) and the pan/tilt
     * tolerance of one measured PTZ pose (device units), which the web uses to tell LHC's telemetry jitter from a moved camera.
     */
    @GetMapping("/v1/rooms/lhc/config")
    public Map<String,Object> config(HttpServletRequest request) {
        lhc.requireAccount(request);
        return Map.of("snapshotIntervalMs",lhc.settings.snapshotIntervalMs(),"trackingFps",lhc.settings.trackingFps(),
                "localizerEnabled",LhcAlignmentController.localizerAvailable(db,localizerEnabled,localizerHeartbeat),"ptzPoseTolerance",lhc.settings.poseTolerance());
    }
    @GetMapping("/v1/rooms/lhc/rooms")
    public JsonNode rooms(HttpServletRequest request) { lhc.requireAccount(request);return lhc.rooms(); }
    @GetMapping("/v1/rooms/lhc/rooms/{room}/cameras")
    public JsonNode cameras(@PathVariable String room,@RequestParam(required=false) String status,HttpServletRequest request) {
        room(room,request);
        if(status!=null && !status.equals("online"))throw new IllegalArgumentException("The only camera filter is status=online.");
        return lhc.cameras(room,status!=null);
    }
    @GetMapping("/v1/rooms/lhc/rooms/{room}/cameras/{camera}")
    public JsonNode camera(@PathVariable String room,@PathVariable String camera,HttpServletRequest request) { return lhc.camera(room(room,request),camera); }
    @GetMapping("/v1/rooms/lhc/rooms/{room}/cameras/{camera}/state")
    public JsonNode state(@PathVariable String room,@PathVariable String camera,HttpServletRequest request) { return lhc.state(room(room,request),camera,false); }
    @GetMapping("/v1/rooms/lhc/rooms/{room}/cameras/{camera}/snapshot")
    public ResponseEntity<byte[]> snapshot(@PathVariable String room,@PathVariable String camera,HttpServletRequest request) {
        var frame=lhc.snapshot(room(room,request),camera,false);var headers=new HttpHeaders();
        headers.setContentType(MediaType.IMAGE_JPEG);headers.setCacheControl(CacheControl.noStore());
        if(frame.frameId()!=null)headers.set("X-Frame-Id",frame.frameId());
        if(frame.capturedAt()!=null)headers.set("X-Capture-Timestamp",frame.capturedAt());
        // Age of the frame when this proxy answers (LHC capture/ingest time vs this server's clock), for the browser's diagnostics.
        try { if(frame.capturedAt()!=null)headers.set("X-Frame-Age-Ms",Long.toString(System.currentTimeMillis()-java.time.Instant.parse(frame.capturedAt()).toEpochMilli())); }
        catch(java.time.format.DateTimeParseException ignored) { /* No age without a parseable capture time. */ }
        if(frame.timestampSource()!=null)headers.set("X-Timestamp-Source",frame.timestampSource());
        if(frame.geometryRevision()!=null)headers.set("X-Geometry-Revision",frame.geometryRevision());
        if(frame.ptzStateRevision()!=null)headers.set("X-PTZ-State-Revision",frame.ptzStateRevision());
        return new ResponseEntity<>(frame.jpeg(),headers,HttpStatus.OK);
    }
    /** Lifecycle of LHC stream sessions; v1 LHC answers 409 STREAM_UNSUPPORTED (snapshots only) and DELETE 404. */
    @PostMapping("/v1/rooms/lhc/rooms/{room}/cameras/{camera}/stream-session")
    public JsonNode createStream(@PathVariable String room,@PathVariable String camera,@RequestBody(required=false) StreamRequest body,HttpServletRequest request) {
        room(room,request);
        if(body!=null && body.preferred_transport()!=null && !"webrtc".equals(body.preferred_transport()))throw new IllegalArgumentException("The only stream transport is webrtc.");
        return lhc.createStream(room,camera);
    }
    @DeleteMapping("/v1/rooms/lhc/rooms/{room}/cameras/{camera}/stream-session/{session}")
    public Map<String,Object> closeStream(@PathVariable String room,@PathVariable String camera,@PathVariable String session,HttpServletRequest request) {
        lhc.closeStream(room(room,request),camera,session);return Map.of("closed",true);
    }

    @GetMapping("/v1/rooms/jobs/{job}/lhc-link")
    public Map<String,Object> getLink(@PathVariable UUID job,HttpServletRequest request) {
        lhc.requireAccount(request);ownedJob(job,request);var out=link(job);
        if(out.get("lhcRoomId")==null)throw new ApiErrors.Coded(HttpStatus.NOT_FOUND,"LHC_NOT_LINKED","This room is not linked to an LHC room.",false);
        return out;
    }
    /**
     * Links the room to an LHC room the server's token can see. Relinking replaces it: saved cameras of the previous LHC room stay, but no
     * longer match (they are stored with their LHC room id, the web does not offer them and their export is stale) until linked back.
     */
    @PutMapping("/v1/rooms/jobs/{job}/lhc-link")
    public Map<String,Object> putLink(@PathVariable UUID job,@RequestBody LinkRequest body,HttpServletRequest request) {
        lhc.requireAccount(request);ownedJob(job,request);
        String room=LhcClient.room(body==null ? null:body.lhcRoomId());
        lhc.cameras(room,false);
        if(db.update("UPDATE room_lhc_links SET lhc_room_id=?,updated_at=now() WHERE job_id=?",room,job)==0)
            db.update("INSERT INTO room_lhc_links(job_id,lhc_room_id) VALUES(?,?)",job,room);
        return link(job);
    }
    @DeleteMapping("/v1/rooms/jobs/{job}/lhc-link")
    public Map<String,Object> deleteLink(@PathVariable UUID job,HttpServletRequest request) {
        lhc.requireAccount(request);ownedJob(job,request);
        db.update("DELETE FROM room_lhc_links WHERE job_id=?",job);
        return link(job);
    }
}
