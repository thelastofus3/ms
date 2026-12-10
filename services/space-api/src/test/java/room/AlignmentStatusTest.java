package room;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import static org.junit.jupiter.api.Assertions.*;

class AlignmentStatusTest {
    @ParameterizedTest
    @CsvSource(nullValues="null",value={
            "QUEUED,queued,null,queued",
            "RUNNING,load_room_map,null,loading_map",
            "RUNNING,extract_features,null,extracting",
            "RUNNING,match_room,null,matching",
            "RUNNING,estimate_pose,null,estimating_pose",
            "RUNNING,validate_pose,null,validating",
            "RUNNING,null,null,loading_map",
            "READY,complete,null,localized",
            "APPLIED,applied,null,applied",
            "FAILED,failed,WORKER_TIMEOUT,timeout",
            "FAILED,expired,WORKER_TIMEOUT,timeout",
            "FAILED,failed,NO_MATCH,failed",
            "FAILED,failed,INSUFFICIENT_INLIERS,failed",
            "FAILED,expired,SCENE_MISMATCH,failed",
            "FAILED,expired,CALIBRATION_CHANGED,failed",
            "FAILED,failed,WORKER_ERROR,failed",
            "FAILED,failed,null,failed",
            "CANCELLED,cancelled,CANCELLED,cancelled"})
    void mapsStoredStateStageAndCodeToThePublicStatus(String state,String stage,String code,String expected) {
        assertEquals(expected,AlignmentController.publicStatus(state,stage,code));
    }

    @Test
    void deadlineFollowsTheWorkerBudgetWithinTheTenMinuteExpiry() throws Exception {
        var json=new ObjectMapper();var created=java.time.Instant.parse("2026-12-06T10:00:00Z");
        assertEquals(created.plusSeconds(600),AlignmentController.deadlineAt(created,json.readTree("{}")));
        assertEquals(created.plusSeconds(600),AlignmentController.deadlineAt(created,null));
        assertEquals(created.plusSeconds(32),AlignmentController.deadlineAt(created,json.readTree("{\"deadlineAt\":"+created.plusSeconds(32).toEpochMilli()+"}")));
        assertEquals(created.plusSeconds(600),AlignmentController.deadlineAt(created,json.readTree("{\"deadlineAt\":"+created.plusSeconds(900).toEpochMilli()+"}")));
        assertEquals(created.plusSeconds(600),AlignmentController.deadlineAt(created,json.readTree("{\"deadlineAt\":\"soon\"}")));
    }

    @Test
    void anExtendedExpiryAllowsALongerProcessorBudget() throws Exception {
        var json=new ObjectMapper();var created=java.time.Instant.parse("2026-12-06T10:00:00Z");var expiry=created.plusSeconds(1300);
        assertEquals(created.plusSeconds(1250),AlignmentController.deadlineAt(created,expiry,json.readTree("{\"deadlineAt\":"+created.plusSeconds(1250).toEpochMilli()+"}")));
        assertEquals(expiry,AlignmentController.deadlineAt(created,expiry,json.readTree("{}")));
        var row=new java.util.HashMap<String,Object>();row.put("created_at",java.sql.Timestamp.from(created));
        assertEquals(created.plusSeconds(600),AlignmentController.expiry(row));
        row.put("expires_at",java.sql.Timestamp.from(expiry));
        assertEquals(expiry,AlignmentController.expiry(row));
    }
}
