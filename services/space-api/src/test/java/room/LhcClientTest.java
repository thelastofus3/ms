package room;

import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;
import org.junit.jupiter.api.*;
import org.junit.jupiter.api.io.TempDir;
import org.slf4j.LoggerFactory;
import org.springframework.http.HttpStatus;
import java.nio.file.*;
import java.nio.file.attribute.FileTime;
import java.time.*;
import java.util.*;
import java.util.concurrent.*;
import static org.junit.jupiter.api.Assertions.*;

class LhcClientTest {
    @TempDir Path dir;
    LhcTestServer server;Path tokenFile;String token;LhcClient client;
    final ListAppender<ILoggingEvent> logs=new ListAppender<>();

    @BeforeEach void start() throws Exception {
        server=new LhcTestServer();token=server.demoToken();tokenFile=dir.resolve("lhc-token");Files.writeString(tokenFile,token+"\n");
        client=new LhcClient(server.baseUrl(),tokenFile.toString(),2000);
        logs.start();((Logger)LoggerFactory.getLogger(Logger.ROOT_LOGGER_NAME)).addAppender(logs);
    }
    @AfterEach void stop() {
        ((Logger)LoggerFactory.getLogger(Logger.ROOT_LOGGER_NAME)).detachAppender(logs);server.close();
        for(var event:logs.list)assertFalse(event.getFormattedMessage().contains(token),"token logged");
    }
    static ApiErrors.Coded coded(HttpStatus status,String code,org.junit.jupiter.api.function.Executable call) {
        var error=assertThrows(ApiErrors.Coded.class,call);
        assertEquals(status,error.getStatusCode(),error.code);assertEquals(code,error.code);
        return error;
    }

