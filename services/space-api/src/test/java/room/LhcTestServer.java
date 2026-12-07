package room;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;

import javax.imageio.ImageIO;
import java.awt.Color;
import java.awt.image.BufferedImage;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.security.SecureRandom;
import java.time.*;
import java.time.format.DateTimeFormatter;
import java.util.*;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.Executors;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * In-JVM test double of the LHC Digital Twin API v1 (contracts/lhc/openapi-v1.yaml), for API unit tests.
 * Behaviour follows the LHC simulator: Bearer grants with scopes and camera bindings, uniform 404 for unknown or unbound
 * resources, 400 for unexpected query/body, 405 with Allow, 429 (requests per 10 s window per client, default 800 like the real
 * LHC; one snapshot per camera per interval, default 77 ms = 13/s), errors {schema_version:1,error:{code,message,retryable,request_id}}, Cache-Control no-store everywhere,
 * stream-session POST 409 STREAM_UNSUPPORTED and DELETE 404. Cameras are driven by switches instead of the simulator's clock.
 * Default cameras = the simulator's: room-1 cam-1 PTZ (ip), cam-2 offline; room-2 cam-3 fixed usb, cam-4 timeout.
 */
final class LhcTestServer implements AutoCloseable {
    static final String BASE="/api/digital-twin/v1";
    static final List<String> ALL_SCOPES=List.of("rooms:read","cameras:read","cameras:snapshot","cameras:stream");
    static final Pattern ROOM_ID=Pattern.compile("^room-[1-9][0-9]*$"),CAMERA_ID=Pattern.compile("^cam-[1-9][0-9]*$");
    static final DateTimeFormatter UTC=DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'").withZone(ZoneOffset.UTC);
    private static final Pattern PATH=Pattern.compile("^"+Pattern.quote(BASE)+"/rooms(?:/([^/]+)/cameras(?:/([^/]+)(?:/(state|snapshot|stream-session)(?:/([^/]+))?)?)?)?$");
    private static final ObjectMapper JSON=new ObjectMapper();
    private static final SecureRandom RANDOM=new SecureRandom();

    enum Scenario { ONLINE, OFFLINE, TIMEOUT }
    record Grant(String client,Set<String> scopes,Set<String> cameras,Instant expires) {}
    record Request(String method,String path,String query,boolean bearer,int status,int remotePort) {}

    static final class Camera {
        final String id,roomId,name,kind,sourceType;
        volatile Scenario scenario=Scenario.ONLINE;
        volatile Duration frameAge=Duration.ofMillis(200);
        volatile int width=320,height=240;
        volatile String geometryRevision="mock-g0";
        volatile Boolean ptzMoving;volatile String ptzRevision;volatile Double pan,tilt,zoom;volatile String ptzSource="unknown";
        volatile boolean ptzLinkedToFrame=true;
        volatile long frame;
        /** Horizontal shift of the test pattern (a turned camera); {@code drift} pixels are added after every snapshot (a camera still turning). */
        volatile int view,drift;volatile Instant commandedAt;volatile Duration observedLag=Duration.ZERO;
        /** LHC's telemetry transient: until then a measured camera reports moving=null and this revision (pan/tilt unchanged). */
        volatile Instant transientUntil;volatile String transientRevision;
        Camera(String id,String roomId,String name,String kind,String sourceType) { this.id=id;this.roomId=roomId;this.name=name;this.kind=kind;this.sourceType=sourceType; }
    }

    private final HttpServer server;
    private final Map<String,Camera> cameras=new LinkedHashMap<>();
    private final Map<String,String> roomNames=new LinkedHashMap<>();
    private final Map<String,Grant> grants=new ConcurrentHashMap<>();
    private final Map<String,Long> lastSnapshot=new ConcurrentHashMap<>();
    private final Map<String,int[]> windows=new ConcurrentHashMap<>();
    private final Map<String,byte[]> jpegs=new ConcurrentHashMap<>();
    private final List<Request> requests=new CopyOnWriteArrayList<>();
    private volatile int requestLimit=800;
    private volatile Duration snapshotInterval=Duration.ofMillis(77),fresh=Duration.ofSeconds(2),offline=Duration.ofSeconds(10),delay=Duration.ZERO;
    private volatile int forcedStatus;private volatile String forcedCode;

