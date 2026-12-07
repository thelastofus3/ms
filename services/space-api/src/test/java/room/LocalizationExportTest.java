package room;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.web.server.ResponseStatusException;
import java.nio.file.*;
import java.sql.Timestamp;
import java.time.Instant;
import java.util.*;
import static org.junit.jupiter.api.Assertions.*;
import static org.junit.jupiter.api.Assumptions.assumeTrue;
import static org.mockito.Mockito.*;

class LocalizationExportTest {
    static final ObjectMapper JSON=new ObjectMapper();
    static final double[] IDENTITY={1,0,0,0,1,0,0,0,1};
    /** Level OpenCV camera looking along +X in the Y-up room: right = +Z, down = −Y, forward = +X (columns of R). */
    static final double[] ALONG_X={0,0,1,0,-1,0,1,0,0};

    static void assertMatrix(double[][] expected,double[][] actual,double tolerance) {
        for(int i=0;i<4;i++)assertArrayEquals(expected[i],actual[i],tolerance,"row "+i);
    }
    static double[] rotation(double[][] t) { return new double[]{t[0][0],t[0][1],t[0][2],t[1][0],t[1][1],t[1][2],t[2][0],t[2][1],t[2][2]}; }
    static double[] apply(double[][] t,double... p) { double[] r=new double[3];for(int i=0;i<3;i++)r[i]=t[i][0]*p[0]+t[i][1]*p[1]+t[i][2]*p[2]+t[i][3];return r; }
    /** Yaw about Y, then pitch down about the camera x axis: a tilted wall camera in the Y-up room. */
    static double[] tilted(double yaw,double pitch) {
        double cy=Math.cos(yaw),sy=Math.sin(yaw),cp=Math.cos(pitch),sp=Math.sin(pitch);
        double[] forward={sy*cp,-sp,cy*cp},right={-cy,0,sy},down={forward[1]*right[2]-forward[2]*right[1],forward[2]*right[0]-forward[0]*right[2],forward[0]*right[1]-forward[1]*right[0]};
        return new double[]{right[0],down[0],forward[0],right[1],down[1],forward[1],right[2],down[2],forward[2]};
    }