    @Test void notConfiguredOrUnsafeBaseUrlsDisableEverything() {
        coded(HttpStatus.NOT_FOUND,"LHC_NOT_CONFIGURED",() -> new LhcClient("",tokenFile.toString(),2000).rooms());
        coded(HttpStatus.NOT_FOUND,"LHC_NOT_CONFIGURED",() -> new LhcClient(server.baseUrl(),"",2000).rooms());
        assertFalse(new LhcClient("http://lhc.example.org/api/digital-twin/v1",tokenFile.toString(),2000).configured());
        assertFalse(new LhcClient("https://user:pw@lhc.example.org/api",tokenFile.toString(),2000).configured());
        assertFalse(new LhcClient("https://lhc.example.org/api?x=1",tokenFile.toString(),2000).configured());
        assertTrue(new LhcClient("https://lhc.example.org/api/digital-twin/v1",tokenFile.toString(),2000).configured());
        assertTrue(new LhcClient("http://localhost:8765/api/digital-twin/v1/",tokenFile.toString(),2000).configured());
    }
    @Test void listsRoomsAndCamerasWithTheBearerTokenOnly() {
        var rooms=client.rooms();
        assertEquals(1,rooms.path("schema_version").asInt());assertEquals("room-1",rooms.path("rooms").get(0).path("room_id").asText());
        assertEquals(2,client.cameras("room-1",false).path("cameras").size());
        assertEquals(1,client.cameras("room-1",true).path("cameras").size());
        assertEquals("ptz",client.state("room-1","cam-1").path("kind").asText());
        assertEquals("cam-3",client.camera("room-2","cam-3").path("camera_id").asText());
        coded(HttpStatus.NOT_FOUND,"NOT_FOUND",() -> client.state("room-1","cam-3"));
        coded(HttpStatus.BAD_REQUEST,"INVALID_LHC_ID",() -> client.state("room-1","../rooms"));
        coded(HttpStatus.BAD_REQUEST,"INVALID_LHC_ID",() -> client.cameras("room-01",false));
        for(var r:server.requests()) { assertTrue(r.bearer());assertTrue(r.query()==null || r.query().equals("status=online")); }
    }
    @Test void snapshotsCarryTheContractHeadersAndAreSpacedPerCamera() {
        var first=client.snapshot("room-2","cam-3",false);
        assertEquals(255,first.jpeg()[0]&255);assertNotNull(first.frameId());assertEquals("ingest",first.timestampSource());assertEquals("mock-g0",first.geometryRevision());
        assertNotNull(Instant.parse(first.capturedAt()));
        assertSame(first,client.snapshot("room-2","cam-3",false),"a preview within a second reuses the last frame");
        long before=System.nanoTime();var second=client.snapshot("room-2","cam-3",true);
        assertTrue(Duration.ofNanos(System.nanoTime()-before).toMillis()>=900);
        assertNotEquals(first.frameId(),second.frameId());
        assertEquals(2,server.requests().stream().filter(r -> r.path().endsWith("/snapshot")).count());
        assertEquals("mock-p0-0",client.snapshot("room-1","cam-1",true).ptzStateRevision());
    }
    @Test void lhcFailuresMapToCodedErrorsWithoutLhcDetails() {
        var offline=coded(HttpStatus.SERVICE_UNAVAILABLE,"CAMERA_OFFLINE",() -> client.snapshot("room-1","cam-2",true));assertTrue(offline.retryable);
        coded(HttpStatus.SERVICE_UNAVAILABLE,"SOURCE_TIMEOUT",() -> client.snapshot("room-2","cam-4",true));
        server.frameAge("cam-3",Duration.ofSeconds(3));
        var stale=coded(HttpStatus.SERVICE_UNAVAILABLE,"FRAME_STALE",() -> client.snapshot("room-2","cam-3",true));assertTrue(stale.retryable);
        coded(HttpStatus.CONFLICT,"STREAM_UNSUPPORTED",() -> client.createStream("room-2","cam-3"));
        coded(HttpStatus.NOT_FOUND,"NOT_FOUND",() -> client.closeStream("room-2","cam-3","s-1"));
        var limited=new LhcClient(server.baseUrl(),write("limited",server.limitedToken()).toString(),2000);
        coded(HttpStatus.BAD_GATEWAY,"LHC_FORBIDDEN",() -> limited.snapshot("room-2","cam-3",true));
        server.requestLimit(0);
        var rate=coded(HttpStatus.TOO_MANY_REQUESTS,"RATE_LIMITED",() -> client.rooms());
        assertTrue(rate.retryable);assertEquals("1",rate.getHeaders().getFirst("Retry-After"));
        String port=server.baseUrl().replaceAll(".*:(\\d+)/.*","$1");
        for(var e:List.of(offline,stale,rate)) { assertFalse(e.getReason().contains(port));assertFalse(e.getReason().contains("127.0.0.1")); }
        server.close();
        var down=coded(HttpStatus.BAD_GATEWAY,"LHC_UNAVAILABLE",() -> client.state("room-2","cam-3"));
        assertFalse(down.getReason().contains(port));
    }
    @Test void aRejectedTokenIsBadGatewayNotOurUnauthorized() {
        server.revoke(token);
        var error=coded(HttpStatus.BAD_GATEWAY,"LHC_UNAUTHORIZED",() -> client.rooms());
        assertEquals("LHC token rejected. Ask the administrator to renew the LHC access token.",error.getReason());
        assertEquals(2,server.requests().size(),"the token file is read again once after a 401");
    }
    @Test void aReplacedTokenFileIsPickedUpWithoutRestart() throws Exception {
        // state() is never answered from the cache, so every call reaches LHC.
        client.state("room-2","cam-3");
        server.revoke(token);String next=server.demoToken();
        Files.writeString(tokenFile,next);Files.setLastModifiedTime(tokenFile,FileTime.from(Instant.now().plusSeconds(5)));
        assertEquals(1,client.state("room-2","cam-3").path("schema_version").asInt());
        // Same timestamp and length: the 401 makes the client re-read the file.
        server.revoke(next);String third=server.demoToken();var time=Files.getLastModifiedTime(tokenFile);
        Files.writeString(tokenFile,third);Files.setLastModifiedTime(tokenFile,time);
        assertEquals(1,client.state("room-2","cam-3").path("schema_version").asInt());
        for(var event:logs.list)assertFalse(event.getFormattedMessage().contains(next) || event.getFormattedMessage().contains(third));
    }
    @Test void aMissingTokenFileIsReportedWithoutItsContent() throws Exception {
        Files.delete(tokenFile);
        var error=coded(HttpStatus.BAD_GATEWAY,"LHC_TOKEN_UNAVAILABLE",() -> client.rooms());
        assertFalse(error.getReason().contains(dir.toString()));
        Files.writeString(tokenFile,"not a token\n");
        coded(HttpStatus.BAD_GATEWAY,"LHC_TOKEN_UNAVAILABLE",() -> client.rooms());
        assertTrue(server.requests().isEmpty());
        assertFalse(logs.list.isEmpty());
    }