    LhcTestServer() {
        camera("room-1","cam-1","Simulated PTZ","ptz","ip");
        camera("room-1","cam-2","Simulated outage","fixed","ip").scenario=Scenario.OFFLINE;
        camera("room-2","cam-3","Simulated USB","fixed","usb");
        camera("room-2","cam-4","Simulated timeout","fixed","ip").scenario=Scenario.TIMEOUT;
        ptz("cam-1",false,"mock-p0-0");
        try {
            server=HttpServer.create(new InetSocketAddress(InetAddress.getLoopbackAddress(),0),0);
        } catch(IOException e) { throw new IllegalStateException(e); }
        server.setExecutor(Executors.newCachedThreadPool(r->{var t=new Thread(r,"lhc-test-server");t.setDaemon(true);return t;}));
        server.createContext("/",this::handle);
        server.start();
    }

    String baseUrl() { return "http://127.0.0.1:"+server.getAddress().getPort()+BASE; }
    @Override public void close() { server.stop(0); }

    // --- setup and scenario switches ---
    synchronized Camera camera(String roomId,String cameraId,String name,String kind,String sourceType) {
        if(!ROOM_ID.matcher(roomId).matches()||!CAMERA_ID.matcher(cameraId).matches()) throw new IllegalArgumentException("LHC ids are room-N / cam-N");
        roomNames.putIfAbsent(roomId,"Simulated "+roomId);
        var camera=new Camera(cameraId,roomId,name,kind,sourceType);cameras.put(cameraId,camera);return camera;
    }
    Camera camera(String cameraId) { return Objects.requireNonNull(cameras.get(cameraId),cameraId); }
    /** Issues a bearer token (43 url-safe characters, like LHC grants); no cameras = all current cameras. */
    String grant(String client,Collection<String> scopes,String... boundCameras) {
        byte[] bytes=new byte[32];RANDOM.nextBytes(bytes);
        String token=Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
        grants.put(token,new Grant(client,Set.copyOf(scopes),boundCameras.length==0 ? Set.copyOf(cameras.keySet()):Set.of(boundCameras),Instant.now().plus(Duration.ofHours(1))));
        return token;
    }
    /** The simulator's two accounts: demo = all scopes, limited = rooms:read + cameras:read (snapshot → 403). */
    String demoToken() { return grant("demo",ALL_SCOPES); }
    String limitedToken() { return grant("limited",ALL_SCOPES.subList(0,2)); }
    void revoke(String token) { grants.remove(token); }
    void expire(String token) { grants.computeIfPresent(token,(k,g)->new Grant(g.client(),g.scopes(),g.cameras(),Instant.now().minusSeconds(1))); }
    LhcTestServer offline(String cameraId) { camera(cameraId).scenario=Scenario.OFFLINE;return this; }
    LhcTestServer timeout(String cameraId) { camera(cameraId).scenario=Scenario.TIMEOUT;return this; }
    LhcTestServer online(String cameraId) { var c=camera(cameraId);c.scenario=Scenario.ONLINE;c.frameAge=Duration.ofMillis(200);return this; }
    /** Age of the newest frame: above 2 s the camera is degraded (snapshot 503 FRAME_STALE), above 10 s offline. */
    LhcTestServer frameAge(String cameraId,Duration age) { camera(cameraId).frameAge=age;return this; }
    LhcTestServer geometry(String cameraId,String revision,int width,int height) { var c=camera(cameraId);c.geometryRevision=revision;c.width=width;c.height=height;return this; }
    /** Measured PTZ telemetry; moving=null means unknown (source "unknown", all values null). */
    LhcTestServer ptz(String cameraId,Boolean moving,String stateRevision) {
        var c=camera(cameraId);
        if(!"ptz".equals(c.kind)) throw new IllegalArgumentException(cameraId+" is not a PTZ camera");
        c.ptzMoving=moving;c.ptzRevision=moving==null ? null:stateRevision;c.ptzSource=moving==null ? "unknown":"measured";
        c.pan=moving==null ? null:0.0;c.tilt=moving==null ? null:0.0;c.zoom=moving==null ? null:1.0;
        return this;
    }
    /** Measured, known telemetry at this pan/tilt (zoom 1): a revision may change while the pose stays (LHC's revision churn). */
    LhcTestServer measured(String cameraId,Boolean moving,String stateRevision,double pan,double tilt) {
        var c=camera(cameraId);
        if(!"ptz".equals(c.kind)) throw new IllegalArgumentException(cameraId+" is not a PTZ camera");
        c.ptzMoving=moving;c.ptzRevision=stateRevision;c.ptzSource="measured";c.pan=pan;c.tilt=tilt;c.zoom=1.0;
        return this;
    }
    /** Real LHC after a minute without polling: for {@code length}, /state says moving=null with another revision, then the original again. */
    LhcTestServer transientPtz(String cameraId,String revision,Duration length) {
        var c=camera(cameraId);c.transientRevision=revision;c.transientUntil=Instant.now().plus(length);return this;
    }
    /** Commanded PTZ (LHC reports where the camera was sent, not where it is): moving always null, observed_at = when it was commanded. */
    LhcTestServer commanded(String cameraId,String stateRevision,double pan) {
        var c=camera(cameraId);
        if(!"ptz".equals(c.kind)) throw new IllegalArgumentException(cameraId+" is not a PTZ camera");
        c.ptzMoving=null;c.ptzRevision=stateRevision;c.ptzSource="commanded";c.pan=pan;c.tilt=0.0;c.zoom=0.0;c.commandedAt=Instant.now();
        return this;
    }
    /** Measured telemetry observed this long ago (LHC refreshes /state every 0.5 s; a stuck telemetry feed lags more). */
    LhcTestServer observedLag(String cameraId,Duration lag) { camera(cameraId).observedLag=lag;return this; }
    /** What the camera shows: the test pattern shifted by {@code view} pixels, plus {@code drift} more after each snapshot. */
    LhcTestServer view(String cameraId,int view,int drift) { var c=camera(cameraId);c.view=view;c.drift=drift;return this; }
    /** Real LHC sends X-PTZ-State-Revision only when a pose is synchronised with the frame. */
    LhcTestServer ptzLinkedToFrame(String cameraId,boolean linked) { camera(cameraId).ptzLinkedToFrame=linked;return this; }
    LhcTestServer requestLimit(int perTenSeconds) { requestLimit=perTenSeconds;return this; }
    LhcTestServer snapshotInterval(Duration interval) { snapshotInterval=interval;return this; }
    LhcTestServer responseDelay(Duration d) { delay=d;return this; }
    /** Every authenticated request answers with this error until cleared (status 0). */
    LhcTestServer fail(int status,String code) { forcedStatus=status;forcedCode=code;return this; }
    List<Request> requests() { return List.copyOf(requests); }

