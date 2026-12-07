package room;

import com.fasterxml.jackson.databind.JsonNode;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.web.bind.annotation.*;
import javax.imageio.*;
import java.awt.RenderingHints;
import java.awt.image.BufferedImage;
import java.io.*;
import java.time.Instant;
import java.util.*;

/**
 * Automatic location of an LHC camera from server-side snapshots. Before the newest frame is queued for the localizer (same path as a
 * browser upload, source "lhc") the camera must be shown to stand still: /state, two snapshots at least {@code room.lhc.locate-gap-ms}
 * apart, /state again. Both frames must be distinct and fresh (capture time vs LHC server time), carry the image geometry of /state, and a
 * measured PTZ camera must report moving=false with one state revision throughout and telemetry observed around the frames' time. A
 * commanded PTZ camera is proven still by {@link LhcClient#verifyCommanded} (settle time + image check). Gate failures are coded
 * CAMERA_MOVING / FRAME_STALE / GEOMETRY_UNKNOWN (409); LHC outages pass through as 503 CAMERA_OFFLINE / SOURCE_TIMEOUT / FRAME_STALE.
 * Without a localizer on this server ({@code room.localizer.enabled=false}) it answers 409 LOCALIZER_UNAVAILABLE before touching LHC.
 */
@RestController
public class LhcAlignmentController {
    @org.springframework.beans.factory.annotation.Value("${room.localizer.enabled:true}") boolean localizerEnabled=true;
    private static final int MAX_SIDE=1280,MAX_FUTURE_MS=1000;
    private final JdbcTemplate db;
    private final LhcClient lhc;
    private final AlignmentController alignments;
    private final TrackingController tracking;
    public record Request(String lhcCameraId,String name,UUID cameraId,Integer sceneVersion) {}
    record Confirmed(LhcClient.Snapshot frame,String geometryRevision,String ptzStateRevision,List<Map<String,Object>> frames) {}

    public LhcAlignmentController(JdbcTemplate db,LhcClient lhc,AlignmentController alignments,TrackingController tracking) {
        this.db=db;this.lhc=lhc;this.alignments=alignments;this.tracking=tracking;
    }
    static String text(JsonNode node) { return node!=null && node.isTextual() && !node.asText().isBlank() ? node.asText():null; }
    private static ApiErrors.Coded moving(String message) { return new ApiErrors.Coded(HttpStatus.CONFLICT,"CAMERA_MOVING",message,true); }
    private static ApiErrors.Coded stale(String message) { return new ApiErrors.Coded(HttpStatus.CONFLICT,"FRAME_STALE",message,true); }
    static ApiErrors.Coded localizerUnavailable() {
        return new ApiErrors.Coded(HttpStatus.CONFLICT,"LOCALIZER_UNAVAILABLE","Automatic camera location is not available on this server. Match four floor points instead.",false);
    }
    /**
     * PTZ pose of a camera state: null for a fixed camera; a measured one must report moving=false (still for at least a second) with a
     * revision and observed_at; a commanded one (where LHC sent it, moving always null) only its revision and is proven still separately
     * ({@link LhcClient#verifyCommanded}). Unknown telemetry never counts.
     */
    record Ptz(String revision,boolean commanded,long observedAt) {}
    static Ptz ptz(JsonNode state) {
        if(!"ptz".equals(state.path("kind").asText()))return null;
        var ptz=state.path("ptz");String revision=LhcClient.revision(ptz.path("state_revision")),source=ptz.path("source").asText();
        if("commanded".equals(source) && revision!=null)return new Ptz(revision,true,Long.MIN_VALUE);
        long observed=time(text(ptz.path("observed_at")));
        if(!ptz.path("moving").isBoolean() || !"measured".equals(source) || revision==null || observed==Long.MIN_VALUE)
            throw moving("PTZ state unknown; verification required. The LHC camera must report measured pan/tilt/zoom telemetry.");
        if(ptz.path("moving").asBoolean())throw moving("The PTZ camera is moving. Locate it once it has stopped.");
        return new Ptz(revision,false,observed);
    }
    private static long time(String value) {
        try { return value==null ? Long.MIN_VALUE:Instant.parse(value).toEpochMilli(); } catch(java.time.format.DateTimeParseException e) { return Long.MIN_VALUE; }
    }

