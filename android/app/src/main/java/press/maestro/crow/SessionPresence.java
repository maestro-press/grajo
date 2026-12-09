package press.maestro.crow;

/**
 * Whether the cookie header says ANYTHING at all — the widget's only question about a sign-in, and it
 * never names a cookie.
 *
 * The dashboard session cookie's NAME is per instance once the gateway's per-instance cookie names
 * land: the gateway derives it from the instance (`__Host-crow_session_1a2b3c4d`, `crow_session_local`,
 * …), because one browser may hold sessions for several Crow boxes on one tailnet. So a widget cannot
 * look for `crow_session=` any more: it asks "did the browser send this gateway a cookie", and the
 * SERVER decides the rest — a session that is gone, renamed or not this instance's own login answers
 * 401/403/404, and a sign-in that is needed redirects towards the login page. Every caller treats both
 * as signed out.
 *
 * Pure Java on purpose (no Android types), so it is JVM-tested: {@code NeedsMeRefreshWorker.signedIn}
 * delegates here. {@link CsrfToken} is the ONE place a cookie is still read by NAME — the
 * pre-2026-11-19 `crow_csrf` fallback — and nothing else may.
 */
final class SessionPresence {

    private SessionPresence() {
    }

    /**
     * Whether the header holds at least one `name=value` pair whose name (trimmed) is not empty.
     *
     * False for null and for a header with no pair in it: "", spaces, `;`, `;;`, a pair with no `=`
     * (`x`), or a pair with no name (`=v`). No name is looked at and neither is the value — an empty
     * one is still a cookie the browser sent (`crow_session=`) — so a per-instance session cookie
     * name, an unknown one and the old name all answer the same way. Never throws.
     */
    static boolean present(String cookieHeader) {
        if (cookieHeader == null) return false;
        for (String part : cookieHeader.split(";")) {
            String pair = part.trim();
            if (pair.isEmpty()) continue;
            int eq = pair.indexOf('=');
            if (eq > 0 && !pair.substring(0, eq).trim().isEmpty()) return true;
        }
        return false;
    }
}