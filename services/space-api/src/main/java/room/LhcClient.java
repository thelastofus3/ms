package room;

import com.fasterxml.jackson.databind.*;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.*;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Component;
import java.io.IOException;
import java.net.URI;
import java.net.http.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.time.*;
import java.util.*;
import java.util.concurrent.ConcurrentHashMap;
import java.util.regex.Pattern;

/**
 * Server-side client of the LHC Digital Twin API v1 (contracts/lhc/openapi-v1.yaml). The bearer token is read from a file (the LHC admin
 * replaces it, tokens live at most an hour), re-read when the file changes or LHC answers 401, sent only in the Authorization header and
 * never logged, returned or put in a URL. Redirects are not followed. LHC failures become {@link ApiErrors.Coded} with our own messages:
 * no LHC addresses, URLs or LHC message texts reach the browser. LHC allows one snapshot per camera per second (per client, and this API
 * is one client for all users): snapshots are spaced by {@link #SNAPSHOT_SPACING_MS}; the proxy serves the last frame within that window.
 */
@Component
public class LhcClient {
    static final Pattern ROOM_ID=Pattern.compile("^room-[1-9][0-9]{0,8}$"),CAMERA_ID=Pattern.compile("^cam-[1-9][0-9]{0,8}$");
    static final long SNAPSHOT_SPACING_MS=1100;
    private static final int MAX_JSON=1<<20,MAX_JPEG=8<<20;
    private static final Pattern TOKEN=Pattern.compile("[A-Za-z0-9._~+/=-]{16,4096}"),HEADER=Pattern.compile("[\\x21-\\x7e]{1,256}");
    private final URI base;
    private final Path tokenFile;
    final long freshnessMs;
    private final HttpClient http;
    private final ObjectMapper json=new ObjectMapper();
    private volatile String token;private volatile java.nio.file.attribute.FileTime tokenTime;private volatile long tokenSize=-1;
    private final Map<String,Object> cameraLocks=new ConcurrentHashMap<>();
    private final Map<String,Snapshot> lastSnapshots=new ConcurrentHashMap<>();
    private final Map<String,Long> lastSnapshotAt=new ConcurrentHashMap<>();

    record Snapshot(byte[] jpeg,String frameId,String capturedAt,String timestampSource,String geometryRevision,String ptzStateRevision,long receivedAt) {}