    @Test void identityCameraMapsAxesToZUp() {
        var t=LocalizationExport.toContract(IDENTITY,new double[]{0,1.5,0},0);
        assertMatrix(new double[][]{{1,0,0,0},{0,0,-1,0},{0,1,0,1.5},{0,0,0,1}},t,0);
    }
    @Test void cameraLookingAlongXStaysLevelWithImageDownPointingDown() {
        var t=LocalizationExport.toContract(ALONG_X,new double[]{2,1.8,-1},0.3);
        assertMatrix(new double[][]{{0,0,1,2},{-1,0,0,1},{0,-1,0,1.5},{0,0,0,1}},t,1e-12);
        assertArrayEquals(new double[]{1,0,0},new double[]{t[0][2],t[1][2],t[2][2]},1e-12,"forward is +X");
        assertArrayEquals(new double[]{0,0,-1},new double[]{t[0][1],t[1][1],t[2][1]},1e-12,"image down is −Z");
        assertEquals(1.5,t[2][3],1e-12,"T[2][3] is the camera height above the floor");
    }
    @Test void rotationStaysProperAndOrthonormal() {
        for(double yaw=-3;yaw<=3;yaw+=0.7)for(double pitch=-0.4;pitch<=1.2;pitch+=0.4) {
            var r=rotation(LocalizationExport.toContract(tilted(yaw,pitch),new double[]{0.4,2.2,-0.9},0.1));
            assertEquals(1,LocalizationExport.determinant(r),1e-12);
            for(int i=0;i<3;i++)for(int j=0;j<3;j++)assertEquals(i==j ? 1:0,r[i*3]*r[j*3]+r[i*3+1]*r[j*3+1]+r[i*3+2]*r[j*3+2],1e-12);
        }
    }
    @Test void cameraCentreAndRaysLandWhereTheYUpPoseSaysAfterTheAxisChange() {
        double[] r=tilted(0.9,0.5),c={1.2,2.6,-0.4};double floorY=0.25;var t=LocalizationExport.toContract(r,c,floorY);
        assertArrayEquals(new double[]{c[0],-c[2],c[1]-floorY},apply(t,0,0,0),1e-12,"p_world = T·0 is the optical centre");
        double[] p={0.3,-0.2,2.5};double[] yUp=new double[3];for(int i=0;i<3;i++)yUp[i]=r[i*3]*p[0]+r[i*3+1]*p[1]+r[i*3+2]*p[2]+c[i];
        assertArrayEquals(new double[]{yUp[0],-yUp[2],yUp[1]-floorY},apply(t,p),1e-12);
        assertTrue(apply(t,0,0,1)[2]<t[2][3],"a camera pitched down looks towards the floor (Z decreases)");
    }
    @Test void floorHeightIsSubtractedSoTheFloorIsZZero() {
        var low=LocalizationExport.toContract(IDENTITY,new double[]{0,1.5,0},0);var high=LocalizationExport.toContract(IDENTITY,new double[]{0,2.2,0},0.7);
        assertEquals(low[2][3],high[2][3],1e-12);
    }
    @Test void roundTripRecoversTheInternalPose() {
        double[] r=tilted(-2.1,0.8),c={-1.4,3.0,2.2};var pose=LocalizationExport.fromContract(LocalizationExport.toContract(r,c,0.4),0.4);
        assertArrayEquals(r,pose.worldFromCamera(),1e-12);assertArrayEquals(c,pose.center(),1e-12);
    }
    @Test void rejectsImproperOrSkewedRotations() {
        assertThrows(IllegalArgumentException.class,() -> LocalizationExport.toContract(new double[]{-1,0,0,0,1,0,0,0,1},new double[]{0,1,0},0));
        assertThrows(IllegalArgumentException.class,() -> LocalizationExport.toContract(new double[]{1,0.3,0,0,1,0,0,0,1},new double[]{0,1,0},0));
        assertThrows(IllegalArgumentException.class,() -> LocalizationExport.toContract(IDENTITY,new double[]{0,Double.NaN,0},0));
    }
    /** Shared vectors with the Python evaluation (T10); the directory is outside services/space-api, so mount the repository to run it. */
    @Test void matchesSharedFixtureVectorsBothWays() throws Exception {
        Path file=Path.of(System.getProperty("contracts.dir","../../contracts"),"space/fixtures/localization-frames.json");
        assumeTrue(Files.exists(file),"contracts/ not mounted: "+file.toAbsolutePath());
        var cases=JSON.readTree(file.toFile()).path("cases");assertTrue(cases.size()>=4);
        for(var k:cases) {
            double[] r=new double[9];for(int i=0;i<9;i++)r[i]=k.path("worldFromCamera").get(i).asDouble();
            double[] c={k.path("center").path("x").asDouble(),k.path("center").path("y").asDouble(),k.path("center").path("z").asDouble()};
            double[][] expected=JSON.convertValue(k.path("T_world_from_camera"),double[][].class);double floorY=k.path("floorY").asDouble();
            assertMatrix(expected,LocalizationExport.toContract(r,c,floorY),1e-9);
            var back=LocalizationExport.fromContract(expected,floorY);
            assertArrayEquals(r,back.worldFromCamera(),1e-9,k.path("name").asText());assertArrayEquals(c,back.center(),1e-9);
        }
    }

    // Controller: ownership, statuses, contract fields.
    final JdbcTemplate db=mock(JdbcTemplate.class);
    final ObjectStorage storage=mock(ObjectStorage.class);
    final UUID job=UUID.randomUUID(),camera=UUID.randomUUID(),revision=UUID.randomUUID();
    final String owner=UUID.randomUUID().toString();
    final Timestamp updated=Timestamp.from(Instant.parse("2026-12-06T16:00:01Z"));