    // --- HTTP ---
    private static final class Failure extends RuntimeException {
        final int status;final String code;
        Failure(int status,String code) { super(code,null,false,false);this.status=status;this.code=code; }
    }

    private void handle(HttpExchange ex) throws IOException {
        String requestId=UUID.randomUUID().toString().replace("-","");
        String path=ex.getRequestURI().getRawPath(),query=ex.getRequestURI().getRawQuery();
        String auth=ex.getRequestHeaders().getFirst("Authorization");
        int status=500;
        try {
            ex.getResponseHeaders().set("Cache-Control","no-store");
            ex.getResponseHeaders().set("Vary","Origin, Authorization");
            byte[] body=ex.getRequestBody().readAllBytes();
            try {
                if(!delay.isZero()) Thread.sleep(delay.toMillis());
                status=dispatch(ex,path,query,auth,body);
            } catch(Failure f) {
                status=f.status;sendError(ex,f.status,f.code,requestId);
            } catch(InterruptedException e) { Thread.currentThread().interrupt();status=503;sendError(ex,503,"SERVICE_UNAVAILABLE",requestId); }
        } finally {
            // Recorded before the client can see the response end, so a test reading requests() right after a call sees it.
            requests.add(new Request(ex.getRequestMethod(),path,query,auth!=null&&auth.startsWith("Bearer "),status,ex.getRemoteAddress().getPort()));
            ex.close();
        }
    }

    private void sendError(HttpExchange ex,int status,String code,String requestId) throws IOException {
        if(status==401) ex.getResponseHeaders().set("WWW-Authenticate","Bearer");
        var error=new LinkedHashMap<String,Object>();
        error.put("code",code);error.put("message",code.substring(0,1)+code.substring(1).toLowerCase(Locale.ROOT).replace('_',' '));
        error.put("retryable",status==429||status==503||status==504);error.put("request_id",requestId);
        send(ex,status,Map.of("schema_version",1,"error",error));
    }

