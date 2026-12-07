package room;

import com.fasterxml.jackson.databind.JsonNode;
import java.time.Instant;
import java.util.*;

/**
 * PTZ pose of an LHC camera from its /state, and whether two poses are the same. LHC's measured telemetry is not a stable revision:
 * after about a minute without polling, /state reports {@code moving=null} with another {@code state_revision} for 1-3 s, then
 * {@code moving=false} and the original revision again, pan/tilt unchanged (seen on the real LHC, 2026-12-07). So two poses are the
 * same when their revisions are equal, or when both are measured and still ({@code moving=false}), pan and tilt differ by at most the
 * tolerance (LHC device units, {@code room.lhc.ptz-pose-tolerance}), zoom is equal (null equals null) and the image geometry is the
 * same. A pose that is moving or unknown ({@link #settled} false) is neither the same nor another one: callers hold positions and wait.
 */
record PtzPose(String revision,String source,Boolean moving,Double pan,Double tilt,Double zoom,long observedAt,String geometryRevision) {
    boolean measured() { return "measured".equals(source); }
    boolean commanded() { return "commanded".equals(source); }
    /** Measured and reported still for the last second, or commanded with a revision (proven still separately). */
    boolean settled() { return measured() && Boolean.FALSE.equals(moving) && revision!=null && observedAt!=Long.MIN_VALUE || commanded() && revision!=null; }

    /** Pose of a /state answer; null for a camera without PTZ. Never throws: unknown parts stay null. */
    static PtzPose of(JsonNode state) {
        if(state==null || !"ptz".equals(state.path("kind").asText()))return null;
        var ptz=state.path("ptz");
        return new PtzPose(LhcClient.revision(ptz.path("state_revision")),ptz.path("source").asText("unknown"),ptz.path("moving").isBoolean() ? ptz.path("moving").asBoolean():null,
                number(ptz.path("pan")),number(ptz.path("tilt")),number(ptz.path("zoom")),time(ptz.path("observed_at")),LhcClient.revision(state.path("video").path("geometry_revision")));
    }
    /** A saved pose (revision + the stored {@code ptz_pose} {pan, tilt, zoom, source}); it was still when it was saved. */
    static PtzPose saved(String revision,JsonNode stored,String geometryRevision) {
        boolean known=stored!=null && stored.isObject();String source=known ? stored.path("source").asText("unknown"):null;
        return new PtzPose(revision,source,"measured".equals(source) ? Boolean.FALSE:null,known ? number(stored.path("pan")):null,known ? number(stored.path("tilt")):null,
                known ? number(stored.path("zoom")):null,0,geometryRevision);
    }
    /** What is stored with a camera or alignment ({@code ptz_pose} jsonb); null for a camera without PTZ. */
    static Map<String,Object> stored(PtzPose pose) {
        if(pose==null)return null;
        var out=new LinkedHashMap<String,Object>();out.put("pan",pose.pan());out.put("tilt",pose.tilt());out.put("zoom",pose.zoom());out.put("source",pose.source());
        return out;
    }
    static boolean same(PtzPose a,PtzPose b,double tolerance) {
        if(a==null || b==null)return a==b;
        if(a.revision()!=null && a.revision().equals(b.revision()))return true;
        return a.measured() && b.measured() && Boolean.FALSE.equals(a.moving()) && Boolean.FALSE.equals(b.moving()) && a.pan()!=null && b.pan()!=null && a.tilt()!=null && b.tilt()!=null
                && Math.abs(a.pan()-b.pan())<=tolerance && Math.abs(a.tilt()-b.tilt())<=tolerance && Objects.equals(a.zoom(),b.zoom()) && Objects.equals(a.geometryRevision(),b.geometryRevision());
    }
    private static Double number(JsonNode node) { return node!=null && node.isNumber() && Double.isFinite(node.asDouble()) ? node.asDouble():null; }
    private static long time(JsonNode node) {
        try { return node!=null && node.isTextual() ? Instant.parse(node.asText()).toEpochMilli():Long.MIN_VALUE; } catch(java.time.format.DateTimeParseException e) { return Long.MIN_VALUE; }
    }
}