    @Test void listAndStateAnswersAreCachedBrieflyPerPath() throws Exception {
        client.rooms();client.rooms();client.cameras("room-1",false);client.cameras("room-1",true);client.state("room-1","cam-1",false);client.state("room-1","cam-1",false);
        assertEquals(4,server.requests().size(),"rooms once, both camera filters, state once");
        client.state("room-1","cam-1");
        assertEquals(5,server.requests().size(),"localization reads state uncached");
        Thread.sleep(LhcClient.CACHE_MS+100);client.rooms();
        assertEquals(6,server.requests().size());
    }
    @Test void allLhcCallsShareOneTokenBucket() {
        var limited=new LhcClient(server.baseUrl(),tokenFile.toString(),2000,"",3,10000,4);
        for(int i=0;i<3;i++)limited.state("room-2","cam-3");
        var rate=coded(HttpStatus.TOO_MANY_REQUESTS,"RATE_LIMITED",() -> limited.state("room-2","cam-3"));
        assertTrue(rate.retryable);assertEquals("4",rate.getHeaders().getFirst("Retry-After"));
        assertEquals(3,server.requests().size(),"the refused call never reached LHC");
        @SuppressWarnings("unchecked") var body=(Map<String,Object>)new ApiErrors().coded(rate).getBody();
        assertEquals(4L,body.get("retryAfterSeconds"));assertEquals("RATE_LIMITED",body.get("code"));
    }
    @Test void slowLhcAnswersAreCutAtTheDeadline() {
        server.responseDelay(Duration.ofSeconds(8));
        long start=System.nanoTime();
        var slow=coded(HttpStatus.SERVICE_UNAVAILABLE,"LHC_UNAVAILABLE",() -> client.state("room-2","cam-3"));
        assertTrue(slow.retryable);assertTrue(Duration.ofNanos(System.nanoTime()-start).toMillis()<LhcClient.DEADLINE_MS+1000);
    }
    @Test void concurrentCallsAreCappedAndBusyCallsAnswerRetryable() throws Exception {
        var single=new LhcClient(server.baseUrl(),tokenFile.toString(),2000,"",50,10000,1);
        server.responseDelay(Duration.ofMillis(2500));
        var first=CompletableFuture.runAsync(() -> single.state("room-2","cam-3"));
        Thread.sleep(200);
        var busy=coded(HttpStatus.SERVICE_UNAVAILABLE,"LHC_BUSY",() -> single.state("room-1","cam-1"));
        assertTrue(busy.retryable);assertEquals("1",busy.getHeaders().getFirst("Retry-After"));
        first.get(10,TimeUnit.SECONDS);
    }
    @Test void aCameraBeingFetchedServesItsLastFrameOrBusy() throws Exception {
        server.responseDelay(Duration.ofMillis(2500));
        var first=CompletableFuture.supplyAsync(() -> client.snapshot("room-2","cam-3",false));
        Thread.sleep(200);
        long start=System.nanoTime();
        coded(HttpStatus.SERVICE_UNAVAILABLE,"LHC_BUSY",() -> client.snapshot("room-2","cam-3",false));
        assertTrue(Duration.ofNanos(System.nanoTime()-start).toMillis()<2300,"waits about 1.5 s, not for the whole fetch");
        var frame=first.get(10,TimeUnit.SECONDS);
        Thread.sleep(LhcClient.SNAPSHOT_SPACING_MS);
        var second=CompletableFuture.supplyAsync(() -> client.snapshot("room-2","cam-3",false));
        Thread.sleep(200);
        assertSame(frame,client.snapshot("room-2","cam-3",false),"while the next fetch runs, the last frame is served");
        assertNotSame(frame,second.get(10,TimeUnit.SECONDS));
    }
    @Test void aFailedSnapshotIsRepeatedWithinTheSpacingWindowWithoutAskingLhc() {
        var first=coded(HttpStatus.SERVICE_UNAVAILABLE,"SOURCE_TIMEOUT",() -> client.snapshot("room-2","cam-4",false));
        assertSame(first,coded(HttpStatus.SERVICE_UNAVAILABLE,"SOURCE_TIMEOUT",() -> client.snapshot("room-2","cam-4",false)));
        assertEquals(1,server.requests().size());
    }

    Path write(String name,String value) {
        try { var path=dir.resolve(name);Files.writeString(path,value);return path; } catch(Exception e) { throw new IllegalStateException(e); }
    }
}