    @Autowired
    public LhcClient(@Value("${room.lhc.base-url:}") String baseUrl,@Value("${room.lhc.token-file:}") String tokenFile,@Value("${room.lhc.freshness-ms:2000}") long freshnessMs) {
        this.base=baseUrl==null || baseUrl.isBlank() ? null:baseUri(baseUrl.trim());
        this.tokenFile=tokenFile==null || tokenFile.isBlank() || base==null ? null:Path.of(tokenFile.trim());
        this.freshnessMs=Math.max(200,freshnessMs);
        this.http=HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(3)).followRedirects(HttpClient.Redirect.NEVER).build();
        if(base!=null && this.tokenFile==null)LoggerFactory.getLogger(LhcClient.class).warn("LHC base URL is set but room.lhc.token-file is not; LHC cameras stay disabled.");
    }
    /** https only; http only for the local simulator on 127.0.0.1/localhost. No credentials, query or fragment in the URL. */
    static URI baseUri(String value) {
        URI uri;
        try { uri=new URI(value.endsWith("/") ? value.substring(0,value.length()-1):value); } catch(Exception e) { uri=null; }
        boolean local=uri!=null && ("127.0.0.1".equals(uri.getHost()) || "localhost".equalsIgnoreCase(uri.getHost()));
        if(uri==null || uri.getHost()==null || uri.getRawUserInfo()!=null || uri.getRawQuery()!=null || uri.getRawFragment()!=null ||
                !("https".equalsIgnoreCase(uri.getScheme()) || "http".equalsIgnoreCase(uri.getScheme()) && local)) {
            LoggerFactory.getLogger(LhcClient.class).warn("room.lhc.base-url rejected: it must be an https URL (http only for 127.0.0.1/localhost); LHC cameras stay disabled.");
            return null;
        }
        return uri;
    }
    boolean configured() { return base!=null && tokenFile!=null; }
    void requireConfigured() {
        if(!configured())throw new ApiErrors.Coded(HttpStatus.NOT_FOUND,"LHC_NOT_CONFIGURED","LHC cameras are not configured on this server.",false);
    }
    static String room(String id) {
        if(id==null || !ROOM_ID.matcher(id).matches())throw new ApiErrors.Coded(HttpStatus.BAD_REQUEST,"INVALID_LHC_ID","An LHC room id looks like room-1.",false);
        return id;
    }
    static String camera(String id) {
        if(id==null || !CAMERA_ID.matcher(id).matches())throw new ApiErrors.Coded(HttpStatus.BAD_REQUEST,"INVALID_LHC_ID","An LHC camera id looks like cam-1.",false);
        return id;
    }

    private String token(boolean reload) {
        try {
            var attributes=Files.readAttributes(tokenFile,java.nio.file.attribute.BasicFileAttributes.class);
            if(reload || token==null || !attributes.lastModifiedTime().equals(tokenTime) || attributes.size()!=tokenSize) {
                if(attributes.size()>8192)throw new IOException("too large");
                String value=Files.readString(tokenFile,StandardCharsets.UTF_8).trim();
                if(!TOKEN.matcher(value).matches())throw new IOException("malformed");
                token=value;tokenTime=attributes.lastModifiedTime();tokenSize=attributes.size();
            }
            return token;
        } catch(IOException e) {
            token=null;
            LoggerFactory.getLogger(LhcClient.class).warn("LHC token file is missing, unreadable or malformed ({})",e.getClass().getSimpleName());
            throw new ApiErrors.Coded(HttpStatus.BAD_GATEWAY,"LHC_TOKEN_UNAVAILABLE","The LHC access token is missing on this server. Ask the administrator to renew it.",true);
        }
    }
    private record Reply(int status,HttpHeaders headers,byte[] body) {}
    private Reply send(String method,String path,String body,int limit) {
        requireConfigured();
        for(int attempt=0;;attempt++) {
            var builder=HttpRequest.newBuilder(URI.create(base+path)).timeout(Duration.ofSeconds(5)).header("Authorization","Bearer "+token(attempt>0))
                    .header("Accept","snapshot".equals(path.substring(path.lastIndexOf('/')+1)) ? "image/jpeg":"application/json");
            if(body!=null)builder.header("Content-Type","application/json").method(method,HttpRequest.BodyPublishers.ofString(body));
            else builder.method(method,HttpRequest.BodyPublishers.noBody());
            HttpResponse<java.io.InputStream> response;byte[] bytes;
            try {
                response=http.send(builder.build(),HttpResponse.BodyHandlers.ofInputStream());
                try(var in=response.body()) { bytes=in.readNBytes(limit+1); }
            } catch(HttpTimeoutException e) {
                throw new ApiErrors.Coded(HttpStatus.SERVICE_UNAVAILABLE,"LHC_UNAVAILABLE","The LHC service did not answer in time. Retry shortly.",true);
            } catch(IOException e) {
                throw new ApiErrors.Coded(HttpStatus.BAD_GATEWAY,"LHC_UNAVAILABLE","The LHC service is unreachable. Retry shortly.",true);
            } catch(InterruptedException e) {
                Thread.currentThread().interrupt();throw new ApiErrors.Coded(HttpStatus.SERVICE_UNAVAILABLE,"LHC_UNAVAILABLE","The LHC request was interrupted.",true);
            }
            if(bytes.length>limit)throw new ApiErrors.Coded(HttpStatus.BAD_GATEWAY,"LHC_CONTRACT_UNSUPPORTED","The LHC response is too large.",false);
            // A 401 right after the admin replaced the token file within the same timestamp: read the file once more and retry.
            if(response.statusCode()==401 && attempt==0)continue;
            if(response.statusCode()>=300)throw failure(response.statusCode(),response.headers(),bytes);
            return new Reply(response.statusCode(),response.headers(),bytes);
        }
    }
    private ApiErrors.Coded failure(int status,HttpHeaders headers,byte[] body) {
        String code=null,requestId=null;
        try {
            var error=json.readTree(body).path("error");
            if(error.path("code").isTextual() && error.path("code").asText().matches("[A-Z][A-Z0-9_]{0,63}"))code=error.path("code").asText();
            if(error.path("request_id").isTextual() && error.path("request_id").asText().matches("[A-Za-z0-9_-]{1,64}"))requestId=error.path("request_id").asText();
        } catch(IOException | RuntimeException ignored) { /* Not the contract envelope: the status alone decides. */ }
        return switch(status) {
            case 401 -> new ApiErrors.Coded(HttpStatus.BAD_GATEWAY,"LHC_UNAUTHORIZED","LHC token rejected. Ask the administrator to renew the LHC access token.",false,requestId);
            case 403 -> new ApiErrors.Coded(HttpStatus.BAD_GATEWAY,"LHC_FORBIDDEN","The LHC access token does not allow this (missing scope).",false,requestId);
            case 404 -> new ApiErrors.Coded(HttpStatus.NOT_FOUND,"NOT_FOUND","This LHC room or camera does not exist or is not shared with this server.",false,requestId);
            case 409 -> new ApiErrors.Coded(HttpStatus.CONFLICT,code==null ? "CONFLICT":code,
                    "STREAM_UNSUPPORTED".equals(code) ? "LHC does not offer live video streams yet; snapshots only.":"LHC refused the request in its current state.",false,requestId);
            case 429 -> new ApiErrors.Coded(HttpStatus.TOO_MANY_REQUESTS,"RATE_LIMITED","Too many LHC requests. Wait a moment and retry.",true,requestId)
                    .retryAfter(retryAfter(headers));
            case 503 -> "FRAME_STALE".equals(code)
                    ? new ApiErrors.Coded(HttpStatus.SERVICE_UNAVAILABLE,"FRAME_STALE","The LHC camera has no fresh frame right now.",true,requestId)
                    : new ApiErrors.Coded(HttpStatus.SERVICE_UNAVAILABLE,code==null ? "CAMERA_OFFLINE":code,"The LHC camera is offline or unavailable. Retry shortly.",true,requestId);
            case 504 -> new ApiErrors.Coded(HttpStatus.SERVICE_UNAVAILABLE,code==null ? "SOURCE_TIMEOUT":code,"The LHC camera did not deliver a frame in time. Retry shortly.",true,requestId);
            default -> new ApiErrors.Coded(HttpStatus.BAD_GATEWAY,status>=500 ? "LHC_UNAVAILABLE":"LHC_REQUEST_REJECTED",
                    status>=500 ? "The LHC service failed. Retry shortly.":"LHC rejected the request.",status>=500,requestId);
        };
    }
    private static long retryAfter(HttpHeaders headers) {
        try { return Math.max(1,Math.min(60,headers.firstValueAsLong("Retry-After").orElse(1))); } catch(NumberFormatException e) { return 1; }
    }
    private JsonNode parse(byte[] body) {
        JsonNode node;
        try { node=json.readTree(body); } catch(IOException e) { node=null; }
        if(node==null || !node.isObject() || node.path("schema_version").asInt(-1)!=1 || !node.path("schema_version").isIntegralNumber())
            throw new ApiErrors.Coded(HttpStatus.BAD_GATEWAY,"LHC_CONTRACT_UNSUPPORTED","LHC contract version unsupported.",false);
        return node;
    }

    JsonNode rooms() { return parse(send("GET","/rooms",null,MAX_JSON).body()); }
    JsonNode cameras(String room,boolean onlineOnly) { return parse(send("GET","/rooms/"+room(room)+"/cameras"+(onlineOnly ? "?status=online":""),null,MAX_JSON).body()); }
    JsonNode camera(String room,String camera) { return parse(send("GET","/rooms/"+room(room)+"/cameras/"+camera(camera),null,MAX_JSON).body()); }
    JsonNode state(String room,String camera) { return parse(send("GET","/rooms/"+room(room)+"/cameras/"+camera(camera)+"/state",null,MAX_JSON).body()); }
    JsonNode createStream(String room,String camera) {
        return parse(send("POST","/rooms/"+room(room)+"/cameras/"+camera(camera)+"/stream-session","{\"preferred_transport\":\"webrtc\"}",MAX_JSON).body());
    }
    void closeStream(String room,String camera,String session) {
        if(session==null || !session.matches("[A-Za-z0-9_-]{1,128}"))throw new ApiErrors.Coded(HttpStatus.BAD_REQUEST,"INVALID_LHC_ID","Invalid stream session id.",false);
        send("DELETE","/rooms/"+room(room)+"/cameras/"+camera(camera)+"/stream-session/"+session,null,MAX_JSON);
    }
    /**
     * Latest frame of a camera. {@code newFrame=false} (browser preview) may return the frame fetched within the last second;
     * {@code newFrame=true} (localization) waits until LHC can deliver a new one. Calls for one camera are serialized.
     */
    Snapshot snapshot(String room,String camera,boolean newFrame) {
        String key=room(room)+"/"+camera(camera);
        synchronized(cameraLocks.computeIfAbsent(key,k -> new Object())) {
            Long last=lastSnapshotAt.get(key);long now=System.currentTimeMillis();
            if(last!=null && now-last<SNAPSHOT_SPACING_MS) {
                var cached=lastSnapshots.get(key);
                if(!newFrame && cached!=null)return cached;
                try { Thread.sleep(SNAPSHOT_SPACING_MS-(now-last)); }
                catch(InterruptedException e) { Thread.currentThread().interrupt();throw new ApiErrors.Coded(HttpStatus.SERVICE_UNAVAILABLE,"LHC_UNAVAILABLE","The LHC request was interrupted.",true); }
            }
            lastSnapshots.remove(key);Reply reply;
            // Spaced from the end of the previous call: LHC counts from when it received that request, which is no later.
            try { reply=send("GET","/rooms/"+key.replace("/","/cameras/")+"/snapshot",null,MAX_JPEG); }
            finally { lastSnapshotAt.put(key,System.currentTimeMillis()); }
            var body=reply.body();
            if(body.length<4 || (body[0]&255)!=255 || (body[1]&255)!=216)throw new ApiErrors.Coded(HttpStatus.BAD_GATEWAY,"LHC_CONTRACT_UNSUPPORTED","The LHC snapshot is not a JPEG image.",false);
            var snapshot=new Snapshot(body,header(reply,"X-Frame-Id"),header(reply,"X-Capture-Timestamp"),header(reply,"X-Timestamp-Source"),
                    header(reply,"X-Geometry-Revision"),header(reply,"X-PTZ-State-Revision"),System.currentTimeMillis());
            if(lastSnapshots.size()>=64)lastSnapshots.clear();
            lastSnapshots.put(key,snapshot);
            return snapshot;
        }
    }
    private static String header(Reply reply,String name) { return reply.headers().firstValue(name).filter(v -> HEADER.matcher(v).matches()).orElse(null); }
}
