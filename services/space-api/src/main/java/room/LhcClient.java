package room;

import com.fasterxml.jackson.databind.*;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.*;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Component;
import jakarta.servlet.http.HttpServletRequest;
import java.io.*;
import java.net.URI;
import java.net.http.*;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.time.*;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.locks.ReentrantLock;
import java.util.regex.Pattern;

/**
 * Server-side client of the LHC Digital Twin API v1 (contracts/lhc/openapi-v1.yaml). The bearer token is read from a file (the LHC admin
 * replaces it, tokens live at most an hour), re-read when the file changes or LHC answers 401, sent only in the Authorization header and
 * never logged, returned or put in a URL. Redirects are not followed. LHC failures become {@link ApiErrors.Coded} with our own messages:
 * no LHC addresses, URLs or LHC message texts reach the browser. LHC allows one snapshot per camera per second (per client, and this API
 * is one client for all users): snapshots are spaced by {@link #SNAPSHOT_SPACING_MS}; the proxy serves the last frame (or the last failure)
 * within that window. The LHC host shares a 128-task cgroup with Postgres/MinIO/SSH, so every call is bounded: a whole-request deadline
 * (body included, size-capped), at most {@code max-concurrent} calls in flight (503 LHC_BUSY), a token bucket over all LHC calls
 * (429 RATE_LIMITED with Retry-After), 1.5 s caches of list/state answers, and bounded per-camera state.
 * Only administrators and the usernames in {@code room.lhc.accounts} may use LHC cameras (403 LHC_FORBIDDEN_ACCOUNT otherwise).
 */
@Component
public class LhcClient {
    static final Pattern ROOM_ID=Pattern.compile("^room-[1-9][0-9]{0,8}$"),CAMERA_ID=Pattern.compile("^cam-[1-9][0-9]{0,8}$");
    static final long SNAPSHOT_SPACING_MS=1100,CACHE_MS=1500,DEADLINE_MS=6000,PREVIEW_WAIT_MS=1500,LOCATE_WAIT_MS=DEADLINE_MS+SNAPSHOT_SPACING_MS+1000,QUEUE_WAIT_MS=1000;
    private static final int MAX_JSON=1<<20,MAX_JPEG=8<<20,MAX_CAMERAS=64,MAX_CACHED=128;
    private static final Pattern TOKEN=Pattern.compile("[A-Za-z0-9._~+/=-]{16,4096}"),HEADER=Pattern.compile("[\\x21-\\x7e]{1,256}");
    private final URI base;
    private final Path tokenFile;
    final long freshnessMs;
    private final HttpClient http;
    private final ObjectMapper json=new ObjectMapper();
    private volatile String token;private volatile java.nio.file.attribute.FileTime tokenTime;private volatile long tokenSize=-1;
    final Set<String> accounts;
    private final Semaphore calls;
    private final int rateLimit;private final long rateWindowMs;private double tokens;private long refilledAt=System.nanoTime();
    private final Map<String,Slot> slots=lru(MAX_CAMERAS);
    private final Map<String,Cached> cache=lru(MAX_CACHED);
    private record Cached(JsonNode node,long at) {}
    /** Per-camera snapshot state: one fetch at a time, the last frame or failure served within the spacing window. */
    private static final class Slot { final ReentrantLock lock=new ReentrantLock();volatile Snapshot last;volatile long lastAt;volatile ApiErrors.Coded failure; }
    private static <V> Map<String,V> lru(int max) {
        return Collections.synchronizedMap(new LinkedHashMap<>(16,0.75f,true) { @Override protected boolean removeEldestEntry(Map.Entry<String,V> eldest) { return size()>max; } });
    }

    record Snapshot(byte[] jpeg,String frameId,String capturedAt,String timestampSource,String geometryRevision,String ptzStateRevision,long receivedAt) {}

