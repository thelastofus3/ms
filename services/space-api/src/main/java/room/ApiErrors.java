package room;

import org.slf4j.LoggerFactory;
import org.springframework.http.*;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import org.springframework.web.bind.MethodArgumentNotValidException;
import org.springframework.http.converter.HttpMessageNotReadableException;
import java.util.Map;

@RestControllerAdvice
public class ApiErrors {
    @ExceptionHandler(RoomQuotaService.QuotaExceeded.class)
    ResponseEntity<?> quota(RoomQuotaService.QuotaExceeded e) {
        return ResponseEntity.status(HttpStatus.CONFLICT).body(Map.of("code","QUOTA_EXCEEDED","dimension",e.dimension,"message",e.getReason()));
    }
    @ExceptionHandler(IllegalArgumentException.class)
    ResponseEntity<?> invalid(IllegalArgumentException e) { return ResponseEntity.badRequest().body(Map.of("message",e.getMessage())); }
    @ExceptionHandler({MethodArgumentNotValidException.class,HttpMessageNotReadableException.class})
    ResponseEntity<?> invalidBody(Exception e) { return ResponseEntity.badRequest().body(Map.of("message","Invalid request fields")); }
    /** A failure with a machine-readable code (LHC proxy, localization gates); the web keys its messages and retries on code/retryable. */
    static class Coded extends ResponseStatusException {
        final String code;final boolean retryable;final String lhcRequestId;final HttpHeaders headers=new HttpHeaders();
        @Override public HttpHeaders getHeaders() { return headers; }
        Coded retryAfter(long seconds) { headers.set(HttpHeaders.RETRY_AFTER,Long.toString(seconds));return this; }
        Coded(HttpStatusCode status,String code,String message,boolean retryable) { this(status,code,message,retryable,null); }
        Coded(HttpStatusCode status,String code,String message,boolean retryable,String lhcRequestId) { super(status,message);this.code=code;this.retryable=retryable;this.lhcRequestId=lhcRequestId; }
    }
    @ExceptionHandler(Coded.class)
    ResponseEntity<?> coded(Coded e) {
        var body=new java.util.LinkedHashMap<String,Object>();body.put("message",e.getReason());body.put("code",e.code);body.put("retryable",e.retryable);
        if(e.lhcRequestId!=null)body.put("lhcRequestId",e.lhcRequestId);
        // Browsers read Retry-After of a same-origin fetch, but the body copy survives proxies that drop it.
        var retryAfter=e.getHeaders().getFirst(HttpHeaders.RETRY_AFTER);
        if(retryAfter!=null)try { body.put("retryAfterSeconds",Long.parseLong(retryAfter)); } catch(NumberFormatException ignored) { /* Header only. */ }
        return ResponseEntity.status(e.getStatusCode()).headers(e.getHeaders()).body(body);
    }
    @ExceptionHandler(ResponseStatusException.class)
    ResponseEntity<?> status(ResponseStatusException e) { return ResponseEntity.status(e.getStatusCode()).headers(e.getHeaders()).body(Map.of("message",e.getReason()==null ? "Request failed":e.getReason())); }
    @ExceptionHandler(Exception.class)
    ResponseEntity<?> unavailable(Exception e) {
        LoggerFactory.getLogger(ApiErrors.class).error("Room request failed",e);
        return ResponseEntity.status(HttpStatus.SERVICE_UNAVAILABLE).body(Map.of("message","Room service or storage is unavailable. Retry shortly."));
    }
}
