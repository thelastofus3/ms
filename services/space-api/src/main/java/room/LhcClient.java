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
 * no LHC addresses, URLs or LHC message texts reach the browser. LHC allows 13 snapshots per camera per second and 800 requests per 10 s
 * (per client, and this API is one client for all users; real cameras give 10-12 distinct frames/s): snapshots of a camera are spaced by
 * {@code snapshot-interval-ms} from the end of the previous fetch, and the proxy serves the last frame (or the last failure) within that
 * window. Snapshots are only held in memory (the last one per camera), never written anywhere: they may show people.
 * The LHC host shares a 128-task cgroup with Postgres/MinIO/SSH, so every call is bounded: a whole-request deadline
 * (body included, size-capped), at most {@code max-concurrent} calls in flight (503 LHC_BUSY; one of them is kept for locating and fresh
 * /state reads, so browser polling cannot starve them), a token bucket over all LHC calls (429 RATE_LIMITED with Retry-After), 1.5 s
 * caches of list/state answers, and bounded per-camera state. A preview whose camera is being fetched gets the last frame at once.
 * A PTZ camera with {@code ptz.source=commanded} (LHC reports where it was sent, not where it is; {@code moving} is always null) counts
 * as still only after its commanded state revision has been unchanged for {@code ptz-settle-ms} and two frames taken afterwards, at least
 * {@code ptz-verify-gap-ms} apart, show the same view ({@link #verifyCommanded}).
 * Only administrators and the usernames in {@code room.lhc.accounts} may use LHC cameras (403 LHC_FORBIDDEN_ACCOUNT otherwise).
 */
@Component
public class LhcClient {
    static final Pattern ROOM_ID=Pattern.compile("^room-[1-9][0-9]{0,8}$"),CAMERA_ID=Pattern.compile("^cam-[1-9][0-9]{0,8}$");
    static final long CACHE_MS=1500,DEADLINE_MS=6000,PREVIEW_WAIT_MS=1500,QUEUE_WAIT_MS=1000;
    private static final int MAX_JSON=1<<20,MAX_JPEG=8<<20,MAX_CAMERAS=64,MAX_CACHED=128;
    private static final Pattern TOKEN=Pattern.compile("[A-Za-z0-9._~+/=-]{16,4096}"),HEADER=Pattern.compile("[\\x21-\\x7e]{1,256}");
    private final URI base;
    private final Path tokenFile;
    final long freshnessMs;
    private final HttpClient http;
    private final ObjectMapper json=new ObjectMapper();
    private volatile String token;private volatile java.nio.file.attribute.FileTime tokenTime;private volatile long tokenSize=-1;
    final Set<String> accounts;
    /**
     * Rates and gates: snapshot spacing per camera, the browser's tracking rate, the gap between the two locate frames, how long a commanded
     * PTZ revision must stay unchanged, the gap of its two verification frames and their largest allowed difference (median tile difference,
     * grey levels 0-255), and the pan/tilt (device units) that still counts as one measured pose ({@link PtzPose#same}).
     */
    record Settings(String accounts,int rateLimit,long rateWindowMs,int maxConcurrent,long snapshotIntervalMs,int trackingFps,long locateGapMs,long settleMs,long verifyGapMs,double stillThreshold,double poseTolerance) {
        static Settings defaults() { return new Settings("",600,10000,8,100,5,300,12000,1000,6,0.2); }
        Settings rates(String accounts,int rateLimit,long rateWindowMs,int maxConcurrent) { return new Settings(accounts,rateLimit,rateWindowMs,maxConcurrent,snapshotIntervalMs,trackingFps,locateGapMs,settleMs,verifyGapMs,stillThreshold,poseTolerance); }
        Settings ptz(long settleMs,long verifyGapMs,double stillThreshold) { return new Settings(accounts,rateLimit,rateWindowMs,maxConcurrent,snapshotIntervalMs,trackingFps,locateGapMs,settleMs,verifyGapMs,stillThreshold,poseTolerance); }
        Settings snapshots(long snapshotIntervalMs,long locateGapMs) { return new Settings(accounts,rateLimit,rateWindowMs,maxConcurrent,snapshotIntervalMs,trackingFps,locateGapMs,settleMs,verifyGapMs,stillThreshold,poseTolerance); }
        Settings tolerance(double poseTolerance) { return new Settings(accounts,rateLimit,rateWindowMs,maxConcurrent,snapshotIntervalMs,trackingFps,locateGapMs,settleMs,verifyGapMs,stillThreshold,poseTolerance); }
    }
    final Settings settings;
    final long snapshotSpacingMs,locateWaitMs;
    /** Calls in flight: {@code calls} for everyone, {@code reserved} (one permit) only for locating and fresh /state reads. */
    private final Semaphore calls,reserved;
    private final int rateLimit;private final long rateWindowMs;private double tokens;private long refilledAt=System.nanoTime();
    private final Map<String,Slot> slots=lru(MAX_CAMERAS);
    private final Map<String,Cached> cache=lru(MAX_CACHED);
    /** Commanded PTZ pose per camera: its state revision and when this server first saw it ({@link System#nanoTime}: wall clock jumps do not settle it). */
    private record Commanded(String revision,long since) {}
    private final Map<String,Commanded> commanded=lru(MAX_CAMERAS);
    private record Cached(JsonNode node,long at) {}
    /** Per-camera snapshot state: one fetch at a time, the last frame or failure served within the spacing window. */
    private static final class Slot { final ReentrantLock lock=new ReentrantLock();volatile Snapshot last;volatile long lastAt;volatile ApiErrors.Coded failure; }
    private static <V> Map<String,V> lru(int max) {
        return Collections.synchronizedMap(new LinkedHashMap<>(16,0.75f,true) { @Override protected boolean removeEldestEntry(Map.Entry<String,V> eldest) { return size()>max; } });
    }

    record Snapshot(byte[] jpeg,String frameId,String capturedAt,String timestampSource,String geometryRevision,String ptzStateRevision,long receivedAt) {}

    LhcClient(String baseUrl,String tokenFile,long freshnessMs) { this(baseUrl,tokenFile,freshnessMs,Settings.defaults()); }
    LhcClient(String baseUrl,String tokenFile,long freshnessMs,String accounts,int rateLimit,long rateWindowMs,int maxConcurrent) {
        this(baseUrl,tokenFile,freshnessMs,Settings.defaults().rates(accounts,rateLimit,rateWindowMs,maxConcurrent));
    }
    @Autowired
    public LhcClient(@Value("${room.lhc.base-url:}") String baseUrl,@Value("${room.lhc.token-file:}") String tokenFile,@Value("${room.lhc.freshness-ms:2000}") long freshnessMs,
            @Value("${room.lhc.accounts:}") String accounts,@Value("${room.lhc.rate-limit:600}") int rateLimit,@Value("${room.lhc.rate-window-ms:10000}") long rateWindowMs,
            @Value("${room.lhc.max-concurrent:8}") int maxConcurrent,@Value("${room.lhc.snapshot-interval-ms:100}") long snapshotIntervalMs,@Value("${room.lhc.tracking-fps:5}") int trackingFps,
            @Value("${room.lhc.locate-gap-ms:300}") long locateGapMs,@Value("${room.lhc.ptz-settle-ms:12000}") long settleMs,@Value("${room.lhc.ptz-verify-gap-ms:1000}") long verifyGapMs,
            @Value("${room.lhc.ptz-still-threshold:6}") double stillThreshold,@Value("${room.lhc.ptz-pose-tolerance:0.2}") double poseTolerance) {
        this(baseUrl,tokenFile,freshnessMs,new Settings(accounts,rateLimit,rateWindowMs,maxConcurrent,snapshotIntervalMs,trackingFps,locateGapMs,settleMs,verifyGapMs,stillThreshold,poseTolerance));
    }
    LhcClient(String baseUrl,String tokenFile,long freshnessMs,Settings settings) {
        this.base=baseUrl==null || baseUrl.isBlank() ? null:baseUri(baseUrl.trim());
        this.tokenFile=tokenFile==null || tokenFile.isBlank() || base==null ? null:Path.of(tokenFile.trim());
        this.freshnessMs=Math.max(200,freshnessMs);
        String accounts=settings.accounts();
        this.accounts=accounts==null ? Set.of():Arrays.stream(accounts.split(",")).map(String::trim).filter(a -> !a.isEmpty()).collect(java.util.stream.Collectors.toUnmodifiableSet());
        // LHC allows 13 snapshots per camera per second: never closer than 80 ms. The browser tracks at 1-10 frames/s.
        this.settings=new Settings(accounts,Math.max(1,settings.rateLimit()),Math.max(1000,settings.rateWindowMs()),Math.max(1,settings.maxConcurrent()),Math.max(80,settings.snapshotIntervalMs()),
                Math.max(1,Math.min(10,settings.trackingFps())),Math.max(0,settings.locateGapMs()),Math.max(0,settings.settleMs()),Math.max(0,settings.verifyGapMs()),settings.stillThreshold(),
                Double.isFinite(settings.poseTolerance()) ? Math.max(0,settings.poseTolerance()):0.2);
        this.snapshotSpacingMs=this.settings.snapshotIntervalMs();this.locateWaitMs=DEADLINE_MS+snapshotSpacingMs+1000;
        this.rateLimit=this.settings.rateLimit();this.rateWindowMs=this.settings.rateWindowMs();this.tokens=this.rateLimit;
        int max=this.settings.maxConcurrent();
        this.calls=new Semaphore(max>1 ? max-1:1);this.reserved=new Semaphore(max>1 ? 1:0);
        // A small fixed pool: the default HttpClient executor grows a thread per exchange.
        var threads=Executors.newFixedThreadPool(2,r -> { var t=new Thread(r,"lhc-http");t.setDaemon(true);return t; });
        // HTTP/1.1 keep-alive: the client pools connections, so polling reuses one per in-flight call instead of reconnecting (LHC asks for that).
        this.http=HttpClient.newBuilder().version(HttpClient.Version.HTTP_1_1).connectTimeout(Duration.ofSeconds(3)).followRedirects(HttpClient.Redirect.NEVER).executor(threads).build();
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
    /** Token bucket over every request this server sends to LHC (LHC allows 800 per 10 s per client; we stay below). */
    private synchronized void take() {
        long now=System.nanoTime();
        tokens=Math.min(rateLimit,tokens+(now-refilledAt)/1e6*rateLimit/rateWindowMs);refilledAt=now;
        if(tokens<1)throw new ApiErrors.Coded(HttpStatus.TOO_MANY_REQUESTS,"RATE_LIMITED","Too many LHC requests from this server. Wait a moment and retry.",true)
                .retryAfter(Math.max(1,(long)Math.ceil((1-tokens)*rateWindowMs/rateLimit/1000)));
        tokens-=1;
    }
    /** {@code priority}: locating and fresh /state reads, which may also take the reserved permit. */
    private Reply send(String method,String path,String body,int limit,boolean priority) {
        requireConfigured();
        Semaphore held;
        try {
            if(calls.tryAcquire())held=calls;
            else if(priority && reserved.tryAcquire())held=reserved;
            else if(calls.tryAcquire(QUEUE_WAIT_MS,TimeUnit.MILLISECONDS))held=calls;
            else throw busy();
        }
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
        } finally { held.release(); }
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
        var node=parse(send("GET",path,null,MAX_JSON,fresh).body());
        cache.put(path,new Cached(node,System.currentTimeMillis()));
        if(node.path("cameras").isArray())node.path("cameras").forEach(this::observe);
        else if(node.has("camera_id"))observe(node);
        return node;
    }
    /** Notes when a commanded PTZ pose was first seen (every fresh /cameras or /state answer counts, so the browser's polling keeps it current). */
    private void observe(JsonNode camera) {
        var ptz=camera.path("ptz");
        if(!"commanded".equals(ptz.path("source").asText()) || !camera.path("room_id").isTextual() || !camera.path("camera_id").isTextual())return;
        String revision=ptz.path("state_revision").isTextual() ? ptz.path("state_revision").asText():null;
        if(revision==null || revision.isBlank() || revision.length()>256)return;
        long now=System.nanoTime();
        commanded.compute(camera.path("room_id").asText()+"/"+camera.path("camera_id").asText(),(k,old) -> old!=null && old.revision().equals(revision) ? old:new Commanded(revision,now));
    }
    /** How long the commanded revision of a camera has been unchanged as far as this server knows (0 when it is new or another one). */
    long commandedForMs(String room,String camera,String revision) {
        var seen=commanded.get(room+"/"+camera);
        return seen==null || !seen.revision().equals(revision) ? 0:Math.max(0,(System.nanoTime()-seen.since())/1_000_000);
    }
    /** Wall-clock time (epoch ms) from which frames of a commanded camera show its settled pose; Long.MAX_VALUE while unknown. */
    long settledAtMs(String room,String camera,String revision) {
        var seen=commanded.get(room+"/"+camera);
        if(seen==null || !seen.revision().equals(revision))return Long.MAX_VALUE;
        return System.currentTimeMillis()-(System.nanoTime()-seen.since())/1_000_000+settings.settleMs();
    }
    /** How long a measured PTZ camera's unknown/transient telemetry (moving=null, another revision for 1-3 s) is read again. */
    static final long TRANSIENT_MS=3000;
    /**
     * Fresh /state; while a measured PTZ camera reports neither still nor moving (LHC's 1-3 s telemetry transient after idle polling), it is
     * read again every 0.5 s for up to {@link #TRANSIENT_MS}. Returns the last answer, settled or not.
     */
    JsonNode settledState(String room,String camera) {
        var state=state(room,camera);
        long end=System.nanoTime()+TRANSIENT_MS*1_000_000;
        for(var pose=PtzPose.of(state);pose!=null && !pose.settled() && !Boolean.TRUE.equals(pose.moving()) && System.nanoTime()<end;pose=PtzPose.of(state)) {
            pause(500);state=state(room,camera);
        }
        return state;
    }
    static ApiErrors.Coded settling(long leftMs,String why) {
        long seconds=Math.max(1,(leftMs+999)/1000);
        return new ApiErrors.Coded(HttpStatus.CONFLICT,"CAMERA_MOVING",why+"; waiting for it to settle ("+seconds+" s left).",true).retryAfter(seconds);
    }
    /** Both verification frames and the /state read after them (callers reuse it instead of asking LHC again). */
    record Verified(List<Snapshot> frames,JsonNode state) {}
    /**
     * Proves a commanded PTZ camera still: its commanded revision unchanged for ptz-settle-ms, then two new frames ptz-verify-gap-ms apart
     * that are nearly identical ({@link #difference}), then the same revision again. An image still changing restarts the wait.
     */
    Verified verifyCommanded(String room,String camera,String revision) {
        String key=room(room)+"/"+camera(camera);
        long left=settings.settleMs()-commandedForMs(room,camera,revision);
        if(left>0)throw settling(left,"PTZ was moved recently");
        var first=snapshot(room,camera,true);
        pause(first.receivedAt()+settings.verifyGapMs()-System.currentTimeMillis());
        var second=snapshot(room,camera,true);
        if(difference(first.jpeg(),second.jpeg())>settings.stillThreshold()) {
            commanded.put(key,new Commanded(revision,System.nanoTime()));
            throw settling(settings.settleMs(),"The PTZ camera's image is still changing");
        }
        var after=state(room,camera);
        if(!revision.equals(revision(after.path("ptz").path("state_revision"))))throw settling(settings.settleMs(),"PTZ was moved recently");
        return new Verified(List.of(first,second),after);
    }
    static void pause(long ms) {
        if(ms<=0)return;
        try { Thread.sleep(ms); }
        catch(InterruptedException e) { Thread.currentThread().interrupt();throw new ApiErrors.Coded(HttpStatus.SERVICE_UNAVAILABLE,"LHC_UNAVAILABLE","The LHC request was interrupted.",true); }
    }
    /**
     * How different two frames of one camera are: both scaled to 64x36 grey, the median signed difference of all pixels taken off (an exposure
     * or gain step brightens the whole image, not one place), split into 48 tiles of 8x6 pixels, the median of the tiles' mean absolute
     * differences (grey levels 0-255). The median ignores tiles where people move (up to about half of them); a turned or zoomed camera
     * changes most.
     */
    static double difference(byte[] a,byte[] b) {
        int[] x=grey(a),y=grey(b);int[] signed=new int[x.length];
        for(int i=0;i<x.length;i++)signed[i]=x[i]-y[i];
        int[] sorted=signed.clone();Arrays.sort(sorted);double offset=(sorted[sorted.length/2-1]+sorted[sorted.length/2])/2.0;
        double[] tiles=new double[48];
        for(int t=0;t<48;t++) {
            int tx=t%8*8,ty=t/8*6;double sum=0;
            for(int dy=0;dy<6;dy++)for(int dx=0;dx<8;dx++)sum+=Math.abs(signed[(ty+dy)*64+tx+dx]-offset);
            tiles[t]=sum/48.0;
        }
        Arrays.sort(tiles);return (tiles[23]+tiles[24])/2;
    }
    private static int[] grey(byte[] jpeg) {
        java.awt.image.BufferedImage image;
        try { image=javax.imageio.ImageIO.read(new ByteArrayInputStream(jpeg)); } catch(IOException e) { image=null; }
        if(image==null)throw new ApiErrors.Coded(HttpStatus.BAD_GATEWAY,"INVALID_FRAME","The LHC snapshot could not be decoded.",false);
        var small=new java.awt.image.BufferedImage(64,36,java.awt.image.BufferedImage.TYPE_BYTE_GRAY);var g=small.createGraphics();
        g.setRenderingHint(java.awt.RenderingHints.KEY_INTERPOLATION,java.awt.RenderingHints.VALUE_INTERPOLATION_BILINEAR);g.drawImage(image,0,0,64,36,null);g.dispose();
        return small.getRaster().getPixels(0,0,64,36,(int[])null);
    }
    JsonNode rooms() { return get("/rooms",false); }
    JsonNode cameras(String room,boolean onlineOnly) { return get("/rooms/"+room(room)+"/cameras"+(onlineOnly ? "?status=online":""),false); }
    JsonNode camera(String room,String camera) { return get("/rooms/"+room(room)+"/cameras/"+camera(camera),false); }
    /** Current camera state; localization and floor-point checks need it uncached. */
    JsonNode state(String room,String camera) { return state(room,camera,true); }
    JsonNode state(String room,String camera,boolean fresh) { return get("/rooms/"+room(room)+"/cameras/"+camera(camera)+"/state",fresh); }
    JsonNode createStream(String room,String camera) {
        return parse(send("POST","/rooms/"+room(room)+"/cameras/"+camera(camera)+"/stream-session","{\"preferred_transport\":\"webrtc\"}",MAX_JSON,false).body());
    }
    void closeStream(String room,String camera,String session) {
        if(session==null || !session.matches("[A-Za-z0-9_-]{1,128}"))throw new ApiErrors.Coded(HttpStatus.BAD_REQUEST,"INVALID_LHC_ID","Invalid stream session id.",false);
        send("DELETE","/rooms/"+room(room)+"/cameras/"+camera(camera)+"/stream-session/"+session,null,MAX_JSON,false);
    }
    /**
     * Latest frame of a camera. {@code newFrame=false} (browser preview) may return the frame (or the failure) of the spacing window, and the
     * last frame at once when another request for this camera is under way; {@code newFrame=true} (localization) waits until LHC can deliver
     * a new one.
     */
    Snapshot snapshot(String room,String camera,boolean newFrame) {
        String key=room(room)+"/"+camera(camera);requireConfigured();
        Slot slot=slots.computeIfAbsent(key,k -> new Slot());
        boolean locked=!newFrame && slot.lock.tryLock();
        if(!newFrame && !locked) {
            var cached=slot.last;
            if(cached!=null && System.currentTimeMillis()-cached.receivedAt()<5000)return cached;
        }
        try { if(!locked)locked=slot.lock.tryLock(newFrame ? locateWaitMs:PREVIEW_WAIT_MS,TimeUnit.MILLISECONDS); }
        catch(InterruptedException e) { Thread.currentThread().interrupt();throw new ApiErrors.Coded(HttpStatus.SERVICE_UNAVAILABLE,"LHC_UNAVAILABLE","The LHC request was interrupted.",true); }
        if(!locked) {
            var cached=slot.last;
            if(!newFrame && cached!=null && System.currentTimeMillis()-cached.receivedAt()<5000)return cached;
            throw busy();
        }
        try {
            long since=System.currentTimeMillis()-slot.lastAt;
            if(since<snapshotSpacingMs) {
                if(!newFrame && slot.last!=null)return slot.last;
                if(!newFrame && slot.failure!=null)throw slot.failure;
                pause(snapshotSpacingMs-since);
            }
            slot.failure=null;Reply reply;
            // Spaced from the end of the previous call: LHC counts from when it received that request, which is no later.
            try { reply=send("GET","/rooms/"+key.replace("/","/cameras/")+"/snapshot",null,MAX_JPEG,newFrame); }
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