    LhcClient(String baseUrl,String tokenFile,long freshnessMs) { this(baseUrl,tokenFile,freshnessMs,"",50,10000,4); }
    @Autowired
    public LhcClient(@Value("${room.lhc.base-url:}") String baseUrl,@Value("${room.lhc.token-file:}") String tokenFile,@Value("${room.lhc.freshness-ms:2000}") long freshnessMs,
            @Value("${room.lhc.accounts:}") String accounts,@Value("${room.lhc.rate-limit:50}") int rateLimit,@Value("${room.lhc.rate-window-ms:10000}") long rateWindowMs,
            @Value("${room.lhc.max-concurrent:4}") int maxConcurrent) {
        this.base=baseUrl==null || baseUrl.isBlank() ? null:baseUri(baseUrl.trim());
        this.tokenFile=tokenFile==null || tokenFile.isBlank() || base==null ? null:Path.of(tokenFile.trim());
        this.freshnessMs=Math.max(200,freshnessMs);
        this.accounts=accounts==null ? Set.of():Arrays.stream(accounts.split(",")).map(String::trim).filter(a -> !a.isEmpty()).collect(java.util.stream.Collectors.toUnmodifiableSet());
        this.rateLimit=Math.max(1,rateLimit);this.rateWindowMs=Math.max(1000,rateWindowMs);this.tokens=this.rateLimit;
        this.calls=new Semaphore(Math.max(1,maxConcurrent));
        // A small fixed pool: the default HttpClient executor grows a thread per exchange.
        var threads=Executors.newFixedThreadPool(2,r -> { var t=new Thread(r,"lhc-http");t.setDaemon(true);return t; });
        this.http=HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(3)).followRedirects(HttpClient.Redirect.NEVER).executor(threads).build();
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
    static boolean admin(HttpServletRequest request) {
        return request.getAttribute("roomAccount") instanceof AuthService.Account a && !a.disabled() && a.role()==Role.ADMIN;
    }
    /** LHC cameras are for administrators and the accounts listed in room.lhc.accounts (one LHC token serves the whole server). */
    void requireAccount(HttpServletRequest request) {
        requireConfigured();
        if(admin(request) || request.getAttribute("roomAccount") instanceof AuthService.Account a && !a.disabled() && accounts.contains(a.username()))return;
        throw new ApiErrors.Coded(HttpStatus.FORBIDDEN,"LHC_FORBIDDEN_ACCOUNT","LHC cameras are available to administrators and to accounts the administrator allowed.",false);
    }
    /** A revision from LHC as stored by us (1-256 characters); longer is outside the contract we support. */
    static String revision(JsonNode node) {
        if(node==null || !node.isTextual() || node.asText().isBlank())return null;
        if(node.asText().length()>256)throw new ApiErrors.Coded(HttpStatus.BAD_GATEWAY,"LHC_CONTRACT_UNSUPPORTED","LHC sent a revision longer than 256 characters.",false);
        return node.asText();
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
    private static final class TooLarge extends IOException { TooLarge() { super("too large",null); } }
    /** Collects a response body up to {@code limit} bytes; a larger body cancels the exchange. */
    private static final class Capped implements HttpResponse.BodySubscriber<byte[]> {
        private final int limit;private final ByteArrayOutputStream out=new ByteArrayOutputStream();private final CompletableFuture<byte[]> result=new CompletableFuture<>();private Flow.Subscription subscription;
        Capped(int limit) { this.limit=limit; }
        @Override public CompletionStage<byte[]> getBody() { return result; }
        @Override public void onSubscribe(Flow.Subscription s) { subscription=s;s.request(Long.MAX_VALUE); }
        @Override public void onNext(List<ByteBuffer> items) {
            if(result.isDone())return;
            for(var item:items) {
                int n=item.remaining();
                if(out.size()+n>limit) { subscription.cancel();result.completeExceptionally(new TooLarge());return; }
                byte[] bytes=new byte[n];item.get(bytes);out.write(bytes,0,n);
            }
        }
        @Override public void onError(Throwable error) { result.completeExceptionally(error); }
        @Override public void onComplete() { result.complete(out.toByteArray()); }
    }
    static ApiErrors.Coded busy() {
        return new ApiErrors.Coded(HttpStatus.SERVICE_UNAVAILABLE,"LHC_BUSY","The room service is busy with other LHC requests. Retry shortly.",true).retryAfter(1);
    }
    /** Token bucket over every request this server sends to LHC (LHC allows 60 per 10 s per client; we stay below). */
    private synchronized void take() {
        long now=System.nanoTime();
        tokens=Math.min(rateLimit,tokens+(now-refilledAt)/1e6*rateLimit/rateWindowMs);refilledAt=now;
        if(tokens<1)throw new ApiErrors.Coded(HttpStatus.TOO_MANY_REQUESTS,"RATE_LIMITED","Too many LHC requests from this server. Wait a moment and retry.",true)
                .retryAfter(Math.max(1,(long)Math.ceil((1-tokens)*rateWindowMs/rateLimit/1000)));
        tokens-=1;
    }
    private Reply send(String method,String path,String body,int limit) {
        requireConfigured();
        try { if(!calls.tryAcquire(QUEUE_WAIT_MS,TimeUnit.MILLISECONDS))throw busy(); }
        catch(InterruptedException e) { Thread.currentThread().interrupt();throw new ApiErrors.Coded(HttpStatus.SERVICE_UNAVAILABLE,"LHC_UNAVAILABLE","The LHC request was interrupted.",true); }
        try {
            for(int attempt=0;;attempt++) {
                String bearer=token(attempt>0);take();
                var builder=HttpRequest.newBuilder(URI.create(base+path)).timeout(Duration.ofSeconds(5)).header("Authorization","Bearer "+bearer)
                        .header("Accept","snapshot".equals(path.substring(path.lastIndexOf('/')+1)) ? "image/jpeg":"application/json");
                if(body!=null)builder.header("Content-Type","application/json").method(method,HttpRequest.BodyPublishers.ofString(body));
                else builder.method(method,HttpRequest.BodyPublishers.noBody());
                // One deadline for headers and body: a peer trickling bytes cannot hold a request thread.
                var future=http.sendAsync(builder.build(),info -> new Capped(limit));
                HttpResponse<byte[]> response;
                try { response=future.get(DEADLINE_MS,TimeUnit.MILLISECONDS); }
                catch(TimeoutException e) {
                    future.cancel(true);throw new ApiErrors.Coded(HttpStatus.SERVICE_UNAVAILABLE,"LHC_UNAVAILABLE","The LHC service did not answer in time. Retry shortly.",true);
                } catch(ExecutionException e) {
                    for(Throwable cause=e.getCause();cause!=null;cause=cause.getCause()) {
                        if(cause instanceof TooLarge)throw new ApiErrors.Coded(HttpStatus.BAD_GATEWAY,"LHC_CONTRACT_UNSUPPORTED","The LHC response is too large.",false);
                        if(cause instanceof HttpTimeoutException)throw new ApiErrors.Coded(HttpStatus.SERVICE_UNAVAILABLE,"LHC_UNAVAILABLE","The LHC service did not answer in time. Retry shortly.",true);
                    }
                    throw new ApiErrors.Coded(HttpStatus.BAD_GATEWAY,"LHC_UNAVAILABLE","The LHC service is unreachable. Retry shortly.",true);
                } catch(InterruptedException e) {
                    future.cancel(true);Thread.currentThread().interrupt();throw new ApiErrors.Coded(HttpStatus.SERVICE_UNAVAILABLE,"LHC_UNAVAILABLE","The LHC request was interrupted.",true);
                }
                // A 401 right after the admin replaced the token file within the same timestamp: read the file once more and retry.
                if(response.statusCode()==401 && attempt==0)continue;
                if(response.statusCode()>=300)throw failure(response.statusCode(),response.headers(),response.body());
                return new Reply(response.statusCode(),response.headers(),response.body());
            }
        } finally { calls.release(); }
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

    /** GET of contract JSON; {@code fresh=false} may answer from a cache of at most {@link #CACHE_MS} (browser polling of many tabs). */
    private JsonNode get(String path,boolean fresh) {
        if(!fresh) { var hit=cache.get(path);if(hit!=null && System.currentTimeMillis()-hit.at()<CACHE_MS)return hit.node(); }
        var node=parse(send("GET",path,null,MAX_JSON).body());
        cache.put(path,new Cached(node,System.currentTimeMillis()));
        return node;
    }
    JsonNode rooms() { return get("/rooms",false); }
    JsonNode cameras(String room,boolean onlineOnly) { return get("/rooms/"+room(room)+"/cameras"+(onlineOnly ? "?status=online":""),false); }
    JsonNode camera(String room,String camera) { return get("/rooms/"+room(room)+"/cameras/"+camera(camera),false); }
    /** Current camera state; localization and floor-point checks need it uncached. */
    JsonNode state(String room,String camera) { return state(room,camera,true); }
    JsonNode state(String room,String camera,boolean fresh) { return get("/rooms/"+room(room)+"/cameras/"+camera(camera)+"/state",fresh); }
    JsonNode createStream(String room,String camera) {
        return parse(send("POST","/rooms/"+room(room)+"/cameras/"+camera(camera)+"/stream-session","{\"preferred_transport\":\"webrtc\"}",MAX_JSON).body());
    }
    void closeStream(String room,String camera,String session) {
        if(session==null || !session.matches("[A-Za-z0-9_-]{1,128}"))throw new ApiErrors.Coded(HttpStatus.BAD_REQUEST,"INVALID_LHC_ID","Invalid stream session id.",false);
        send("DELETE","/rooms/"+room(room)+"/cameras/"+camera(camera)+"/stream-session/"+session,null,MAX_JSON);
    }
    /**
     * Latest frame of a camera. {@code newFrame=false} (browser preview) may return the frame (or the failure) of the last second, and the
     * last frame when another request for this camera is under way; {@code newFrame=true} (localization) waits until LHC can deliver a new one.
     */
    Snapshot snapshot(String room,String camera,boolean newFrame) {
        String key=room(room)+"/"+camera(camera);requireConfigured();
        Slot slot=slots.computeIfAbsent(key,k -> new Slot());
        boolean locked;
        try { locked=slot.lock.tryLock(newFrame ? LOCATE_WAIT_MS:PREVIEW_WAIT_MS,TimeUnit.MILLISECONDS); }
        catch(InterruptedException e) { Thread.currentThread().interrupt();throw new ApiErrors.Coded(HttpStatus.SERVICE_UNAVAILABLE,"LHC_UNAVAILABLE","The LHC request was interrupted.",true); }
        if(!locked) {
            var cached=slot.last;
            if(!newFrame && cached!=null && System.currentTimeMillis()-cached.receivedAt()<5000)return cached;
            throw busy();
        }
        try {
            long since=System.currentTimeMillis()-slot.lastAt;
            if(since<SNAPSHOT_SPACING_MS) {
                if(!newFrame && slot.last!=null)return slot.last;
                if(!newFrame && slot.failure!=null)throw slot.failure;
                try { Thread.sleep(SNAPSHOT_SPACING_MS-since); }
                catch(InterruptedException e) { Thread.currentThread().interrupt();throw new ApiErrors.Coded(HttpStatus.SERVICE_UNAVAILABLE,"LHC_UNAVAILABLE","The LHC request was interrupted.",true); }
            }
            slot.failure=null;Reply reply;
            // Spaced from the end of the previous call: LHC counts from when it received that request, which is no later.
            try { reply=send("GET","/rooms/"+key.replace("/","/cameras/")+"/snapshot",null,MAX_JPEG); }
            catch(ApiErrors.Coded e) { slot.last=null;slot.failure=e;throw e; }
            finally { slot.lastAt=System.currentTimeMillis(); }
            var body=reply.body();
            if(body.length<4 || (body[0]&255)!=255 || (body[1]&255)!=216){ slot.last=null;throw slot.failure=new ApiErrors.Coded(HttpStatus.BAD_GATEWAY,"LHC_CONTRACT_UNSUPPORTED","The LHC snapshot is not a JPEG image.",false); }
            var snapshot=new Snapshot(body,header(reply,"X-Frame-Id"),header(reply,"X-Capture-Timestamp"),header(reply,"X-Timestamp-Source"),
                    header(reply,"X-Geometry-Revision"),header(reply,"X-PTZ-State-Revision"),System.currentTimeMillis());
            slot.last=snapshot;
            return snapshot;
        } finally { slot.lock.unlock(); }
    }
    private static String header(Reply reply,String name) { return reply.headers().firstValue(name).filter(v -> HEADER.matcher(v).matches()).orElse(null); }
}
