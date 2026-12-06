package room;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.transaction.PlatformTransactionManager;
import java.util.*;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

class TrackingCameraDeleteTest {
    @Test void deletingACameraFailsItsUnappliedAlignmentsWithACode() {
        var db=mock(JdbcTemplate.class);var storage=mock(ObjectStorage.class);var job=UUID.randomUUID();var camera=UUID.randomUUID();var owner=UUID.randomUUID().toString();
        when(db.queryForList(contains("FROM room_jobs"),eq(job),eq(owner))).thenReturn(List.of(Map.of("state","READY")));
        when(db.queryForList(contains("FROM room_versions"),eq(job))).thenReturn(List.of(Map.of("version",2,"ready",true,"manifest_key","m/2")));
        when(storage.read("m/2")).thenReturn("{\"ready\":true,\"navigation\":{\"floorY\":0,\"boundary\":[[-2,-2],[2,-2],[2,2]]}}");
        when(db.queryForList(contains("FROM room_tracking_cameras"),eq(camera),eq(job))).thenReturn(List.of(Map.of("id",camera)));
        var request=new MockHttpServletRequest();request.setAttribute("roomOwner",owner);
        assertEquals(Map.of("deleted",true),new TrackingController(db,storage,new ObjectMapper(),mock(PlatformTransactionManager.class)).delete(job,camera,request));
        verify(db).update(argThat((String sql) -> sql.contains("SET state='FAILED'") && sql.contains("error_code='CALIBRATION_CHANGED'") && sql.contains("state='READY'")),eq(job),eq(camera));
        verify(db).update(contains("DELETE FROM room_tracking_cameras"),eq(camera),eq(job));
    }
}
