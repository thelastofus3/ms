package room;

import com.fasterxml.jackson.databind.JsonNode;
import java.time.Instant;
import java.util.*;

/**
 * Saved camera pose → LHC Digital Twin contract v1 localization result ({@code contracts/space/localization-result.schema.json}).
 *
 * <p>Internal frame: the room is right-handed, Y up, metres; the manifest's {@code worldFromReconstruction} (column-major Sim(3) from
 * the COLMAP map) is already applied by the localizer, and the floor is the plane {@code y=floorY}. A saved camera's {@code geometry}
 * holds {@code worldFromCamera} R (row-major 3×3; its columns are the OpenCV camera axes x right, y down, z forward in the room) and
 * {@code center} C (optical centre in the room), so {@code p_room = R·p_camera + C}. (Three.js cameras look along −Z with Y up; this
 * pose is the OpenCV one, as solved by PnP: {@code R = R_cw^T}, {@code C = −R_cw^T t_cw}.)
 *
 * <p>Contract frame {@code room_rh_z_up_meters}: right-handed, Z up, metres, XY = floor, camera axes
 * {@code opencv_x_right_y_down_z_forward}, row-major 4×4, column vectors:
 * <pre>
 *   M = [[1,0,0,0],[0,0,-1,0],[0,1,0,-floorY],[0,0,0,1]]   (X'=X, Y'=−Z, Z'=Y−floorY; det of the 3×3 block = +1)
 *   T_world_from_camera = M · [[R, C],[0,0,0,1]]           so R' = M₃·R (det +1), C' = (Cx, −Cz, Cy−floorY)
 * </pre>
 * T[2][3] is therefore the camera's height above the floor. The origin is the internal world origin projected onto the floor and the
 * X axis is the internal X axis; their physical meaning has to be documented per room (or re-anchored later by a measured transform,
 * the schema reserves {@code room_from_world} for that). Units are metres because only calibrated (scale-saved) room versions are
 * published. Inverse: R = M₃ᵀ·R', C = M₃ᵀ·(C' + (0,0,floorY)).
 */
final class LocalizationExport {
    static final String COORDINATES="room_rh_z_up_meters", CAMERA_AXES="opencv_x_right_y_down_z_forward", LAYOUT="row_major";
    record Pose(double[] worldFromCamera,double[] center) {}

    /** Y-up row-major R (9) and centre (3) above a floor at {@code floorY} → contract row-major 4×4. */
    static double[][] toContract(double[] r,double[] c,double floorY) {
        check(r,c,floorY);
        return new double[][]{{r[0],r[1],r[2],c[0]},{-r[6],-r[7],-r[8],-c[2]},{r[3],r[4],r[5],c[1]-floorY},{0,0,0,1}};
    }
    /** Contract 4×4 → internal Y-up pose; inverse of {@link #toContract}. */
    static Pose fromContract(double[][] t,double floorY) {
        if(t==null || t.length!=4)throw new IllegalArgumentException("T_world_from_camera must be a 4x4 matrix.");
        for(var row:t)if(row==null || row.length!=4 || !TrackingHomography.finite(row))throw new IllegalArgumentException("T_world_from_camera must be a finite 4x4 matrix.");
        if(t[3][0]!=0 || t[3][1]!=0 || t[3][2]!=0 || t[3][3]!=1)throw new IllegalArgumentException("T_world_from_camera must be a rigid transform.");
        double[] r={t[0][0],t[0][1],t[0][2],t[2][0],t[2][1],t[2][2],-t[1][0],-t[1][1],-t[1][2]},c={t[0][3],t[2][3]+floorY,-t[1][3]};
        check(r,c,floorY);
        return new Pose(r,c);
    }
    static double determinant(double[] a) { return a[0]*(a[4]*a[8]-a[5]*a[7])-a[1]*(a[3]*a[8]-a[5]*a[6])+a[2]*(a[3]*a[7]-a[4]*a[6]); }
    private static void check(double[] r,double[] c,double floorY) {
        if(r==null || r.length!=9 || c==null || c.length!=3 || !TrackingHomography.finite(r) || !TrackingHomography.finite(c) || !Double.isFinite(floorY))
            throw new IllegalArgumentException("Camera pose must be a finite 3x3 rotation and centre.");
        for(int i=0;i<3;i++)for(int j=0;j<3;j++) {
            double dot=r[i]*r[j]+r[3+i]*r[3+j]+r[6+i]*r[6+j];
            if(Math.abs(dot-(i==j ? 1:0))>0.02)throw new IllegalArgumentException("Camera rotation is not orthonormal.");
        }
        if(Math.abs(determinant(r)-1)>0.03)throw new IllegalArgumentException("Camera rotation must be proper (det +1).");
    }