    private int dispatch(HttpExchange ex,String path,String query,String auth,byte[] body) throws IOException {
        Matcher m=PATH.matcher(path);
        if(!m.matches()) throw new Failure(404,"NOT_FOUND");
        String roomId=m.group(1),cameraId=m.group(2),sub=m.group(3),sessionId=m.group(4);
        if(sessionId!=null&&!"stream-session".equals(sub)) throw new Failure(404,"NOT_FOUND");
        String action=roomId==null ? "rooms":cameraId==null ? "cameras":sub==null ? "detail":"stream-session".equals(sub) ? (sessionId==null ? "create":"close"):sub;
        String method=switch(action) { case "create"->"POST"; case "close"->"DELETE"; default->"GET"; };
        Grant grant=authenticate(auth);
        rate(grant.client());
        if(!method.equals(ex.getRequestMethod())) { ex.getResponseHeaders().set("Allow",method);throw new Failure(405,"METHOD_NOT_ALLOWED"); }
        if(forcedStatus!=0) throw new Failure(forcedStatus,forcedCode);
        String scope=switch(action) { case "rooms"->"rooms:read"; case "snapshot"->"cameras:snapshot"; case "create","close"->"cameras:stream"; default->"cameras:read"; };
        if(!grant.scopes().contains(scope)) throw new Failure(403,"FORBIDDEN");
        boolean online=false;
        if(query!=null) { if(action.equals("cameras")&&query.equals("status=online")) online=true; else throw new Failure(400,"INVALID_QUERY"); }
        if(!action.equals("create")&&body.length>0) throw new Failure(400,"INVALID_BODY");
        List<Camera> visible=cameras.values().stream().filter(c->grant.cameras().contains(c.id)&&(roomId==null||c.roomId.equals(roomId))&&(cameraId==null||c.id.equals(cameraId))).toList();
        if(action.equals("rooms")) {
            var rooms=new LinkedHashMap<String,Map<String,Object>>();
            for(Camera c:visible) rooms.putIfAbsent(c.roomId,Map.of("room_id",c.roomId,"name",roomNames.get(c.roomId)));
            return send(ex,200,Map.of("schema_version",1,"rooms",List.copyOf(rooms.values())));
        }
        if(visible.isEmpty()) throw new Failure(404,"NOT_FOUND");
        if(action.equals("cameras")) {
            boolean onlyOnline=online;
            return send(ex,200,Map.of("schema_version",1,"cameras",visible.stream().map(this::state).filter(s->!onlyOnline||"online".equals(s.get("status"))).toList()));
        }
        Camera camera=visible.get(0);
        switch(action) {
            case "snapshot" -> { return snapshot(ex,grant,camera); }
            case "create" -> {
                String type=ex.getRequestHeaders().getFirst("Content-Type");
                if(type==null||!type.split(";")[0].trim().equals("application/json")||body.length==0||body.length>256) throw new Failure(400,"INVALID_BODY");
                Object parsed;
                try { parsed=JSON.readValue(body,Object.class); } catch(IOException e) { throw new Failure(400,"INVALID_BODY"); }
                if(!Map.of("preferred_transport","webrtc").equals(parsed)) throw new Failure(400,"INVALID_BODY");
                throw new Failure(409,"STREAM_UNSUPPORTED");
            }
            case "close" -> throw new Failure(404,"NOT_FOUND");
            default -> {
                var out=new LinkedHashMap<String,Object>();out.put("schema_version",1);out.putAll(state(camera));out.put("server_time",UTC.format(Instant.now()));
                return send(ex,200,out);
            }
        }
    }

    private Grant authenticate(String auth) {
        Grant grant=auth!=null&&auth.matches("Bearer [A-Za-z0-9_-]{43}") ? grants.get(auth.substring(7)):null;
        if(grant==null||!grant.expires().isAfter(Instant.now())) throw new Failure(401,"UNAUTHORIZED");
        return grant;
    }

    private void rate(String client) {
        long window=System.currentTimeMillis()/10_000;
        int[] count=windows.compute(client+":"+window,(k,v)->v==null ? new int[]{1}:new int[]{v[0]+1});
        if(count[0]>requestLimit) throw new Failure(429,"RATE_LIMITED");
    }

    private String status(Camera c) {
        if(c.scenario==Scenario.OFFLINE) return "offline";
        if(c.scenario==Scenario.TIMEOUT) return "degraded";
        if(c.frameAge.compareTo(offline)>0) return "offline";
        return c.frameAge.compareTo(fresh)>0 ? "degraded":"online";
    }

