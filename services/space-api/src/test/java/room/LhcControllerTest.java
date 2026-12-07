package room;

import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.*;
import org.junit.jupiter.api.io.TempDir;
import org.mockito.ArgumentCaptor;
import org.slf4j.LoggerFactory;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.web.server.ResponseStatusException;
import javax.imageio.ImageIO;
import java.io.ByteArrayInputStream;
import java.nio.file.*;
import java.time.Duration;
import java.util.*;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

class LhcControllerTest {
    @TempDir Path dir;
    LhcTestServer server;String token;LhcClient client;JdbcTemplate db;
    TrackingController tracking;AlignmentController alignments;LhcController proxy;LhcAlignmentController locator;
    final UUID job=UUID.randomUUID();final String owner=UUID.randomUUID().toString();
    final ListAppender<ILoggingEvent> logs=new ListAppender<>();

    @BeforeEach void start() throws Exception {
        server=new LhcTestServer();token=server.demoToken();var file=dir.resolve("token");Files.writeString(file,token);
        client=new LhcClient(server.baseUrl(),file.toString(),1000,LhcClient.Settings.defaults().ptz(600,200,6));
        var source=new JdbcDataSource();source.setURL("jdbc:h2:mem:lhc-"+UUID.randomUUID()+";MODE=PostgreSQL;DB_CLOSE_DELAY=-1");
        db=new JdbcTemplate(source);
        db.execute("CREATE TABLE room_jobs(id uuid PRIMARY KEY,owner text,state text,kind text DEFAULT 'capture')");
        db.execute("CREATE TABLE room_lhc_links(job_id uuid PRIMARY KEY,lhc_room_id text NOT NULL,created_at timestamp DEFAULT now(),updated_at timestamp DEFAULT now())");
        db.execute("CREATE TABLE room_tracking_cameras(id uuid PRIMARY KEY,job_id uuid,lhc_room_id text,lhc_camera_id text)");
        db.update("INSERT INTO room_jobs(id,owner,state) VALUES(?,?,'READY')",job,owner);
        tracking=mock(TrackingController.class);alignments=mock(AlignmentController.class);
        when(tracking.scene(eq(job),eq(owner),any(),anyBoolean())).thenReturn(new TrackingController.Scene(3,null,"m/3"));
        when(tracking.scene(eq(job),argThat(o -> !owner.equals(o)),any(),anyBoolean())).thenThrow(new ResponseStatusException(HttpStatus.NOT_FOUND,"Room resource not found"));
        when(alignments.enqueue(any(),any(),any(),any(),any())).thenAnswer(call -> new LinkedHashMap<String,Object>(Map.of("id",UUID.randomUUID(),"status","queued")));
        proxy=new LhcController(db,client);locator=new LhcAlignmentController(db,client,alignments,tracking);
        logs.start();((Logger)LoggerFactory.getLogger(Logger.ROOT_LOGGER_NAME)).addAppender(logs);
    }
    @AfterEach void stop() {
        ((Logger)LoggerFactory.getLogger(Logger.ROOT_LOGGER_NAME)).detachAppender(logs);server.close();
        for(var event:logs.list)assertFalse(event.getFormattedMessage().contains(token),"token logged");
    }
    /** An administrator (LHC access); {@link #user} for other accounts. */
    MockHttpServletRequest request(String account) { return user(account,"admin-"+account,Role.ADMIN); }
    static MockHttpServletRequest user(String account,String username,Role role) {
        var r=new MockHttpServletRequest();r.setAttribute("roomOwner",account);r.setAttribute("roomAccount",new AuthService.Account(account,username,role,false));return r;
    }
    void link(String room) { proxy.putLink(job,new LhcController.LinkRequest(room),request(owner)); }
    static ApiErrors.Coded coded(HttpStatus status,String code,org.junit.jupiter.api.function.Executable call) { return LhcClientTest.coded(status,code,call); }