    /**
     * Contract object for one saved camera. {@code geometry} may be null (homography-only camera → {@code unlocalized}); a camera saved
     * for an older room version is {@code stale}. Neither publishes a pose. {@code roomId}/{@code cameraId} are the linked LHC ids, else
     * {@code local:<uuid>}; {@code frameId} may be null.
     */
    static Map<String,Object> result(String roomId,String cameraId,UUID job,int cameraSceneVersion,int latestSceneVersion,String geometryRevision,
            UUID calibration,JsonNode geometry,double floorY,String frameId,Instant localizedAt) {
        return result(roomId,cameraId,job,cameraSceneVersion,latestSceneVersion,geometryRevision,null,calibration,geometry,floorY,frameId,localizedAt);
    }
    static Map<String,Object> result(String roomId,String cameraId,UUID job,int cameraSceneVersion,int latestSceneVersion,String geometryRevision,
            String ptzStateRevision,UUID calibration,JsonNode geometry,double floorY,String frameId,Instant localizedAt) {
        var g=geometry==null || !geometry.isObject() ? null:geometry;boolean floorPoints=g!=null && "floor-points".equals(g.path("source").asText());
        String status=cameraSceneVersion!=latestSceneVersion ? "stale":g==null ? "unlocalized":"localized";
        var out=new LinkedHashMap<String,Object>();
        out.put("schema_version",1);out.put("room_id",roomId);out.put("camera_id",cameraId);out.put("scene_revision",job+":v"+cameraSceneVersion);
        out.put("geometry_revision",geometryRevision);out.put("calibration_id",calibration.toString());out.put("ptz_state_revision",ptzStateRevision);
        out.put("status",status);out.put("method",g==null ? null:method(g,floorPoints));
        out.put("coordinate_system",COORDINATES);out.put("camera_axes",CAMERA_AXES);
        double[][] t=null;
        if("localized".equals(status)) {
            var rotation=g.path("worldFromCamera");var centre=g.path("center");double[] r=new double[9];
            if(!rotation.isArray() || rotation.size()!=9)throw new IllegalArgumentException("Saved camera rotation is invalid.");
            for(int i=0;i<9;i++)r[i]=rotation.get(i).asDouble(Double.NaN);
            t=toContract(r,new double[]{centre.path("x").asDouble(Double.NaN),centre.path("y").asDouble(Double.NaN),centre.path("z").asDouble(Double.NaN)},floorY);
        }
        out.put("T_world_from_camera",t);out.put("matrix_layout",LAYOUT);
        var quality=new LinkedHashMap<String,Object>();
        quality.put("inliers",g!=null && g.path("inliers").isIntegralNumber() ? g.path("inliers").asInt():null);
        quality.put("inlier_ratio",g!=null && g.path("inlierRatio").isNumber() ? g.path("inlierRatio").asDouble():null);
        quality.put("reprojection_rmse_px",g!=null && g.path("reprojectionErrorPx").isNumber() ? g.path("reprojectionErrorPx").asDouble():null);
        out.put("quality",quality);out.put("frame_id",frameId);out.put("localized_at",localizedAt==null ? null:localizedAt.toString());
        if(floorPoints)out.put("limitations",List.of("planar_homography_not_full_6dof"));
        return out;
    }
    /** T1 adds {@code geometry.method}; older saved cameras only know whether they came from the room map (PnP) or floor points. */
    private static String method(JsonNode g,boolean floorPoints) {
        if(floorPoints)return "floor_points_homography";
        var m=g.path("method").asText("");
        return m.matches("[a-z0-9_]{1,64}") ? m:"sfm_pnp";
    }
}