    private Map<String,Object> state(Camera c) {
        boolean frame=c.scenario==Scenario.ONLINE;
        var out=new LinkedHashMap<String,Object>();
        out.put("room_id",c.roomId);out.put("camera_id",c.id);out.put("name",c.name);out.put("kind",c.kind);out.put("source_type",c.sourceType);
        out.put("status",status(c));
        out.put("last_frame_at",frame ? UTC.format(Instant.now().minus(c.frameAge)):null);
        out.put("capabilities",Map.of("snapshot",true,"stream",false,"ptz_telemetry","ptz".equals(c.kind)));
        var video=new LinkedHashMap<String,Object>();
        video.put("width",frame ? c.width:null);video.put("height",frame ? c.height:null);video.put("fps",null);video.put("geometry_revision",frame ? c.geometryRevision:null);
        out.put("video",video);
        out.put("intrinsics",null);
        var ptz=new LinkedHashMap<String,Object>();
        boolean measured="measured".equals(c.ptzSource),known=measured || "commanded".equals(c.ptzSource);
        boolean transientNow=measured && c.transientUntil!=null && Instant.now().isBefore(c.transientUntil);
        ptz.put("moving",measured && !transientNow ? c.ptzMoving:null);ptz.put("pan",known ? c.pan:null);ptz.put("tilt",known ? c.tilt:null);ptz.put("zoom",known ? c.zoom:null);
        ptz.put("units","device_native");ptz.put("observed_at",measured ? UTC.format(Instant.now().minus(c.observedLag)):known ? UTC.format(c.commandedAt):null);
        ptz.put("state_revision",transientNow ? c.transientRevision:known ? c.ptzRevision:null);ptz.put("source",known ? c.ptzSource:"unknown");
        out.put("ptz",ptz);
        return out;
    }

    private int snapshot(HttpExchange ex,Grant grant,Camera c) throws IOException {
        long now=System.nanoTime();
        Long previous=lastSnapshot.get(grant.client()+":"+c.id);
        if(previous!=null&&now-previous<snapshotInterval.toNanos()) throw new Failure(429,"RATE_LIMITED");
        lastSnapshot.put(grant.client()+":"+c.id,now);
        if(c.scenario==Scenario.OFFLINE) throw new Failure(503,"CAMERA_OFFLINE");
        if(c.scenario==Scenario.TIMEOUT) throw new Failure(504,"SOURCE_TIMEOUT");
        String status=status(c);
        if(!"online".equals(status)) throw new Failure(503,"degraded".equals(status) ? "FRAME_STALE":"CAMERA_OFFLINE");
        long frame;synchronized(c) { frame=++c.frame; }
        var h=ex.getResponseHeaders();
        h.set("Content-Type","image/jpeg");
        h.set("X-Frame-Id","mock-"+c.id+"-"+frame);
        h.set("X-Capture-Timestamp",UTC.format(Instant.now().minus(c.frameAge)));
        h.set("X-Timestamp-Source","ingest");
        h.set("X-Geometry-Revision",c.geometryRevision);
        if("measured".equals(c.ptzSource)&&c.ptzLinkedToFrame&&c.ptzRevision!=null) h.set("X-PTZ-State-Revision",c.ptzRevision);
        int shift;synchronized(c) { shift=c.view;c.view+=c.drift; }
        int w=c.width,hh=c.height;
        byte[] jpeg=jpegs.computeIfAbsent(w+"x"+hh+"+"+shift,k->pattern(w,hh,shift));
        ex.sendResponseHeaders(200,jpeg.length);
        ex.getResponseBody().write(jpeg);
        return 200;
    }

    private static int send(HttpExchange ex,int status,Object body) throws IOException {
        byte[] bytes=JSON.writeValueAsBytes(body);
        ex.getResponseHeaders().set("Content-Type","application/json");
        ex.sendResponseHeaders(status,bytes.length);
        ex.getResponseBody().write(bytes);
        return status;
    }

    static byte[] pattern(int width,int height) { return pattern(width,height,0); }
    /** A smooth texture plus the checkerboard, seen {@code shift} pixels further right (a turned camera differs nearly everywhere). */
    static byte[] pattern(int width,int height,int shift) {
        var image=new BufferedImage(width,height,BufferedImage.TYPE_INT_RGB);
        for(int x=0;x<width;x++) for(int y=0;y<height;y++) {
            int u=x+shift,v=(int)(128+70*Math.sin(u/23.0)*Math.cos(y/17.0)+(((u/40)+(y/40))%2==0 ? -40:40));
            v=Math.max(0,Math.min(255,v));image.setRGB(x,y,v*0x10101);
        }
        try { var out=new ByteArrayOutputStream();ImageIO.write(image,"jpg",out);return out.toByteArray(); } catch(IOException e) { throw new IllegalStateException(e); }
    }
}