    LocalizationExportController controller(int latest,int cameraVersion,String geometry) { return controller(latest,cameraVersion,geometry,true,"frame-17"); }
    LocalizationExportController controller(int latest,int cameraVersion,String geometry,boolean ready,String alignmentFrame) {
        when(db.queryForList(contains("FROM room_jobs"),eq(job),eq(owner))).thenReturn(List.of(Map.of("state","READY")));
        when(db.queryForList(contains("FROM room_versions"),eq(job))).thenReturn(List.of(Map.of("version",latest,"ready",ready,"manifest_key","m/"+latest)));
        when(storage.read("m/"+latest)).thenReturn("{\"ready\":true,\"navigation\":{\"floorY\":0.3,\"boundary\":[[-2,-2],[2,-2],[2,2]]}}");
        var row=new HashMap<String,Object>(Map.of("id",camera,"scene_version",cameraVersion,"revision",revision,"image_width",1280,"image_height",720,"updated_at",updated));
        row.put("geometry",geometry);
        when(db.queryForList(contains("FROM room_tracking_cameras"),eq(camera),eq(job))).thenReturn(List.of(row));
        var aligned=new HashMap<String,Object>();aligned.put("frame_id",alignmentFrame);
        when(db.queryForList(contains("SELECT frame_id FROM room_camera_alignments"),eq(job),eq(camera))).thenReturn(List.of(aligned));
        return new LocalizationExportController(db,JSON,new TrackingController(db,storage,JSON,mock(PlatformTransactionManager.class)));
    }
    MockHttpServletRequest request(String account) { var r=new MockHttpServletRequest();r.setAttribute("roomOwner",account);return r; }
    static final String SFM="{\"center\":{\"x\":2,\"y\":1.8,\"z\":-1},\"worldFromCamera\":[0,0,1,0,-1,0,1,0,0],\"intrinsics\":{\"fx\":900,\"fy\":900,\"cx\":640,\"cy\":360,\"k1\":-0.1,\"k2\":0},\"source\":\"sfm\",\"inliers\":47,\"reprojectionErrorPx\":1.8}";