    @Test void notConfiguredAnswersLhcNotConfiguredEverywhere() {
        var off=new LhcClient("","",2000);var proxyOff=new LhcController(db,off);var locateOff=new LhcAlignmentController(db,off,alignments,tracking);
        coded(HttpStatus.NOT_FOUND,"LHC_NOT_CONFIGURED",() -> proxyOff.rooms(request(owner)));
        coded(HttpStatus.NOT_FOUND,"LHC_NOT_CONFIGURED",() -> proxyOff.cameras("room-1",null,request(owner)));
        coded(HttpStatus.NOT_FOUND,"LHC_NOT_CONFIGURED",() -> proxyOff.snapshot("room-1","cam-1",request(owner)));
        coded(HttpStatus.NOT_FOUND,"LHC_NOT_CONFIGURED",() -> proxyOff.getLink(job,request(owner)));
        coded(HttpStatus.NOT_FOUND,"LHC_NOT_CONFIGURED",() -> proxyOff.putLink(job,new LhcController.LinkRequest("room-1"),request(owner)));
        coded(HttpStatus.NOT_FOUND,"LHC_NOT_CONFIGURED",() -> locateOff.locate(job,new LhcAlignmentController.Request("cam-3","Cam",null,null),request(owner)));
        var trackingOff=new TrackingController(mock(JdbcTemplate.class),mock(ObjectStorage.class),new ObjectMapper(),mock(PlatformTransactionManager.class),off);
        coded(HttpStatus.NOT_FOUND,"LHC_NOT_CONFIGURED",() -> trackingOff.create(job,new TrackingController.CameraRequest("Cam",3,320,240,List.of(),"lhc","cam-3","mock-g0",null),request(owner)));
        assertTrue(server.requests().isEmpty());
    }
    @Test void listsAndLinksOnlyForTheOwner() {
        assertEquals(2,proxy.rooms(request(owner)).path("rooms").size());
        assertEquals(1,proxy.cameras("room-1","online",request(owner)).path("cameras").size());
        assertThrows(IllegalArgumentException.class,() -> proxy.cameras("room-1","offline",request(owner)));
        coded(HttpStatus.NOT_FOUND,"LHC_NOT_LINKED",() -> proxy.getLink(job,request(owner)));
        link("room-2");
        assertEquals("room-2",proxy.getLink(job,request(owner)).get("lhcRoomId"));
        link("room-1");
        assertEquals("room-1",db.queryForObject("SELECT lhc_room_id FROM room_lhc_links WHERE job_id=?",String.class,job));
        var other=assertThrows(ResponseStatusException.class,() -> proxy.putLink(job,new LhcController.LinkRequest("room-2"),request(UUID.randomUUID().toString())));
        assertEquals(HttpStatus.NOT_FOUND,other.getStatusCode());
        coded(HttpStatus.NOT_FOUND,"NOT_FOUND",() -> link("room-9"));
        coded(HttpStatus.BAD_REQUEST,"INVALID_LHC_ID",() -> link("lab"));
        assertNull(proxy.deleteLink(job,request(owner)).get("lhcRoomId"));
    }
    @Test void snapshotProxyPassesTheFrameHeadersAndNoStore() {
        var response=proxy.snapshot("room-1","cam-1",request(owner));
        assertEquals(HttpStatus.OK,response.getStatusCode());assertEquals("image/jpeg",response.getHeaders().getContentType().toString());
        assertEquals("no-store",response.getHeaders().getCacheControl());
        assertNotNull(response.getHeaders().getFirst("X-Frame-Id"));assertNotNull(response.getHeaders().getFirst("X-Capture-Timestamp"));
        assertEquals("ingest",response.getHeaders().getFirst("X-Timestamp-Source"));assertEquals("mock-g0",response.getHeaders().getFirst("X-Geometry-Revision"));
        assertEquals("mock-p0-0",response.getHeaders().getFirst("X-PTZ-State-Revision"));
        long age=Long.parseLong(response.getHeaders().getFirst("X-Frame-Age-Ms"));assertTrue(age>=150 && age<2000,"frame age "+age);
        assertFalse(response.getHeaders().toString().contains(token));
        coded(HttpStatus.CONFLICT,"STREAM_UNSUPPORTED",() -> proxy.createStream("room-1","cam-1",new LhcController.StreamRequest("webrtc"),request(owner)));
    }
    @Test void locatesFromTheNewestOfTwoDistinctFreshFrames() throws Exception {
        link("room-2");
        var out=locator.locate(job,new LhcAlignmentController.Request("cam-3","Door camera",null,null),request(owner));
        var body=ArgumentCaptor.forClass(AlignmentController.Request.class);var frame=ArgumentCaptor.forClass(byte[].class);var lhc=ArgumentCaptor.forClass(AlignmentController.LhcFrame.class);
        verify(alignments).enqueue(eq(job),eq(owner),body.capture(),frame.capture(),lhc.capture());
        assertEquals(new AlignmentController.LhcFrame("room-2","cam-3","mock-g0",null),lhc.getValue());
        assertEquals("Door camera",body.getValue().name());assertEquals(3,body.getValue().sceneVersion());assertNull(body.getValue().cameraId());
        assertEquals(320,body.getValue().imageWidth());assertEquals(240,body.getValue().imageHeight());
        assertEquals(320,ImageIO.read(new ByteArrayInputStream(frame.getValue())).getWidth());
        @SuppressWarnings("unchecked") var info=(Map<String,Object>)out.get("lhc");@SuppressWarnings("unchecked") var frames=(List<Map<String,Object>>)info.get("frames");
        assertEquals(2,frames.size());assertNotEquals(frames.get(0).get("frameId"),frames.get(1).get("frameId"));
        assertEquals(frames.get(1).get("frameId"),body.getValue().frameId());assertEquals("ingest",frames.get(1).get("timestampSource"));
        assertEquals(2,server.requests().stream().filter(r -> r.path().endsWith("/snapshot") && r.status()==200).count());
        assertTrue(server.requests().stream().noneMatch(r -> r.status()==429));
    }
    @Test void aPtzCameraNeedsMeasuredStillTelemetryAndItsRevisionIsKept() {
        link("room-1");
        locator.locate(job,new LhcAlignmentController.Request("cam-1",null,null,null),request(owner));
        var lhc=ArgumentCaptor.forClass(AlignmentController.LhcFrame.class);
        verify(alignments).enqueue(any(),any(),any(),any(),lhc.capture());assertEquals("mock-p0-0",lhc.getValue().ptzStateRevision());
        server.ptz("cam-1",true,"mock-p1");
        coded(HttpStatus.CONFLICT,"CAMERA_MOVING",() -> locator.locate(job,new LhcAlignmentController.Request("cam-1","PTZ",null,null),request(owner)));
        server.ptz("cam-1",null,null);
        var unknown=coded(HttpStatus.CONFLICT,"CAMERA_MOVING",() -> locator.locate(job,new LhcAlignmentController.Request("cam-1","PTZ",null,null),request(owner)));
        assertTrue(unknown.getReason().startsWith("PTZ state unknown"));
        verify(alignments,times(1)).enqueue(any(),any(),any(),any(),any());
    }
    @Test void theTwoLocateFramesAreTheConfiguredGapApartAndCoveredByTelemetry() {
        link("room-1");
        locator.locate(job,new LhcAlignmentController.Request("cam-1","PTZ",null,null),request(owner));
        var snaps=server.requests().stream().filter(r -> r.path().endsWith("/snapshot")).count();assertEquals(2,snaps);
        @SuppressWarnings("unchecked") var frames=(List<Map<String,Object>>)((Map<String,Object>)locator.locate(job,new LhcAlignmentController.Request("cam-1","PTZ",null,null),request(owner)).get("lhc")).get("frames");
        long gap=java.time.Instant.parse((String)frames.get(1).get("capturedAt")).toEpochMilli()-java.time.Instant.parse((String)frames.get(0).get("capturedAt")).toEpochMilli();
        assertTrue(gap>=280 && gap<1000,"gap "+gap);
        // Telemetry observed before the newest frame does not prove the camera was still when it was taken.
        server.observedLag("cam-1",Duration.ofSeconds(5));   // longer than the 3 s the telemetry is read again for
        var lag=coded(HttpStatus.CONFLICT,"CAMERA_MOVING",() -> locator.locate(job,new LhcAlignmentController.Request("cam-1","PTZ",null,null),request(owner)));
        assertTrue(lag.getReason().contains("telemetry"),lag.getReason());
        verify(alignments,times(2)).enqueue(any(),any(),any(),any(),any());
    }
    @Test void aCommandedPtzIsLocatedOnceSettledAndItsImageHolds() throws Exception {
        link("room-1");server.commanded("cam-1","cmd-7",0.13);
        var early=coded(HttpStatus.CONFLICT,"CAMERA_MOVING",() -> locator.locate(job,new LhcAlignmentController.Request("cam-1","PTZ",null,null),request(owner)));
        assertTrue(early.getReason().contains("waiting for it to settle"));assertNotNull(early.getHeaders().getFirst("Retry-After"));
        Thread.sleep(650);
        locator.locate(job,new LhcAlignmentController.Request("cam-1","PTZ",null,null),request(owner));
        var lhc=ArgumentCaptor.forClass(AlignmentController.LhcFrame.class);
        verify(alignments).enqueue(any(),any(),any(),any(),lhc.capture());assertEquals("cmd-7",lhc.getValue().ptzStateRevision());
        server.view("cam-1",0,40);Thread.sleep(50);
        var turning=coded(HttpStatus.CONFLICT,"CAMERA_MOVING",() -> locator.locate(job,new LhcAlignmentController.Request("cam-1","PTZ",null,null),request(owner)));
        assertTrue(turning.getReason().contains("still changing"),turning.getReason());
        verify(alignments,times(1)).enqueue(any(),any(),any(),any(),any());
    }
    @Test void withoutALocalizerAutomaticLocateIsRefusedBeforeLhcIsAsked() {
        link("room-2");int before=server.requests().size();
        locator.localizerEnabled=false;proxy.localizerEnabled=false;
        var off=coded(HttpStatus.CONFLICT,"LOCALIZER_UNAVAILABLE",() -> locator.locate(job,new LhcAlignmentController.Request("cam-3","C",null,null),request(owner)));
        assertFalse(off.retryable);assertEquals(before,server.requests().size());
        assertEquals(false,proxy.trackingConfig().get("localizerEnabled"));
        var config=proxy.config(request(owner));
        assertEquals(100L,config.get("snapshotIntervalMs"));assertEquals(5,config.get("trackingFps"));assertEquals(false,config.get("localizerEnabled"));
        assertEquals(0.2,config.get("ptzPoseTolerance"));
        coded(HttpStatus.FORBIDDEN,"LHC_FORBIDDEN_ACCOUNT",() -> proxy.config(user(owner,"owner",Role.RECONSTRUCTOR)));
    }
    @Test void withAHeartbeatSourceTheLocalizerCountsOnlyWhileItsHeartbeatIsFresh() {
        link("room-2");proxy.localizerHeartbeat="db";locator.localizerHeartbeat="db";
        assertEquals(false,proxy.trackingConfig().get("localizerEnabled"),"no heartbeat table yet (V15 not applied): off");
        db.execute("CREATE TABLE room_service_heartbeats(name text PRIMARY KEY,beat_at timestamp with time zone NOT NULL)");
        assertEquals(false,proxy.trackingConfig().get("localizerEnabled"),"no heartbeat: the dispatcher is not running");
        coded(HttpStatus.CONFLICT,"LOCALIZER_UNAVAILABLE",() -> locator.locate(job,new LhcAlignmentController.Request("cam-3","C",null,null),request(owner)));
        db.update("INSERT INTO room_service_heartbeats(name,beat_at) VALUES('room_localizer',now())");
        assertEquals(true,proxy.trackingConfig().get("localizerEnabled"));assertEquals(true,proxy.config(request(owner)).get("localizerEnabled"));
        locator.locate(job,new LhcAlignmentController.Request("cam-3","C",null,null),request(owner));
        db.update("UPDATE room_service_heartbeats SET beat_at=now()-INTERVAL '120' SECOND");
        assertEquals(false,proxy.trackingConfig().get("localizerEnabled"),"a heartbeat older than 90 s: the dispatcher died");
        proxy.localizerHeartbeat="none";
        assertEquals(true,proxy.trackingConfig().get("localizerEnabled"),"without a heartbeat source the configuration decides");
    }
    @Test void aMeasuredPtzIsLocatedThroughLhcsShortTelemetryTransient() {
        link("room-1");server.transientPtz("cam-1","mock-transient",Duration.ofMillis(1200));
        var out=locator.locate(job,new LhcAlignmentController.Request("cam-1","PTZ",null,null),request(owner));
        var lhc=ArgumentCaptor.forClass(AlignmentController.LhcFrame.class);
        verify(alignments).enqueue(any(),any(),any(),any(),lhc.capture());
        assertEquals("mock-p0-0",lhc.getValue().ptzStateRevision());
        assertEquals(Map.of("pan",0.0,"tilt",0.0,"zoom",1.0,"source","measured"),lhc.getValue().ptzPose());
        @SuppressWarnings("unchecked") var info=(Map<String,Object>)out.get("lhc");assertEquals(lhc.getValue().ptzPose(),info.get("ptzPose"));
        // Telemetry that stays unknown longer than the transient is CAMERA_MOVING, as before.
        server.transientPtz("cam-1","mock-transient",Duration.ofSeconds(6));
        var unknown=coded(HttpStatus.CONFLICT,"CAMERA_MOVING",() -> locator.locate(job,new LhcAlignmentController.Request("cam-1","PTZ",null,null),request(owner)));
        assertTrue(unknown.getReason().startsWith("PTZ state unknown"),unknown.getReason());
    }
    @Test void aChurnedRevisionAtTheSamePanTiltIsTheSamePoseButAMoveIsNot() throws Exception {
        link("room-1");server.measured("cam-1",false,"r1",10.0,5.0);
        var churn=new Thread(() -> { try { Thread.sleep(150); } catch(InterruptedException ignored) {} server.measured("cam-1",false,"r2",10.1,5.05); });
        churn.start();
        locator.locate(job,new LhcAlignmentController.Request("cam-1","PTZ",null,null),request(owner));
        churn.join();
        server.measured("cam-1",false,"r3",10.0,5.0);
        var move=new Thread(() -> { try { Thread.sleep(150); } catch(InterruptedException ignored) {} server.measured("cam-1",false,"r4",11.0,5.0); });
        move.start();
        var moved=coded(HttpStatus.CONFLICT,"CAMERA_MOVING",() -> locator.locate(job,new LhcAlignmentController.Request("cam-1","PTZ",null,null),request(owner)));
        move.join();assertTrue(moved.getReason().contains("moved while it was being located"),moved.getReason());
        verify(alignments,times(1)).enqueue(any(),any(),any(),any(),any());
    }
    LocalizationExportController export() { return new LocalizationExportController(db,new ObjectMapper(),tracking,new LhcClient(server.baseUrl(),dir.resolve("token").toString(),1000)); }
    @Test void theExportTurnsStaleOnlyOnARealPoseOrGeometryChange() {
        String saved="{\"pan\":10.0,\"tilt\":5.0,\"zoom\":1.0,\"source\":\"measured\"}";
        server.measured("cam-1",false,"r2",10.1,5.0);
        assertFalse(export().movedSince("room-1","cam-1","mock-g0","r1",saved),"revision churn at the same pan/tilt");
        server.measured("cam-1",false,"r3",11.0,5.0);
        assertTrue(export().movedSince("room-1","cam-1","mock-g0","r1",saved),"another pose");
        assertTrue(export().movedSince("room-1","cam-1","mock-g0","r1",null),"a camera saved without a pose compares revisions");
        server.measured("cam-1",true,"r5",30.0,5.0);
        assertFalse(export().movedSince("room-1","cam-1","mock-g0","r1",saved),"moving: hold, not stale");
        server.measured("cam-1",false,"r1",10.0,5.0).transientPtz("cam-1","rx",Duration.ofSeconds(5));
        assertFalse(export().movedSince("room-1","cam-1","mock-g0","r1",saved),"the telemetry transient: hold, not stale");
        server.transientPtz("cam-1","rx",Duration.ZERO).geometry("cam-1","mock-g1",320,240);
        assertTrue(export().movedSince("room-1","cam-1","mock-g0","r1",saved),"another image geometry");
        server.geometry("cam-1","mock-g0",320,240).commanded("cam-1","cmd-2",0.1);
        assertTrue(export().movedSince("room-1","cam-1","mock-g0","cmd-1",null));assertFalse(export().movedSince("room-1","cam-1","mock-g0","cmd-2",null));
        server.offline("cam-1");
        assertFalse(new LocalizationExportController(db,new ObjectMapper(),tracking).movedSince("room-1","cam-1","mock-g0","cmd-1",null),"no LHC client: cannot tell");
    }
    @Test void staleOfflineTimedOutAndChangingCamerasAreRefused() throws Exception {
        link("room-2");
        server.frameAge("cam-3",Duration.ofMillis(1500));
        coded(HttpStatus.CONFLICT,"FRAME_STALE",() -> locator.locate(job,new LhcAlignmentController.Request("cam-3","C",null,null),request(owner)));
        server.online("cam-3");
        coded(HttpStatus.SERVICE_UNAVAILABLE,"SOURCE_TIMEOUT",() -> locator.locate(job,new LhcAlignmentController.Request("cam-4","C",null,null),request(owner)));
        coded(HttpStatus.NOT_FOUND,"NOT_FOUND",() -> locator.locate(job,new LhcAlignmentController.Request("cam-1","C",null,null),request(owner)));
        server.offline("cam-3");
        coded(HttpStatus.SERVICE_UNAVAILABLE,"CAMERA_OFFLINE",() -> locator.locate(job,new LhcAlignmentController.Request("cam-3","C",null,null),request(owner)));
        server.online("cam-3");
        var change=new Thread(() -> { try { Thread.sleep(150); } catch(InterruptedException ignored) {} server.geometry("cam-3","mock-g1",320,240); });
        change.start();
        var moved=coded(HttpStatus.CONFLICT,"CAMERA_MOVING",() -> locator.locate(job,new LhcAlignmentController.Request("cam-3","C",null,null),request(owner)));
        change.join();assertTrue(moved.getReason().contains("geometry"));
        server.requestLimit(0);
        var rate=coded(HttpStatus.TOO_MANY_REQUESTS,"RATE_LIMITED",() -> locator.locate(job,new LhcAlignmentController.Request("cam-3","C",null,null),request(owner)));
        assertNotNull(rate.getHeaders().getFirst("Retry-After"));
        verify(alignments,never()).enqueue(any(),any(),any(),any(),any());
    }
    @Test void locatingNeedsTheOwnerALinkAndAMapBuiltRoom() {
        coded(HttpStatus.CONFLICT,"LHC_NOT_LINKED",() -> locator.locate(job,new LhcAlignmentController.Request("cam-3","C",null,null),request(owner)));
        link("room-2");
        assertThrows(ResponseStatusException.class,() -> locator.locate(job,new LhcAlignmentController.Request("cam-3","C",null,null),request(UUID.randomUUID().toString())));
        coded(HttpStatus.BAD_REQUEST,"INVALID_LHC_ID",() -> locator.locate(job,new LhcAlignmentController.Request("cam-3/../x","C",null,null),request(owner)));
        db.update("UPDATE room_jobs SET kind='splat'");
        coded(HttpStatus.CONFLICT,"MAP_UNAVAILABLE",() -> locator.locate(job,new LhcAlignmentController.Request("cam-3","C",null,null),request(owner)));
        assertTrue(server.requests().stream().noneMatch(r -> r.path().contains("/cam-3")));
    }
    @Test void anAlreadySavedLhcCameraIsLocatedAgainInsteadOfDuplicated() {
        link("room-2");UUID saved=UUID.randomUUID();
        db.update("INSERT INTO room_tracking_cameras(id,job_id,lhc_room_id,lhc_camera_id) VALUES(?,?,'room-2','cam-3')",saved,job);
        locator.locate(job,new LhcAlignmentController.Request("cam-3","C",null,null),request(owner));
        var body=ArgumentCaptor.forClass(AlignmentController.Request.class);
        verify(alignments).enqueue(any(),any(),body.capture(),any(),any());assertEquals(saved,body.getValue().cameraId());
    }
    @Test void afterRelinkingTheOldRoomsCamerasNoLongerMatch() {
        link("room-2");UUID old=UUID.randomUUID();
        // Saved while the room was linked to room-1 (same LHC camera id, different LHC room).
        db.update("INSERT INTO room_tracking_cameras(id,job_id,lhc_room_id,lhc_camera_id) VALUES(?,?,'room-1','cam-3')",old,job);
        locator.locate(job,new LhcAlignmentController.Request("cam-3","C",null,null),request(owner));
        var body=ArgumentCaptor.forClass(AlignmentController.Request.class);
        verify(alignments).enqueue(any(),any(),body.capture(),any(),any());assertNull(body.getValue().cameraId(),"a new camera, not the old room's one");
        when(tracking.camera(job,old,false)).thenReturn(Map.of("lhc_room_id","room-1","lhc_camera_id","cam-3"));
        coded(HttpStatus.CONFLICT,"LHC_CAMERA_SAVED",() -> locator.locate(job,new LhcAlignmentController.Request("cam-3","C",old,null),request(owner)));
    }
    @Test void onlyAdministratorsAndAllowedAccountsUseLhc() {
        var stranger=user(UUID.randomUUID().toString(),"guest",Role.RECONSTRUCTOR);
        coded(HttpStatus.FORBIDDEN,"LHC_FORBIDDEN_ACCOUNT",() -> proxy.rooms(stranger));
        coded(HttpStatus.FORBIDDEN,"LHC_FORBIDDEN_ACCOUNT",() -> proxy.snapshot("room-2","cam-3",stranger));
        coded(HttpStatus.FORBIDDEN,"LHC_FORBIDDEN_ACCOUNT",() -> proxy.putLink(job,new LhcController.LinkRequest("room-2"),user(owner,"owner",Role.RECONSTRUCTOR)));
        coded(HttpStatus.FORBIDDEN,"LHC_FORBIDDEN_ACCOUNT",() -> locator.locate(job,new LhcAlignmentController.Request("cam-3","C",null,null),user(owner,"owner",Role.RECONSTRUCTOR)));
        var disabledAdmin=new MockHttpServletRequest();disabledAdmin.setAttribute("roomOwner",owner);disabledAdmin.setAttribute("roomAccount",new AuthService.Account(owner,"root",Role.ADMIN,true));
        coded(HttpStatus.FORBIDDEN,"LHC_FORBIDDEN_ACCOUNT",() -> proxy.rooms(disabledAdmin));
        assertTrue(server.requests().isEmpty());
        // Allowed non-admin: rooms, then cameras only of an LHC room linked to one of their own rooms.
        var allowedClient=new LhcClient(server.baseUrl(),dir.resolve("token").toString(),1000," alice ,bob",50,10000,4);var allowedProxy=new LhcController(db,allowedClient);
        var alice=user(owner,"alice",Role.RECONSTRUCTOR);
        assertEquals(2,allowedProxy.rooms(alice).path("rooms").size());
        coded(HttpStatus.FORBIDDEN,"LHC_FORBIDDEN_ACCOUNT",() -> allowedProxy.cameras("room-2",null,alice));
        coded(HttpStatus.FORBIDDEN,"LHC_FORBIDDEN_ACCOUNT",() -> allowedProxy.state("room-2","cam-3",alice));
        allowedProxy.putLink(job,new LhcController.LinkRequest("room-2"),alice);
        assertEquals(2,allowedProxy.cameras("room-2",null,alice).path("cameras").size());
        assertEquals("cam-3",allowedProxy.state("room-2","cam-3",alice).path("camera_id").asText());
        assertEquals(HttpStatus.OK,allowedProxy.snapshot("room-2","cam-3",alice).getStatusCode());
        coded(HttpStatus.FORBIDDEN,"LHC_FORBIDDEN_ACCOUNT",() -> allowedProxy.cameras("room-1",null,alice));
        // Another allowed account does not see alice's link.
        coded(HttpStatus.FORBIDDEN,"LHC_FORBIDDEN_ACCOUNT",() -> allowedProxy.cameras("room-2",null,user(UUID.randomUUID().toString(),"bob",Role.SPLAT_UPLOADER)));
    }
    @Test void anOverlongLhcRevisionIsAContractErrorNotAServerError() {
        link("room-2");server.geometry("cam-3","g".repeat(300),320,240);
        coded(HttpStatus.BAD_GATEWAY,"LHC_CONTRACT_UNSUPPORTED",() -> locator.locate(job,new LhcAlignmentController.Request("cam-3","C",null,null),request(owner)));
        verify(alignments,never()).enqueue(any(),any(),any(),any(),any());
    }

