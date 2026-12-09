package press.maestro.crow;

/**
 * The widget's CSRF token, without Android (so it is testable on a plain JVM).
 *
 * Until 2026-11-19 the gateway ran a double-submit check and set a non-HttpOnly `crow_csrf` cookie,
 * so the widget could echo that cookie's value in `x-crow-csrf`. It no longer sets that cookie: the
 * token is now server-bound (an HMAC of the session id) and DELIVERED by `GET /dashboard/csrf` as
 * `{"token":"…"}`, which is what {@link #fromJson} reads. The old cookie value is kept only as a
 * fallback for a gateway older than that change ({@link #choose}).
 *
 * Pure Java on purpose: `org.json`'s methods are stubs under the JVM, and this answer is one string
 * from one key — parsing it here is what makes the whole decision unit-testable.
 *
 * This class holds the ONE place in the app that looks a cookie up by NAME, and only the old
 * `crow_csrf` one: a gateway from before 2026-11-19 set that cookie with a fixed name and compared
 * its value raw, so echoing it is the only way to speak to such a gateway. Nothing else may name a
 * cookie: the session cookie's name is per instance once the gateway's per-instance cookie names land
 * (`__Host-crow_session_1a2b3c4d`, `crow_session_local`, … — see {@link SessionPresence}).
 *
 * Two more answers live here so they are JVM-tested, never guessed at a socket:
 * {@link #csrfUrlFor} builds the gateway's own `/dashboard/csrf` URL from a widget endpoint (keeping
 * a gateway served under a path prefix), and {@link #decide} answers what the POST does with the
 * fetch's result — including the case where the gateway never answered at all.
 */
final class CsrfToken {

    /** The cookie the pre-2026-11-19 gateway set (fallback only; never set by today's gateway). */
    private static final String COOKIE_PREFIX = "crow_csrf=";

    /**
     * The one path segment every widget endpoint hangs off, and the CSRF URL's own path: every widget
     * endpoint is `<gateway>/dashboard/widgets-api/…`, so the token lives at `<gateway>/dashboard/csrf`
     * — whatever prefix the gateway itself is served under.
     */
    private static final String DASHBOARD_SEGMENT = "/dashboard/";
    private static final String CSRF_PATH = "/dashboard/csrf";

    /**
     * What {@link #decide} answers when the POST must not be sent at all: the token fetch got no
     * answer (a timeout, offline, an exception on the socket), which is an unreachable gateway, not a
     * signed-out app. A NUL is never part of a token, so no fetched token and no cookie value can be
     * mistaken for it.
     */
    static final String SKIP = "\u0000";

    /** No token the gateway mints is anywhere near this long (a base64url HMAC is 43 chars). */
    static final int MAX_LENGTH = 512;

    private static final String KEY = "\"token\"";

    private CsrfToken() {
    }

    /**
     * The gateway's `GET /dashboard/csrf` URL for a widget endpoint, or null when the endpoint has no
     * `/dashboard/` path segment (then there is nothing to ask).
     *
     * The URL is cut at the endpoint's FIRST `/dashboard/` segment and given that path back, so a Crow
     * served under a prefix asks its own dashboard: `https://h/crow/dashboard/widgets-api/push` →
     * `https://h/crow/dashboard/csrf`. Cutting at the endpoint's protocol+host+port instead (what the
     * app used to do) drops the prefix and asks the host's root, which is not this gateway.
     *
     * Only the PATH is searched — a `?x=/dashboard/` query or a `#/dashboard/` fragment is not a path
     * segment — and neither a query nor a fragment is ever carried into the answer.
     */
    static String csrfUrlFor(String endpoint) {
        if (endpoint == null) return null;
        int pathEnd = endpoint.length();
        for (int i = 0; i < endpoint.length(); i++) {
            char c = endpoint.charAt(i);
            if (c == '?' || c == '#') {
                pathEnd = i;
                break;
            }
        }
        int at = endpoint.substring(0, pathEnd).indexOf(DASHBOARD_SEGMENT);
        if (at < 0) return null;
        return endpoint.substring(0, at) + CSRF_PATH;
    }

