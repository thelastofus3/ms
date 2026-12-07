package room;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import javax.imageio.ImageIO;
import java.io.ByteArrayInputStream;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.time.Instant;
import java.util.*;

import static org.junit.jupiter.api.Assertions.*;

class LhcTestServerTest {
    static final ObjectMapper JSON=new ObjectMapper();
    static final Set<String> CAMERA_FIELDS=Set.of("room_id","camera_id","name","kind","source_type","status","last_frame_at","capabilities","video","ptz","intrinsics");
    static final Set<String> PTZ_FIELDS=Set.of("moving","pan","tilt","zoom","units","observed_at","state_revision","source");
    final HttpClient http=HttpClient.newHttpClient();
    LhcTestServer lhc;String demo;

    @BeforeEach void start() { lhc=new LhcTestServer();demo=lhc.demoToken(); }
    @AfterEach void stop() { lhc.close(); }

    HttpResponse<byte[]> call(String method,String path,String token,String contentType,String body) throws Exception {
        var request=HttpRequest.newBuilder(URI.create(lhc.baseUrl()+path)).timeout(Duration.ofSeconds(5))
                .method(method,body==null ? HttpRequest.BodyPublishers.noBody():HttpRequest.BodyPublishers.ofString(body));
        if(token!=null) request.header("Authorization","Bearer "+token);
        if(contentType!=null) request.header("Content-Type",contentType);
        return http.send(request.build(),HttpResponse.BodyHandlers.ofByteArray());
    }
    HttpResponse<byte[]> get(String path,String token) throws Exception { return call("GET",path,token,null,null); }
    static JsonNode json(HttpResponse<byte[]> r) throws Exception { return JSON.readTree(r.body()); }
    static void assertError(HttpResponse<byte[]> r,int status,String code) throws Exception {
        assertEquals(status,r.statusCode(),()->new String(r.body()));
        assertEquals("no-store",r.headers().firstValue("Cache-Control").orElse(null));
        JsonNode body=json(r);
        assertEquals(1,body.get("schema_version").asInt());
        JsonNode error=body.get("error");
        assertEquals(Set.of("code","message","retryable","request_id"),fields(error));
        assertEquals(code,error.get("code").asText());
        assertEquals(status==429||status==503||status==504,error.get("retryable").asBoolean());
        assertFalse(error.get("request_id").asText().isBlank());
    }
    static Set<String> fields(JsonNode node) { var out=new HashSet<String>();node.fieldNames().forEachRemaining(out::add);return out; }

    @Test void listsRoomsAndCamerasWithTheContractShape() throws Exception {
        var rooms=get("/rooms",demo);
        assertEquals(200,rooms.statusCode());
        assertEquals("no-store",rooms.headers().firstValue("Cache-Control").orElse(null));
        JsonNode body=json(rooms);
        assertEquals(1,body.get("schema_version").asInt());
        assertEquals(List.of("room-1","room-2"),body.get("rooms").findValuesAsText("room_id"));
        JsonNode all=json(get("/rooms/room-1/cameras",demo)).get("cameras");
        assertEquals(2,all.size());
        for(JsonNode camera:all) {
            assertEquals(CAMERA_FIELDS,fields(camera));
            assertEquals(PTZ_FIELDS,fields(camera.get("ptz")));
            assertEquals(Set.of("width","height","fps","geometry_revision"),fields(camera.get("video")));
            assertFalse(camera.get("capabilities").get("stream").asBoolean());
            assertTrue(camera.get("intrinsics").isNull());
            assertEquals("device_native",camera.get("ptz").get("units").asText());
        }
        JsonNode outage=all.get(1);
        assertEquals("offline",outage.get("status").asText());
        assertTrue(outage.get("last_frame_at").isNull());assertTrue(outage.get("video").get("geometry_revision").isNull());
        assertEquals("unknown",outage.get("ptz").get("source").asText());assertTrue(outage.get("ptz").get("moving").isNull());
        JsonNode online=json(get("/rooms/room-1/cameras?status=online",demo)).get("cameras");
        assertEquals(List.of("cam-1"),online.findValuesAsText("camera_id"));
        assertEquals("ptz",online.get(0).get("kind").asText());
        assertEquals("measured",online.get(0).get("ptz").get("source").asText());
    }

    @Test void detailAndStateCarryServerTime() throws Exception {
        for(String path:List.of("/rooms/room-2/cameras/cam-3","/rooms/room-2/cameras/cam-3/state")) {
            var r=get(path,demo);
            assertEquals(200,r.statusCode());
            JsonNode state=json(r);
            var expected=new HashSet<>(CAMERA_FIELDS);expected.add("schema_version");expected.add("server_time");
            assertEquals(expected,fields(state));
            assertTrue(Math.abs(Duration.between(Instant.parse(state.get("server_time").asText()),Instant.now()).toSeconds())<5);
            assertEquals("usb",state.get("source_type").asText());
            assertEquals(320,state.get("video").get("width").asInt());
            assertTrue(state.get("video").get("fps").isNull());
        }
        assertEquals("degraded",json(get("/rooms/room-2/cameras/cam-4/state",demo)).get("status").asText());
    }

