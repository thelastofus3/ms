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
 * endpoint answers 404 LHC_NOT_CONFIGURED while the server has no LHC base URL/token file. Login is enforced by the JWT filter.
 */
@RestController
public class LhcController {
    private final JdbcTemplate db;
    private final LhcClient lhc;
    public record LinkRequest(String lhcRoomId) {}
    public record StreamRequest(String preferred_transport) {}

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

    @GetMapping("/v1/rooms/lhc/rooms")
    public JsonNode rooms() { return lhc.rooms(); }
    @GetMapping("/v1/rooms/lhc/rooms/{room}/cameras")
    public JsonNode cameras(@PathVariable String room,@RequestParam(required=false) String status) {
        lhc.requireConfigured();
        if(status!=null && !status.equals("online"))throw new IllegalArgumentException("The only camera filter is status=online.");
        return lhc.cameras(room,status!=null);
    }
    @GetMapping("/v1/rooms/lhc/rooms/{room}/cameras/{camera}")
    public JsonNode camera(@PathVariable String room,@PathVariable String camera) { return lhc.camera(room,camera); }
    @GetMapping("/v1/rooms/lhc/rooms/{room}/cameras/{camera}/state")
    public JsonNode state(@PathVariable String room,@PathVariable String camera) { return lhc.state(room,camera); }
    @GetMapping("/v1/rooms/lhc/rooms/{room}/cameras/{camera}/snapshot")
    public ResponseEntity<byte[]> snapshot(@PathVariable String room,@PathVariable String camera) {
        var frame=lhc.snapshot(room,camera,false);var headers=new HttpHeaders();
        headers.setContentType(MediaType.IMAGE_JPEG);headers.setCacheControl(CacheControl.noStore());
        if(frame.frameId()!=null)headers.set("X-Frame-Id",frame.frameId());
        if(frame.capturedAt()!=null)headers.set("X-Capture-Timestamp",frame.capturedAt());
        if(frame.timestampSource()!=null)headers.set("X-Timestamp-Source",frame.timestampSource());
        if(frame.geometryRevision()!=null)headers.set("X-Geometry-Revision",frame.geometryRevision());
        if(frame.ptzStateRevision()!=null)headers.set("X-PTZ-State-Revision",frame.ptzStateRevision());
        return new ResponseEntity<>(frame.jpeg(),headers,HttpStatus.OK);
    }
    /** Lifecycle of LHC stream sessions; v1 LHC answers 409 STREAM_UNSUPPORTED (snapshots only) and DELETE 404. */
    @PostMapping("/v1/rooms/lhc/rooms/{room}/cameras/{camera}/stream-session")
    public JsonNode createStream(@PathVariable String room,@PathVariable String camera,@RequestBody(required=false) StreamRequest body) {
        lhc.requireConfigured();
        if(body!=null && body.preferred_transport()!=null && !"webrtc".equals(body.preferred_transport()))throw new IllegalArgumentException("The only stream transport is webrtc.");
        return lhc.createStream(room,camera);
    }
    @DeleteMapping("/v1/rooms/lhc/rooms/{room}/cameras/{camera}/stream-session/{session}")
    public Map<String,Object> closeStream(@PathVariable String room,@PathVariable String camera,@PathVariable String session) {
        lhc.closeStream(room,camera,session);return Map.of("closed",true);
    }

    @GetMapping("/v1/rooms/jobs/{job}/lhc-link")
    public Map<String,Object> getLink(@PathVariable UUID job,HttpServletRequest request) {
        lhc.requireConfigured();ownedJob(job,request);var out=link(job);
        if(out.get("lhcRoomId")==null)throw new ApiErrors.Coded(HttpStatus.NOT_FOUND,"LHC_NOT_LINKED","This room is not linked to an LHC room.",false);
        return out;
    }
    /** Links the room to an LHC room the server's token can see; relinking replaces it (saved LHC cameras then need locating again). */
    @PutMapping("/v1/rooms/jobs/{job}/lhc-link")
    public Map<String,Object> putLink(@PathVariable UUID job,@RequestBody LinkRequest body,HttpServletRequest request) {
        lhc.requireConfigured();ownedJob(job,request);
        String room=LhcClient.room(body==null ? null:body.lhcRoomId());
        lhc.cameras(room,false);
        if(db.update("UPDATE room_lhc_links SET lhc_room_id=?,updated_at=now() WHERE job_id=?",room,job)==0)
            db.update("INSERT INTO room_lhc_links(job_id,lhc_room_id) VALUES(?,?)",job,room);
        return link(job);
    }
    @DeleteMapping("/v1/rooms/jobs/{job}/lhc-link")
    public Map<String,Object> deleteLink(@PathVariable UUID job,HttpServletRequest request) {
        lhc.requireConfigured();ownedJob(job,request);
        db.update("DELETE FROM room_lhc_links WHERE job_id=?",job);
        return link(job);
    }
}