    /**
     * The `token` string of a `{"token":"…"}` answer, or null.
     *
     * Null for anything that is not that: a null/empty/non-JSON body, a missing key, a token that is
     * not a string, an unterminated or escaped one, an empty one, one longer than {@link #MAX_LENGTH},
     * or one holding a character a token never holds (a token is base64url/standard base64:
     * `[A-Za-z0-9._~+/=-]`). Never throws.
     */
    static String fromJson(String body) {
        if (body == null) return null;
        int at = body.indexOf(KEY);
        while (at >= 0) {
            int i = at + KEY.length();
            i = skipSpace(body, i);
            if (i < body.length() && body.charAt(i) == ':') {
                i = skipSpace(body, i + 1);
                if (i < body.length() && body.charAt(i) == '"') return value(body, i + 1);
            }
            // A `"token"` that is a VALUE, not a key (an error answer names it): keep looking.
            at = body.indexOf(KEY, at + 1);
        }
        return null;
    }

    /** The characters after the opening quote up to the closing one, when they are a token. */
    private static String value(String body, int start) {
        StringBuilder out = new StringBuilder();
        for (int i = start; i < body.length(); i++) {
            char c = body.charAt(i);
            if (c == '"') return out.length() == 0 ? null : out.toString();
            // An escape (a backslash followed by a quote or a codepoint) is not the plain token the
            // gateway sent, and a backslash is not a token character.
            if (c == '\\') return null;
            if (out.length() >= MAX_LENGTH) return null;
            if (!isTokenChar(c)) return null;
            out.append(c);
        }
        return null; // never closed: not JSON
    }

    private static boolean isTokenChar(char c) {
        if ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')) return true;
        return c == '.' || c == '_' || c == '~' || c == '+' || c == '/' || c == '=' || c == '-';
    }

    private static int skipSpace(String body, int from) {
        int i = from;
        while (i < body.length()) {
            char c = body.charAt(i);
            if (c != ' ' && c != '\t' && c != '\n' && c != '\r') break;
            i++;
        }
        return i;
    }

    /**
     * The token to echo: the fetched one when there is one (today's gateway), else the old
     * `crow_csrf` cookie's value exactly as the cookie header holds it (a gateway from before
     * 2026-11-19, which compared that value raw), else null — the POST then carries no header.
     *
     * The cookie is read only HERE and only by that name, and only when GET /dashboard/csrf gave no
     * token (so: a gateway that predates it). Every other cookie on the header is passed through
     * untouched and never inspected by name — the session cookie's name is per instance once the
     * gateway's per-instance cookie names land and is not ours to assume.
     */
    static String choose(String fetched, String cookieHeader) {
        if (fetched != null) return fetched;
        return cookieValue(cookieHeader);
    }

    /**
     * What the POST does with the token fetch's outcome: the token to echo, null when it goes without
     * one, or {@link #SKIP} when no POST may be sent at all.
     *
     * `answered` says whether the gateway answered the fetch with ANY HTTP status; `fetched` is the
     * token it delivered (if any); `cookieHeader` is the Cookie header the POST would carry.
     *
     * No answer is not signed out: a network blip used to fall back to a missing cookie, send the POST
     * untokened, take the gateway's 403 and draw "signed in" as gone. So no answer SKIPS the POST
     * (the caller sees a status 0, which is how it already treats an unreachable gateway: the cache is
     * kept and no sign-in state is drawn). An ANSWER is handled as before: the fetched token, else the
     * old `crow_csrf` cookie (a gateway from before 2026-11-19 has no `/dashboard/csrf` and answers
     * 404), else nothing — and the POST goes without the header.
     */
    static String decide(boolean answered, String fetched, String cookieHeader) {
        if (!answered) return SKIP;
        return choose(fetched, cookieHeader);
    }

    /**
     * The `crow_csrf` cookie's value from a Cookie header, or null when it is absent or empty.
     *
     * The one by-name lookup in the app (see the class comment): a fixed cookie name belonging to a
     * pre-2026-11-19 gateway, never a session cookie.
     */
    private static String cookieValue(String cookieHeader) {
        if (cookieHeader == null) return null;
        for (String part : cookieHeader.split(";")) {
            String pair = part.trim();
            if (pair.startsWith(COOKIE_PREFIX)) {
                String value = pair.substring(COOKIE_PREFIX.length());
                return value.isEmpty() ? null : value;
            }
        }
        return null;
    }
}