    Confirmed confirm(String room,String camera) {
        long before=System.currentTimeMillis();var first=lhc.state(room,camera);long after=System.currentTimeMillis();
        long server=time(text(first.path("server_time"))),skew=server==Long.MIN_VALUE ? 0:server-(before+after)/2;
        String status=first.path("status").asText();
        if("offline".equals(status) || "unknown".equals(status))throw new ApiErrors.Coded(HttpStatus.SERVICE_UNAVAILABLE,"CAMERA_OFFLINE","The LHC camera is offline. Retry when it is online.",true);
        if(!first.path("capabilities").path("snapshot").asBoolean(false))throw new ApiErrors.Coded(HttpStatus.CONFLICT,"SNAPSHOT_UNSUPPORTED","This LHC camera does not offer snapshots.",false);
        String geometry=LhcClient.revision(first.path("video").path("geometry_revision"));
        // No current geometry: one snapshot surfaces LHC's own reason (SOURCE_TIMEOUT, FRAME_STALE, CAMERA_OFFLINE); frames without it
        // (zoom unknown, e.g. a PTZ camera nobody has sent anywhere yet) must not be measured.
        if(geometry==null)lhc.snapshot(room,camera,true);
        if(geometry==null)throw new ApiErrors.Coded(HttpStatus.CONFLICT,"GEOMETRY_UNKNOWN","LHC does not know this camera's current image geometry (resolution or zoom), so its frames cannot be measured. Retry later.",true);
        var pose=ptz(first);String ptz=pose==null ? null:pose.revision();
        List<LhcClient.Snapshot> snapshots;
        if(pose!=null && pose.commanded())snapshots=lhc.verifyCommanded(room,camera,ptz);
        else {
            var one=lhc.snapshot(room,camera,true);
            LhcClient.pause(one.receivedAt()+lhc.settings.locateGapMs()-System.currentTimeMillis());
            snapshots=List.of(one,lhc.snapshot(room,camera,true));
        }
        var last=lhc.state(room,camera);
        // Measured telemetry must describe the frames: moving=false means still for the second before observed_at, so the state before
        // covers the first frame and a state observed after the last frame closes the window (LHC refreshes /state every 0.5 s).
        for(int attempt=0;pose!=null && !pose.commanded() && attempt<3;attempt++) {
            var now=ptz(last);long lastFrame=time(snapshots.get(1).capturedAt());
            if(now==null || now.commanded() || lastFrame==Long.MIN_VALUE || now.observedAt()>=lastFrame)break;
            LhcClient.pause(600);last=lhc.state(room,camera);
        }
        if(!Objects.equals(geometry,LhcClient.revision(last.path("video").path("geometry_revision"))))throw moving("The LHC camera's image geometry changed while it was being located.");
        var end=ptz(last);
        if(!Objects.equals(ptz,end==null ? null:end.revision()) || pose!=null && end!=null && pose.commanded()!=end.commanded())throw moving("The PTZ camera moved while it was being located.");
        if(pose!=null && !pose.commanded()) {
            long firstFrame=time(snapshots.get(0).capturedAt()),lastFrame=time(snapshots.get(1).capturedAt());
            if(firstFrame!=Long.MIN_VALUE && pose.observedAt()-1000>firstFrame || lastFrame!=Long.MIN_VALUE && end.observedAt()<lastFrame)
                throw moving("The PTZ camera's telemetry does not cover the frames' time; locate it again.");
        }
        var frames=new ArrayList<Map<String,Object>>();
        for(var s:snapshots) {
            long captured=time(s.capturedAt());
            if(s.frameId()==null || captured==Long.MIN_VALUE)throw stale("The LHC snapshot has no frame id or capture time, so its freshness cannot be proven.");
            long age=s.receivedAt()+skew-captured;
            if(age>lhc.freshnessMs || age<-MAX_FUTURE_MS)throw stale("The LHC frame is "+(age>0 ? age+" ms old":"timestamped in the future")+"; at most "+lhc.freshnessMs+" ms is accepted.");
            if(!geometry.equals(s.geometryRevision()))throw moving("The snapshot's image geometry differs from the camera state; the camera changed.");
            if(ptz!=null && s.ptzStateRevision()!=null && !ptz.equals(s.ptzStateRevision()))throw moving("The PTZ camera moved between snapshots.");
            var f=new LinkedHashMap<String,Object>();f.put("frameId",s.frameId());f.put("capturedAt",s.capturedAt());f.put("timestampSource",s.timestampSource());f.put("ageMs",age);
            frames.add(f);
        }
        if(snapshots.get(0).frameId().equals(snapshots.get(1).frameId()))throw stale("The LHC camera delivered the same frame twice; its video is not advancing.");
        return new Confirmed(snapshots.get(1),geometry,ptz,frames);
    }
    /** Full frame for the localizer: at most 1280 px per side and 2 MiB, aspect kept. Returns {jpeg, width, height} of the original. */
    static Object[] fit(byte[] jpeg) {
        BufferedImage image;
        try { image=ImageIO.read(new ByteArrayInputStream(jpeg)); } catch(IOException e) { image=null; }
        if(image==null || image.getWidth()<32 || image.getHeight()<32 || image.getWidth()>4096 || image.getHeight()>4096)
            throw new ApiErrors.Coded(HttpStatus.BAD_GATEWAY,"INVALID_FRAME","The LHC snapshot could not be decoded or has an unsupported size.",false);
        int width=image.getWidth(),height=image.getHeight();
        if(Math.max(width,height)<=MAX_SIDE && jpeg.length<=2*1024*1024)return new Object[]{jpeg,width,height};
        double scale=Math.min(1,(double)MAX_SIDE/Math.max(width,height));
        int w=Math.max(32,(int)Math.round(width*scale)),h=Math.max(32,(int)Math.round(height*scale));
        var scaled=new BufferedImage(w,h,BufferedImage.TYPE_INT_RGB);var g=scaled.createGraphics();
        g.setRenderingHint(RenderingHints.KEY_INTERPOLATION,RenderingHints.VALUE_INTERPOLATION_BILINEAR);g.drawImage(image,0,0,w,h,null);g.dispose();
        var writer=ImageIO.getImageWritersByFormatName("jpeg").next();var out=new ByteArrayOutputStream();
        try(var stream=ImageIO.createImageOutputStream(out)) {
            var param=writer.getDefaultWriteParam();param.setCompressionMode(ImageWriteParam.MODE_EXPLICIT);param.setCompressionQuality(0.9f);
            writer.setOutput(stream);writer.write(null,new IIOImage(scaled,null,null),param);
        } catch(IOException e) { throw new IllegalStateException(e); }
        finally { writer.dispose(); }
        return new Object[]{out.toByteArray(),width,height};
    }