    @Test void snapshotIsAJpegWithFrameHeaders() throws Exception {
        var r=get("/rooms/room-1/cameras/cam-1/snapshot",demo);
        assertEquals(200,r.statusCode());
        var h=r.headers();
        assertEquals("image/jpeg",h.firstValue("Content-Type").orElse(null));
        assertEquals("no-store",h.firstValue("Cache-Control").orElse(null));
        assertEquals("ingest",h.firstValue("X-Timestamp-Source").orElse(null));
        assertEquals("mock-g0",h.firstValue("X-Geometry-Revision").orElse(null));
        assertEquals("mock-p0-0",h.firstValue("X-PTZ-State-Revision").orElse(null));
        assertTrue(Duration.between(Instant.parse(h.firstValue("X-Capture-Timestamp").orElseThrow()),Instant.now()).toMillis()<2000);
        var image=ImageIO.read(new ByteArrayInputStream(r.body()));
        assertEquals(320,image.getWidth());assertEquals(240,image.getHeight());
        String first=h.firstValue("X-Frame-Id").orElseThrow();
        lhc.snapshotInterval(Duration.ZERO);
        var fixed=get("/rooms/room-2/cameras/cam-3/snapshot",demo);
        assertEquals(200,fixed.statusCode());
        assertTrue(fixed.headers().firstValue("X-PTZ-State-Revision").isEmpty());
        assertNotEquals(first,get("/rooms/room-1/cameras/cam-1/snapshot",demo).headers().firstValue("X-Frame-Id").orElseThrow());
        lhc.ptzLinkedToFrame("cam-1",false);
        assertTrue(get("/rooms/room-1/cameras/cam-1/snapshot",demo).headers().firstValue("X-PTZ-State-Revision").isEmpty());
    }

    @Test void snapshotsOfOneCameraAreSpaced() throws Exception {
        lhc.snapshotInterval(Duration.ofSeconds(1));
        assertEquals(200,get("/rooms/room-1/cameras/cam-1/snapshot",demo).statusCode());
        assertError(get("/rooms/room-1/cameras/cam-1/snapshot",demo),429,"RATE_LIMITED");
        assertEquals(200,get("/rooms/room-2/cameras/cam-3/snapshot",demo).statusCode());
    }

    @Test void requestWindowLimit() throws Exception {
        lhc.requestLimit(2);
        assertEquals(200,get("/rooms",demo).statusCode());
        assertEquals(200,get("/rooms",demo).statusCode());
        assertError(get("/rooms",demo),429,"RATE_LIMITED");
        assertEquals(200,get("/rooms",lhc.grant("other",LhcTestServer.ALL_SCOPES)).statusCode(),"the window is per client");
    }

    @Test void authErrors() throws Exception {
        var missing=get("/rooms",null);
        assertError(missing,401,"UNAUTHORIZED");
        assertEquals("Bearer",missing.headers().firstValue("WWW-Authenticate").orElse(null));
        assertError(get("/rooms","not-a-token"),401,"UNAUTHORIZED");
        String limited=lhc.limitedToken();
        assertEquals(200,get("/rooms/room-1/cameras",limited).statusCode());
        assertError(get("/rooms/room-1/cameras/cam-1/snapshot",limited),403,"FORBIDDEN");
        String expired=lhc.demoToken();lhc.expire(expired);
        assertError(get("/rooms",expired),401,"UNAUTHORIZED");
        String revoked=lhc.demoToken();lhc.revoke(revoked);
        assertError(get("/rooms",revoked),401,"UNAUTHORIZED");
        assertTrue(lhc.requests().stream().noneMatch(r->r.query()!=null&&r.query().contains(demo)));
    }

    @Test void unboundUnknownAndMalformedResourcesAreUniform404() throws Exception {
        String one=lhc.grant("one",LhcTestServer.ALL_SCOPES,"cam-3");
        assertEquals(List.of("room-2"),json(get("/rooms",one)).get("rooms").findValuesAsText("room_id"));
        for(String path:List.of("/rooms/room-1/cameras","/rooms/room-1/cameras/cam-1","/rooms/room-1/cameras/cam-1/state","/rooms/room-1/cameras/cam-1/snapshot",
                "/rooms/room-2/cameras/cam-1","/rooms/room-9/cameras","/rooms/lhc-main/cameras","/rooms/room-2/cameras/camera-3","/nothing"))
            assertError(get(path,one),404,"NOT_FOUND");
        assertEquals(404,get("/nothing",null).statusCode(),"unknown paths are 404 before authentication");
    }

