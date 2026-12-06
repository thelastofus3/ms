package room;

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
}