    // Manual floor-point calibration of an LHC camera (LHC deployments have no automatic localizer).
    static final List<TrackingHomography.Pair> POINTS=TrackingHomographyCameraTest.matches(new double[]{2.1,2.45,-1.3},new double[]{0.2,0,1.8},930,0,TrackingHomographyCameraTest.FLOOR,false);
    TrackingController floorPoints(JdbcTemplate mockDb,ObjectStorage storage) {
        when(mockDb.queryForList(contains("FROM room_jobs"),eq(job),eq(owner))).thenReturn(List.of(Map.of("state","READY")));
        when(mockDb.queryForList(contains("FROM room_versions"),eq(job))).thenReturn(List.of(Map.of("version",3,"ready",true,"manifest_key","m/3")));
        when(storage.read("m/3")).thenReturn("{\"ready\":true,\"navigation\":{\"floorY\":0,\"boundary\":[[-3,-3],[3,-3],[3,4],[-3,4]]}}");
        when(mockDb.queryForList(contains("FROM room_lhc_links"),eq(job))).thenReturn(List.of(Map.of("lhc_room_id","room-1")));
        when(mockDb.queryForObject(contains("count(*)"),eq(Long.class),eq(job))).thenReturn(0L);
        return new TrackingController(mockDb,storage,new ObjectMapper(),mock(PlatformTransactionManager.class),client);
    }
    static List<List<Object>> inserts(JdbcTemplate mockDb) {
        return mockingDetails(mockDb).getInvocations().stream().filter(i -> i.getMethod().getName().equals("update") && i.getArguments()[0].toString().contains("INSERT INTO room_tracking_cameras"))
                .map(i -> Arrays.asList(i.getArguments())).toList();
    }
    @Test void floorPointsSaveAnLhcCameraWithItsRevisions() {
        var mockDb=mock(JdbcTemplate.class);var controller=floorPoints(mockDb,mock(ObjectStorage.class));
        when(mockDb.queryForList(contains("FROM room_tracking_cameras WHERE id=?"),any(UUID.class),eq(job))).thenAnswer(call -> {
            var row=new HashMap<String,Object>(Map.of("id",call.getArgument(1),"name","PTZ","scene_version",3,"revision",UUID.randomUUID(),"image_width",320,"image_height",240,
                    "points","[]","homography","[]","fit_error_meters",0.0,"updated_at",new java.sql.Timestamp(0)));
            row.putAll(Map.of("source","lhc","lhc_camera_id","cam-1","geometry_revision","mock-g0","ptz_state_revision","mock-p0-0"));return List.of(row);
        });
        var view=controller.create(job,new TrackingController.CameraRequest("PTZ",3,1280,720,POINTS,"lhc","cam-1","mock-g0","mock-p0-0"),request(owner));
        assertEquals("lhc",view.get("source"));assertEquals("cam-1",view.get("lhcCameraId"));assertEquals("mock-g0",view.get("geometryRevision"));assertEquals("mock-p0-0",view.get("ptzStateRevision"));
        assertTrue(inserts(mockDb).getFirst().containsAll(List.of("lhc","room-1","cam-1","mock-g0","mock-p0-0")));
        // A browser webcam keeps working without any LHC field.
        controller.create(job,new TrackingController.CameraRequest("Webcam",3,1280,720,POINTS),request(owner));
        assertEquals(2,inserts(mockDb).size());assertTrue(inserts(mockDb).get(1).contains("browser"));assertFalse(inserts(mockDb).get(1).contains("cam-1"));
    }
    @Test void floorPointsOfAnOutdatedLhcSnapshotOrADuplicateAreRefused() {
        var mockDb=mock(JdbcTemplate.class);var controller=floorPoints(mockDb,mock(ObjectStorage.class));
        coded(HttpStatus.CONFLICT,"CALIBRATION_CHANGED",() -> controller.create(job,new TrackingController.CameraRequest("PTZ",3,1280,720,POINTS,"lhc","cam-1","mock-old",null),request(owner)));
        coded(HttpStatus.CONFLICT,"CAMERA_MOVING",() -> controller.create(job,new TrackingController.CameraRequest("PTZ",3,1280,720,POINTS,"lhc","cam-1","mock-g0","mock-p-old"),request(owner)));
        server.ptz("cam-1",true,"mock-p1");
        coded(HttpStatus.CONFLICT,"CAMERA_MOVING",() -> controller.create(job,new TrackingController.CameraRequest("PTZ",3,1280,720,POINTS,"lhc","cam-1","mock-g0",null),request(owner)));
        server.ptz("cam-1",false,"mock-p1");
        when(mockDb.queryForList(contains("lhc_camera_id=? AND id<>?"),eq(job),eq("room-1"),eq("cam-1"),any(UUID.class))).thenReturn(List.of(Map.of("id",UUID.randomUUID())));
        coded(HttpStatus.CONFLICT,"LHC_CAMERA_SAVED",() -> controller.create(job,new TrackingController.CameraRequest("PTZ",3,1280,720,POINTS,"lhc","cam-1","mock-g0",null),request(owner)));
        assertThrows(IllegalArgumentException.class,() -> controller.create(job,new TrackingController.CameraRequest("PTZ",3,1280,720,POINTS,null,null,"mock-g0",null),request(owner)));
        assertThrows(IllegalArgumentException.class,() -> controller.create(job,new TrackingController.CameraRequest("PTZ",3,1280,720,POINTS,"usb","cam-1","mock-g0",null),request(owner)));
        assertThrows(IllegalArgumentException.class,() -> controller.create(job,new TrackingController.CameraRequest("PTZ",3,1280,720,POINTS,"browser","cam-1",null,null),request(owner)));
        coded(HttpStatus.BAD_REQUEST,"INVALID_LHC_ID",() -> controller.create(job,new TrackingController.CameraRequest("PTZ",3,1280,720,POINTS,"lhc","cam-0","mock-g0",null),request(owner)));
        when(mockDb.queryForList(contains("FROM room_lhc_links"),eq(job))).thenReturn(List.of());
        coded(HttpStatus.CONFLICT,"LHC_NOT_LINKED",() -> controller.create(job,new TrackingController.CameraRequest("PTZ",3,1280,720,POINTS,"lhc","cam-1","mock-g0",null),request(owner)));
        assertThrows(IllegalArgumentException.class,() -> controller.create(job,new TrackingController.CameraRequest("PTZ",3,1280,720,POINTS,"lhc","cam-1","g".repeat(257),null),request(owner)));
        coded(HttpStatus.FORBIDDEN,"LHC_FORBIDDEN_ACCOUNT",() -> controller.create(job,new TrackingController.CameraRequest("PTZ",3,1280,720,POINTS,"lhc","cam-1","mock-g0",null),user(owner,"owner",Role.RECONSTRUCTOR)));
        assertTrue(inserts(mockDb).isEmpty());
    }
    @Test void floorPointsAcceptAChurnedMeasuredRevisionAtTheSamePose() {
        var mockDb=mock(JdbcTemplate.class);var controller=floorPoints(mockDb,mock(ObjectStorage.class));
        when(mockDb.queryForList(contains("FROM room_tracking_cameras WHERE id=?"),any(UUID.class),eq(job))).thenAnswer(call -> {
            var row=new HashMap<String,Object>(Map.of("id",call.getArgument(1),"name","PTZ","scene_version",3,"revision",UUID.randomUUID(),"image_width",320,"image_height",240,
                    "points","[]","homography","[]","fit_error_meters",0.0,"updated_at",new java.sql.Timestamp(0)));
            row.putAll(Map.of("source","lhc","lhc_camera_id","cam-1","geometry_revision","mock-g0","ptz_state_revision","r2","ptz_pose","{\"pan\":10.05}"));return List.of(row);
        });
        server.measured("cam-1",false,"r2",10.05,5.0);
        var frozen=new TrackingController.PtzPoseBody(10.0,5.0,1.0,"measured");
        var view=controller.create(job,new TrackingController.CameraRequest("PTZ",3,1280,720,POINTS,"lhc","cam-1","mock-g0","r1",frozen,null),request(owner));
        assertEquals(10.05,((com.fasterxml.jackson.databind.JsonNode)view.get("ptzPose")).path("pan").asDouble());
        assertTrue(inserts(mockDb).getFirst().containsAll(List.of("r2","{\"pan\":10.05,\"tilt\":5.0,\"zoom\":1.0,\"source\":\"measured\"}")),inserts(mockDb).getFirst().toString());
        // Pan/tilt beyond the tolerance, or no pose and another revision: the camera moved since the frozen frame.
        coded(HttpStatus.CONFLICT,"CAMERA_MOVING",() -> controller.create(job,new TrackingController.CameraRequest("PTZ",3,1280,720,POINTS,"lhc","cam-1","mock-g0","r1",new TrackingController.PtzPoseBody(12.0,5.0,1.0,"measured"),null),request(owner)));
        coded(HttpStatus.CONFLICT,"CAMERA_MOVING",() -> controller.create(job,new TrackingController.CameraRequest("PTZ",3,1280,720,POINTS,"lhc","cam-1","mock-g0","r1",null,null),request(owner)));
        // LHC's telemetry transient while saving: the save waits for it instead of refusing.
        server.transientPtz("cam-1","rx",Duration.ofMillis(1000));
        controller.create(job,new TrackingController.CameraRequest("PTZ",3,1280,720,POINTS,"lhc","cam-1","mock-g0","r2",frozen,null),request(owner));
        assertEquals(2,inserts(mockDb).size());
        assertThrows(IllegalArgumentException.class,() -> controller.create(job,new TrackingController.CameraRequest("PTZ",3,1280,720,POINTS,"lhc","cam-1","mock-g0","r2",new TrackingController.PtzPoseBody(Double.NaN,5.0,1.0,"measured"),null),request(owner)));
    }
    @Test void floorPointsOfACommandedPtzWaitForItToSettle() throws Exception {
        var mockDb=mock(JdbcTemplate.class);var controller=floorPoints(mockDb,mock(ObjectStorage.class));
        when(mockDb.queryForList(contains("FROM room_tracking_cameras WHERE id=?"),any(UUID.class),eq(job))).thenAnswer(call -> {
            var row=new HashMap<String,Object>(Map.of("id",call.getArgument(1),"name","PTZ","scene_version",3,"revision",UUID.randomUUID(),"image_width",320,"image_height",240,
                    "points","[]","homography","[]","fit_error_meters",0.0,"updated_at",new java.sql.Timestamp(0)));
            row.putAll(Map.of("source","lhc","lhc_camera_id","cam-1","geometry_revision","mock-g0","ptz_state_revision","cmd-3"));return List.of(row);
        });
        server.commanded("cam-1","cmd-3",0.2);
        String movedAt=java.time.Instant.now().toString();
        var early=coded(HttpStatus.CONFLICT,"CAMERA_MOVING",() -> controller.create(job,new TrackingController.CameraRequest("PTZ",3,1280,720,POINTS,"lhc","cam-1","mock-g0","cmd-3",null,movedAt),request(owner)));
        assertTrue(early.getReason().startsWith("PTZ was moved recently"));assertNotNull(early.getHeaders().getFirst("Retry-After"));
        Thread.sleep(650);
        coded(HttpStatus.CONFLICT,"CAMERA_MOVING",() -> controller.create(job,new TrackingController.CameraRequest("PTZ",3,1280,720,POINTS,"lhc","cam-1","mock-g0","cmd-old",null,java.time.Instant.now().toString()),request(owner)));
        // The camera has settled now, but the points were matched on a frame taken while it was still moving, or on one without a time.
        var settling=coded(HttpStatus.CONFLICT,"CAMERA_MOVING",() -> controller.create(job,new TrackingController.CameraRequest("PTZ",3,1280,720,POINTS,"lhc","cam-1","mock-g0","cmd-3",null,movedAt),request(owner)));
        assertTrue(settling.getReason().contains("still settling"),settling.getReason());assertFalse(settling.retryable);
        var untimed=coded(HttpStatus.CONFLICT,"CAMERA_MOVING",() -> controller.create(job,new TrackingController.CameraRequest("PTZ",3,1280,720,POINTS,"lhc","cam-1","mock-g0","cmd-3"),request(owner)));
        assertTrue(untimed.getReason().contains("no capture time"),untimed.getReason());
        assertEquals("cmd-3",controller.create(job,new TrackingController.CameraRequest("PTZ",3,1280,720,POINTS,"lhc","cam-1","mock-g0","cmd-3",null,java.time.Instant.now().toString()),request(owner)).get("ptzStateRevision"));
        assertTrue(inserts(mockDb).getFirst().contains("cmd-3"));
    }
    @Test void aConcurrentSaveOfTheSameLhcCameraIsAConflict() {
        var mockDb=mock(JdbcTemplate.class);var controller=floorPoints(mockDb,mock(ObjectStorage.class));
        when(mockDb.update(contains("INSERT INTO room_tracking_cameras"),any(Object[].class)))
                .thenThrow(new org.springframework.dao.DuplicateKeyException("duplicate key value violates unique constraint \"room_tracking_cameras_lhc\""));
        coded(HttpStatus.CONFLICT,"LHC_CAMERA_SAVED",() -> controller.create(job,new TrackingController.CameraRequest("PTZ",3,1280,720,POINTS,"lhc","cam-1","mock-g0",null),request(owner)));
    }
}