    @Test void queryBodyAndMethodValidation() throws Exception {
        assertError(get("/rooms/room-1/cameras?status=offline",demo),400,"INVALID_QUERY");
        assertError(get("/rooms?status=online",demo),400,"INVALID_QUERY");
        var wrong=call("POST","/rooms",demo,"application/json","{}");
        assertError(wrong,405,"METHOD_NOT_ALLOWED");
        assertEquals("GET",wrong.headers().firstValue("Allow").orElse(null));
    }

    @Test void streamSessionsAreUnsupported() throws Exception {
        String path="/rooms/room-1/cameras/cam-1/stream-session";
        assertError(call("POST",path,demo,"application/json","{\"preferred_transport\":\"webrtc\"}"),409,"STREAM_UNSUPPORTED");
        assertError(call("POST",path,demo,"application/json","{\"preferred_transport\":\"hls\"}"),400,"INVALID_BODY");
        assertError(call("POST",path,demo,null,null),400,"INVALID_BODY");
        assertError(call("DELETE",path+"/abc",demo,null,null),404,"NOT_FOUND");
        assertError(call("POST",path,lhc.limitedToken(),"application/json","{\"preferred_transport\":\"webrtc\"}"),403,"FORBIDDEN");
        assertTrue(lhc.requests().stream().anyMatch(r->r.method().equals("DELETE")&&r.path().endsWith("/stream-session/abc")&&r.bearer()&&r.status()==404));
    }

    @Test void scenarioSwitches() throws Exception {
        lhc.snapshotInterval(Duration.ZERO);
        assertError(get("/rooms/room-1/cameras/cam-2/snapshot",demo),503,"CAMERA_OFFLINE");
        assertError(get("/rooms/room-2/cameras/cam-4/snapshot",demo),504,"SOURCE_TIMEOUT");
        lhc.offline("cam-3");
        assertError(get("/rooms/room-2/cameras/cam-3/snapshot",demo),503,"CAMERA_OFFLINE");
        lhc.online("cam-3").frameAge("cam-3",Duration.ofSeconds(5));
        assertError(get("/rooms/room-2/cameras/cam-3/snapshot",demo),503,"FRAME_STALE");
        assertEquals("degraded",json(get("/rooms/room-2/cameras/cam-3/state",demo)).get("status").asText());
        lhc.frameAge("cam-3",Duration.ofSeconds(30));
        assertEquals("offline",json(get("/rooms/room-2/cameras/cam-3/state",demo)).get("status").asText());
        lhc.online("cam-3").timeout("cam-1");
        assertError(get("/rooms/room-1/cameras/cam-1/snapshot",demo),504,"SOURCE_TIMEOUT");
        lhc.online("cam-1").geometry("cam-1","mock-g1",480,240).ptz("cam-1",true,"mock-p1-1");
        JsonNode state=json(get("/rooms/room-1/cameras/cam-1/state",demo));
        assertEquals("mock-g1",state.get("video").get("geometry_revision").asText());
        assertEquals(480,state.get("video").get("width").asInt());
        assertTrue(state.get("ptz").get("moving").asBoolean());
        var snap=get("/rooms/room-1/cameras/cam-1/snapshot",demo);
        assertEquals("mock-g1",snap.headers().firstValue("X-Geometry-Revision").orElse(null));
        assertEquals("mock-p1-1",snap.headers().firstValue("X-PTZ-State-Revision").orElse(null));
        assertEquals(480,ImageIO.read(new ByteArrayInputStream(snap.body())).getWidth());
        lhc.ptz("cam-1",null,null);
        JsonNode unknown=json(get("/rooms/room-1/cameras/cam-1/state",demo)).get("ptz");
        assertTrue(unknown.get("moving").isNull());assertTrue(unknown.get("state_revision").isNull());assertEquals("unknown",unknown.get("source").asText());
        lhc.fail(503,"SERVICE_UNAVAILABLE");
        assertError(get("/rooms",demo),503,"SERVICE_UNAVAILABLE");
        lhc.fail(0,null);
        assertEquals(200,get("/rooms",demo).statusCode());
    }

    @Test void responseDelayLetsClientsTimeOut() {
        lhc.responseDelay(Duration.ofMillis(800));
        var request=HttpRequest.newBuilder(URI.create(lhc.baseUrl()+"/rooms")).timeout(Duration.ofMillis(200)).header("Authorization","Bearer "+demo).build();
        assertThrows(java.net.http.HttpTimeoutException.class,()->http.send(request,HttpResponse.BodyHandlers.discarding()));
    }
}
