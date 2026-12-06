package room;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.*;

class AlignmentGeometryTest {
    final ObjectMapper json=new ObjectMapper();
    final TrackingController.Navigation room=new TrackingController.Navigation(new double[][]{{0,0},{4,0},{4,4},{0,4}},0);

    ObjectNode result() throws Exception {
        return (ObjectNode)json.readTree("""
            {"geometry":{"center":{"x":2,"y":1.5,"z":3},"worldFromCamera":[1,0,0,0,-1,0,0,0,-1],
              "intrinsics":{"fx":500,"fy":500,"cx":320,"cy":240,"k1":0.01,"k2":0},"source":"sfm","inliers":80,"reprojectionErrorPx":0.7},
             "homography":[1,0,0,0,1,0,0,0,1],"points":[],"fitErrorMeters":0}""");
    }
    ObjectNode with(String field,Object value) throws Exception {
        var result=result();((ObjectNode)result.get("geometry")).set(field,json.valueToTree(value));return result;
    }

    @Test void acceptsResultsWithoutTheOptionalDiagnosticFields() throws Exception {
        var fitted=AlignmentGeometry.validate(result(),640,480,room);
        assertFalse(fitted.geometry().has("method"));
    }
    @Test void acceptsAndKeepsTheNewOptionalFields() throws Exception {
        var result=result();var g=(ObjectNode)result.get("geometry");
        g.put("method","aliked_lightglue_pnp");g.put("inlierRatio",0.42);g.put("intrinsicsSource","self_fitted");g.put("localizedAt","2026-12-06T10:15:30.123Z");
        var fitted=AlignmentGeometry.validate(result,640,480,room);
        assertEquals("aliked_lightglue_pnp",fitted.geometry().get("method").asText());assertEquals(0.42,fitted.geometry().get("inlierRatio").asDouble());
        assertEquals("self_fitted",fitted.geometry().get("intrinsicsSource").asText());assertEquals("2026-12-06T10:15:30.123Z",fitted.geometry().get("localizedAt").asText());
        g.put("method","changed");assertEquals("aliked_lightglue_pnp",fitted.geometry().get("method").asText(),"Geometry must be a deep copy");
        for(var method:AlignmentGeometry.METHODS)AlignmentGeometry.validate(with("method",method),640,480,room);
        for(var source:AlignmentGeometry.INTRINSICS_SOURCES)AlignmentGeometry.validate(with("intrinsicsSource",source),640,480,room);
        AlignmentGeometry.validate(with("inlierRatio",0),640,480,room);AlignmentGeometry.validate(with("inlierRatio",1),640,480,room);
    }
    @Test void rejectsBadEnumsRatiosAndTimestamps() throws Exception {
        for(var bad:new ObjectNode[]{with("method","hloc"),with("method",3),with("intrinsicsSource","guessed"),with("inlierRatio",1.01),
                with("inlierRatio",-0.1),with("inlierRatio","0.5"),with("localizedAt","yesterday"),with("localizedAt",17)})
            assertThrows(IllegalArgumentException.class,() -> AlignmentGeometry.validate(bad,640,480,room));
    }
}