    @Test void exportsALocalizedCameraInTheContractFrame() {
        var out=controller(3,3,SFM).export(job,camera,request(owner));
        assertEquals(1,out.get("schema_version"));assertEquals("local:"+job,out.get("room_id"));assertEquals("local:"+camera,out.get("camera_id"));
        assertEquals(job+":v3",out.get("scene_revision"));assertEquals("1280x720",out.get("geometry_revision"));assertEquals(revision.toString(),out.get("calibration_id"));
        assertNull(out.get("ptz_state_revision"));assertEquals("localized",out.get("status"));assertEquals("sfm_pnp",out.get("method"));
        assertEquals("room_rh_z_up_meters",out.get("coordinate_system"));assertEquals("opencv_x_right_y_down_z_forward",out.get("camera_axes"));assertEquals("row_major",out.get("matrix_layout"));
        assertMatrix(new double[][]{{0,0,1,2},{-1,0,0,1},{0,-1,0,1.5},{0,0,0,1}},(double[][])out.get("T_world_from_camera"),1e-12);
        var quality=(Map<?,?>)out.get("quality");
        assertEquals(47,quality.get("inliers"));assertEquals(1.8,quality.get("reprojection_rmse_px"));assertTrue(quality.containsKey("inlier_ratio"));assertNull(quality.get("inlier_ratio"));
        assertEquals("frame-17",out.get("frame_id"));assertEquals("2026-12-06T16:00:01Z",out.get("localized_at"));
        assertFalse(out.containsKey("limitations"));
        assertDoesNotThrow(() -> JSON.writeValueAsString(out));
    }
    @Test void floorPointCameraIsMarkedPlanarAndUsesTheRecordedMethodNameOnlyForMapPoses() {
        var out=controller(3,3,SFM.replace("\"sfm\"","\"floor-points\"")).export(job,camera,request(owner));
        assertEquals("floor_points_homography",out.get("method"));assertEquals(List.of("planar_homography_not_full_6dof"),out.get("limitations"));
        assertNull(out.get("frame_id"));assertNotNull(out.get("T_world_from_camera"));
        var recorded=controller(3,3,SFM.replace("\"inliers\"","\"method\":\"aliked_lightglue_pnp\",\"inlierRatio\":0.4,\"inliers\"")).export(job,camera,request(owner));
        assertEquals("aliked_lightglue_pnp",recorded.get("method"));assertEquals(0.4,((Map<?,?>)recorded.get("quality")).get("inlier_ratio"));
    }
    @Test void anLhcCameraIsPublishedUnderItsLhcIdsAndIsStaleAfterRelinking() {
        var export=controller(3,3,SFM);
        var row=new HashMap<String,Object>(Map.of("id",camera,"scene_version",3,"revision",revision,"image_width",1280,"image_height",720,"updated_at",updated,"geometry",SFM));
        row.putAll(Map.of("source","lhc","lhc_room_id","room-1","lhc_camera_id","cam-2","geometry_revision","g7","ptz_state_revision","p3"));
        when(db.queryForList(contains("FROM room_tracking_cameras"),eq(camera),eq(job))).thenReturn(List.of(row));
        when(db.queryForList(contains("FROM room_lhc_links"),eq(job))).thenReturn(List.of(Map.of("lhc_room_id","room-1")));
        var linked=export.export(job,camera,request(owner));
        assertEquals("room-1",linked.get("room_id"));assertEquals("cam-2",linked.get("camera_id"));assertEquals("g7",linked.get("geometry_revision"));
        assertEquals("p3",linked.get("ptz_state_revision"));assertEquals("localized",linked.get("status"));
        when(db.queryForList(contains("FROM room_lhc_links"),eq(job))).thenReturn(List.of(Map.of("lhc_room_id","room-2")));
        var relinked=export.export(job,camera,request(owner));
        assertEquals("room-1",relinked.get("room_id"));assertEquals("stale",relinked.get("status"));assertNull(relinked.get("T_world_from_camera"));
        when(db.queryForList(contains("FROM room_lhc_links"),eq(job))).thenReturn(List.of());
        assertEquals("stale",export.export(job,camera,request(owner)).get("status"));
    }
    @Test void staleOrUnlocalizedCamerasPublishNoPose() {
        var stale=controller(4,3,SFM).export(job,camera,request(owner));
        assertEquals("stale",stale.get("status"));assertNull(stale.get("T_world_from_camera"));assertEquals(job+":v3",stale.get("scene_revision"));
        var none=controller(3,3,null).export(job,camera,request(owner));
        assertEquals("unlocalized",none.get("status"));assertNull(none.get("T_world_from_camera"));assertNull(none.get("method"));
    }
    @Test void frameIdComesFromTheNewestAppliedAlignmentElseTheGeometryAndLocalizedAtFromTheGeometry() {
        var withFrame=SFM.replace("\"source\"","\"frameId\":\"geometry-frame\",\"localizedAt\":\"2026-12-06T15:59:58.250Z\",\"source\"");
        var out=controller(3,3,withFrame).export(job,camera,request(owner));
        assertEquals("frame-17",out.get("frame_id"));assertEquals("2026-12-06T15:59:58.250Z",out.get("localized_at"));
        verify(db).queryForList(argThat((String sql) -> sql.contains("SELECT frame_id FROM room_camera_alignments") && sql.contains("state='APPLIED'") && sql.contains("ORDER BY updated_at DESC LIMIT 1") && !sql.contains("updated_at=?")),eq(job),eq(camera));
        assertEquals("geometry-frame",controller(3,3,withFrame,true,null).export(job,camera,request(owner)).get("frame_id"));
        assertNull(controller(3,3,SFM,true,null).export(job,camera,request(owner)).get("frame_id"));
    }
    @Test void aNewerRoomVersionThatIsNotReadyYetMakesThePoseStaleInsteadOfAConflict() {
        var out=controller(4,3,SFM,false,"frame-17").export(job,camera,request(owner));
        assertEquals("stale",out.get("status"));assertNull(out.get("T_world_from_camera"));assertEquals(job+":v3",out.get("scene_revision"));
        var other=assertThrows(ResponseStatusException.class,() -> controller(4,3,SFM,false,null).export(job,camera,request(UUID.randomUUID().toString())));
        assertEquals(HttpStatus.NOT_FOUND,other.getStatusCode());
    }
    @Test void anotherOwnersCameraIsNotFound() {
        var controller=controller(3,3,SFM);
        var error=assertThrows(ResponseStatusException.class,() -> controller.export(job,camera,request(UUID.randomUUID().toString())));
        assertEquals(HttpStatus.NOT_FOUND,error.getStatusCode());
        verify(db,never()).queryForList(contains("FROM room_tracking_cameras"),eq(camera),eq(job));
    }
}
