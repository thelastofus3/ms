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
        client=new LhcClient(server.baseUrl(),file.toString(),1000);
        var source=new JdbcDataSource();source.setURL("jdbc:h2:mem:lhc-"+UUID.randomUUID()+";MODE=PostgreSQL;DB_CLOSE_DELAY=-1");
        db=new JdbcTemplate(source);
        db.execute("CREATE TABLE room_jobs(id uuid PRIMARY KEY,owner text,state text,kind text DEFAULT 'capture')");
        db.execute("CREATE TABLE room_lhc_links(job_id uuid PRIMARY KEY,lhc_room_id text NOT NULL,created_at timestamp DEFAULT now(),updated_at timestamp DEFAULT now())");
        db.execute("CREATE TABLE room_tracking_cameras(id uuid PRIMARY KEY,job_id uuid,lhc_camera_id text)");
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
    MockHttpServletRequest request(String account) { var r=new MockHttpServletRequest();r.setAttribute("roomOwner",account);return r; }
    void link(String room) { proxy.putLink(job,new LhcController.LinkRequest(room),request(owner)); }
    static ApiErrors.Coded coded(HttpStatus status,String code,org.junit.jupiter.api.function.Executable call) { return LhcClientTest.coded(status,code,call); }

    @Test void notConfiguredAnswersLhcNotConfiguredEverywhere() {
        var off=new LhcClient("","",2000);var proxyOff=new LhcController(db,off);var locateOff=new LhcAlignmentController(db,off,alignments,tracking);
        coded(HttpStatus.NOT_FOUND,"LHC_NOT_CONFIGURED",proxyOff::rooms);
        coded(HttpStatus.NOT_FOUND,"LHC_NOT_CONFIGURED",() -> proxyOff.cameras("room-1",null));
        coded(HttpStatus.NOT_FOUND,"LHC_NOT_CONFIGURED",() -> proxyOff.snapshot("room-1","cam-1"));
        coded(HttpStatus.NOT_FOUND,"LHC_NOT_CONFIGURED",() -> proxyOff.getLink(job,request(owner)));
        coded(HttpStatus.NOT_FOUND,"LHC_NOT_CONFIGURED",() -> proxyOff.putLink(job,new LhcController.LinkRequest("room-1"),request(owner)));
        coded(HttpStatus.NOT_FOUND,"LHC_NOT_CONFIGURED",() -> locateOff.locate(job,new LhcAlignmentController.Request("cam-3","Cam",null,null),request(owner)));
        var trackingOff=new TrackingController(mock(JdbcTemplate.class),mock(ObjectStorage.class),new ObjectMapper(),mock(PlatformTransactionManager.class),off);
        coded(HttpStatus.NOT_FOUND,"LHC_NOT_CONFIGURED",() -> trackingOff.create(job,new TrackingController.CameraRequest("Cam",3,320,240,List.of(),"lhc","cam-3","mock-g0",null),request(owner)));
        assertTrue(server.requests().isEmpty());
    }
    @Test void listsAndLinksOnlyForTheOwner() {
        assertEquals(2,proxy.rooms().path("rooms").size());
        assertEquals(1,proxy.cameras("room-1","online").path("cameras").size());
        assertThrows(IllegalArgumentException.class,() -> proxy.cameras("room-1","offline"));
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
        var response=proxy.snapshot("room-1","cam-1");
        assertEquals(HttpStatus.OK,response.getStatusCode());assertEquals("image/jpeg",response.getHeaders().getContentType().toString());
        assertEquals("no-store",response.getHeaders().getCacheControl());
        assertNotNull(response.getHeaders().getFirst("X-Frame-Id"));assertNotNull(response.getHeaders().getFirst("X-Capture-Timestamp"));
        assertEquals("ingest",response.getHeaders().getFirst("X-Timestamp-Source"));assertEquals("mock-g0",response.getHeaders().getFirst("X-Geometry-Revision"));
        assertEquals("mock-p0-0",response.getHeaders().getFirst("X-PTZ-State-Revision"));
        assertFalse(response.getHeaders().toString().contains(token));
        coded(HttpStatus.CONFLICT,"STREAM_UNSUPPORTED",() -> proxy.createStream("room-1","cam-1",new LhcController.StreamRequest("webrtc")));
    }
    @Test void locatesFromTheNewestOfTwoDistinctFreshFrames() throws Exception {
        link("room-2");
        var out=locator.locate(job,new LhcAlignmentController.Request("cam-3","Door camera",null,null),request(owner));
        var body=ArgumentCaptor.forClass(AlignmentController.Request.class);var frame=ArgumentCaptor.forClass(byte[].class);var lhc=ArgumentCaptor.forClass(AlignmentController.LhcFrame.class);
        verify(alignments).enqueue(eq(job),eq(owner),body.capture(),frame.capture(),lhc.capture());
        assertEquals(new AlignmentController.LhcFrame("cam-3","mock-g0",null),lhc.getValue());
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
        var change=new Thread(() -> { try { Thread.sleep(500); } catch(InterruptedException ignored) {} server.geometry("cam-3","mock-g1",320,240); });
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
        db.update("INSERT INTO room_tracking_cameras(id,job_id,lhc_camera_id) VALUES(?,?,'cam-3')",saved,job);
        locator.locate(job,new LhcAlignmentController.Request("cam-3","C",null,null),request(owner));
        var body=ArgumentCaptor.forClass(AlignmentController.Request.class);
        verify(alignments).enqueue(any(),any(),body.capture(),any(),any());assertEquals(saved,body.getValue().cameraId());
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
        assertTrue(inserts(mockDb).getFirst().containsAll(List.of("lhc","cam-1","mock-g0","mock-p0-0")));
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
        when(mockDb.queryForList(contains("lhc_camera_id=? AND id<>?"),eq(job),eq("cam-1"),any(UUID.class))).thenReturn(List.of(Map.of("id",UUID.randomUUID())));
        coded(HttpStatus.CONFLICT,"LHC_CAMERA_SAVED",() -> controller.create(job,new TrackingController.CameraRequest("PTZ",3,1280,720,POINTS,"lhc","cam-1","mock-g0",null),request(owner)));
        assertThrows(IllegalArgumentException.class,() -> controller.create(job,new TrackingController.CameraRequest("PTZ",3,1280,720,POINTS,null,null,"mock-g0",null),request(owner)));
        assertThrows(IllegalArgumentException.class,() -> controller.create(job,new TrackingController.CameraRequest("PTZ",3,1280,720,POINTS,"usb","cam-1","mock-g0",null),request(owner)));
        assertThrows(IllegalArgumentException.class,() -> controller.create(job,new TrackingController.CameraRequest("PTZ",3,1280,720,POINTS,"browser","cam-1",null,null),request(owner)));
        coded(HttpStatus.BAD_REQUEST,"INVALID_LHC_ID",() -> controller.create(job,new TrackingController.CameraRequest("PTZ",3,1280,720,POINTS,"lhc","cam-0","mock-g0",null),request(owner)));
        when(mockDb.queryForList(contains("FROM room_lhc_links"),eq(job))).thenReturn(List.of());
        coded(HttpStatus.CONFLICT,"LHC_NOT_LINKED",() -> controller.create(job,new TrackingController.CameraRequest("PTZ",3,1280,720,POINTS,"lhc","cam-1","mock-g0",null),request(owner)));
        assertTrue(inserts(mockDb).isEmpty());
    }
}