    @PostMapping("/v1/rooms/jobs/{job}/tracking/alignments/lhc")
    public Map<String,Object> locate(@PathVariable UUID job,@RequestBody Request body,HttpServletRequest request) {
        lhc.requireAccount(request);String owner=(String)request.getAttribute("roomOwner");
        if(!localizerEnabled)throw localizerUnavailable();
        if(body==null)throw new IllegalArgumentException("Supply the LHC camera id and a camera name.");
        String camera=LhcClient.camera(body.lhcCameraId());
        String name=body.name()==null ? camera:body.name().trim();
        if(name.isEmpty() || name.length()>100)throw new IllegalArgumentException("Give this camera a name of 1 to 100 characters.");
        var scene=tracking.scene(job,owner,body.sceneVersion(),false);
        String room=LhcController.linkedRoom(db,job);
        if("splat".equals(db.queryForObject("SELECT kind FROM room_jobs WHERE id=?",String.class,job)))
            throw new ApiErrors.Coded(HttpStatus.CONFLICT,"MAP_UNAVAILABLE","This room was imported as a PLY file, so the camera cannot be located automatically. Match four floor points instead.",false);
        UUID cameraId=body.cameraId();
        // A saved LHC camera is (LHC room, LHC camera): one of a previously linked LHC room is another camera.
        var saved=db.queryForList("SELECT id FROM room_tracking_cameras WHERE job_id=? AND lhc_room_id=? AND lhc_camera_id=?",job,room,camera).stream().map(r -> (UUID)r.get("id")).findFirst();
        if(cameraId==null)cameraId=saved.orElse(null);
        else {
            var row=tracking.camera(job,cameraId,false);String linked=(String)row.get("lhc_camera_id");
            if(linked!=null && !(linked.equals(camera) && room.equals(row.get("lhc_room_id"))) || linked==null && saved.isPresent() && !saved.get().equals(cameraId))
                throw new ApiErrors.Coded(HttpStatus.CONFLICT,"LHC_CAMERA_SAVED","This LHC camera is saved as another camera of this room. Locate that camera instead.",false);
        }
        var confirmed=confirm(room,camera);
        var fitted=fit(confirmed.frame().jpeg());
        String frameId=confirmed.frame().frameId().replaceAll("[^A-Za-z0-9:._-]","_");
        if(frameId.length()>128)frameId=frameId.substring(frameId.length()-128);
        var alignment=new AlignmentController.Request(name,cameraId,scene.version(),(Integer)fitted[1],(Integer)fitted[2],
                "data:image/jpeg;base64,"+Base64.getEncoder().encodeToString((byte[])fitted[0]),frameId);
        var view=alignments.enqueue(job,owner,alignment,AlignmentController.jpeg(alignment),new AlignmentController.LhcFrame(room,camera,confirmed.geometryRevision(),confirmed.ptzStateRevision()));
        var lhcInfo=new LinkedHashMap<String,Object>();lhcInfo.put("roomId",room);lhcInfo.put("cameraId",camera);lhcInfo.put("geometryRevision",confirmed.geometryRevision());
        lhcInfo.put("ptzStateRevision",confirmed.ptzStateRevision());lhcInfo.put("frames",confirmed.frames());
        var out=new LinkedHashMap<>(view);out.put("lhc",lhcInfo);
        return out;
    }
}
