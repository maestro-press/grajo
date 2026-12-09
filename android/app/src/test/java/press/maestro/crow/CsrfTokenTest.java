package press.maestro.crow;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

/**
 * The widget's CSRF token, without Android.
 *
 * Since 2026-11-19 the gateway's token is SERVER-BOUND (an HMAC of the session id) and delivered by
 * GET /dashboard/csrf as {"token":"…"}; the old crow_csrf cookie is gone, and the header it used to
 * feed is what got every tap and push-switch POST refused with 403. So the app now asks for the token
 * (CsrfToken.fromJson parses that answer) and keeps the cookie value only as the fallback for a
 * gateway older than that change (CsrfToken.choose).
 *
 * Parsed here by hand, never with org.json: org.json's methods are stubs under the JVM.
 */
public class CsrfTokenTest {

    /** What GET /dashboard/csrf really answers: base64url, 43 characters for a SHA-256 HMAC. */
    private static final String REAL = "3q2-7wBFZk1sT9pQxYcVbNmLkJhGfDsAeRtuIow_1b8";

    // ---- fromJson ------------------------------------------------------------

    @Test
    public void fromJsonReadsTheTokenTheGatewaySends() {
        assertEquals(REAL, CsrfToken.fromJson("{\"token\":\"" + REAL + "\"}"));
        assertEquals(REAL, CsrfToken.fromJson("{\"token\": \"" + REAL + "\"}"));
        assertEquals(REAL, CsrfToken.fromJson("{ \"token\" :\t\"" + REAL + "\"\n}"));
        assertEquals(REAL, CsrfToken.fromJson("{\"token\":\"" + REAL + "\",\"other\":1}"));
        assertEquals("abc", CsrfToken.fromJson("{\"token\":\"abc\"}"));
    }

    @Test
    public void fromJsonAcceptsEveryCharacterATokenMayHold() {
        String all = "AZaz09._~+/=-";
        assertEquals(all, CsrfToken.fromJson("{\"token\":\"" + all + "\"}"));
    }

    @Test
    public void fromJsonIsNullForAnythingThatIsNotTheToken() {
        assertNull(CsrfToken.fromJson(null));
        assertNull(CsrfToken.fromJson(""));
        assertNull(CsrfToken.fromJson("   "));
        assertNull(CsrfToken.fromJson("{}"));
        assertNull(CsrfToken.fromJson("{\"other\":\"x\"}"));
        // A non-string token is not a token.
        assertNull(CsrfToken.fromJson("{\"token\":123}"));
        assertNull(CsrfToken.fromJson("{\"token\":null}"));
        assertNull(CsrfToken.fromJson("{\"token\":true}"));
        assertNull(CsrfToken.fromJson("{\"token\":{}}"));
        assertNull(CsrfToken.fromJson("{\"token\":[\"abc\"]}"));
        // "token" as a VALUE, not a key: the shape a JSON error answer has.
        assertNull(CsrfToken.fromJson("{\"error\":\"token\"}"));
        assertNull(CsrfToken.fromJson("{\"token\"}"));
        assertNull(CsrfToken.fromJson("{\"token\":}"));
    }

    @Test
    public void fromJsonIsNullForJunkAndForUnterminatedAnswers() {
        assertNull(CsrfToken.fromJson("junk"));
        assertNull(CsrfToken.fromJson("<!doctype html><html><body>Sign in</body></html>"));
        assertNull(CsrfToken.fromJson("null"));
        assertNull(CsrfToken.fromJson("{\"token\":\"abc"));
        assertNull("an escape is not a plain token", CsrfToken.fromJson("{\"token\":\"abc\\u0031\"}"));
        assertNull("an empty token is no token", CsrfToken.fromJson("{\"token\":\"\"}"));
    }

    @Test
    public void fromJsonRefusesAnOversizedToken() {
        String ok = repeat('a', 512);
        assertEquals(ok, CsrfToken.fromJson("{\"token\":\"" + ok + "\"}"));
        assertNull(CsrfToken.fromJson("{\"token\":\"" + repeat('a', 513) + "\"}"));
        assertNull(CsrfToken.fromJson("{\"token\":\"" + repeat('a', 4096) + "\"}"));
    }

    @Test
    public void fromJsonRefusesCharactersATokenNeverHolds() {
        assertNull(CsrfToken.fromJson("{\"token\":\"abc def\"}"));
        assertNull(CsrfToken.fromJson("{\"token\":\"abc$def\"}"));
        assertNull(CsrfToken.fromJson("{\"token\":\"abc;def\"}"));
        assertNull(CsrfToken.fromJson("{\"token\":\"abc,def\"}"));
        assertNull(CsrfToken.fromJson("{\"token\":\"abc<def>\"}"));
        assertNull(CsrfToken.fromJson("{\"token\":\"t\u00f6k\u00e9n\"}"));
    }

    // ---- choose --------------------------------------------------------------

    @Test
    public void choosePrefersTheFetchedToken() {
        assertEquals(REAL, CsrfToken.choose(REAL, "crow_session=s1; crow_csrf=oldvalue"));
        assertEquals(REAL, CsrfToken.choose(REAL, null));
    }

    @Test
    public void chooseFallsBackToAnOldGatewaysCookie() {
        assertEquals("oldvalue", CsrfToken.choose(null, "crow_session=s1; crow_csrf=oldvalue"));
        assertEquals("oldvalue", CsrfToken.choose(null, "crow_csrf=oldvalue"));
        assertEquals("oldvalue", CsrfToken.choose(null, "crow_csrf=oldvalue; crow_session=s1"));
        // Sent exactly as the cookie holds it: the old gateway compared it raw.
        assertEquals("a+b/c==", CsrfToken.choose(null, "crow_csrf=a+b/c=="));
    }

    @Test
    public void chooseFallsBackToTheOldCookieWhateverTheSessionCookiesNameIs() {
        // The dashboard session cookie's name is per instance once the gateway's per-instance cookie
        // names land, so it is never read by name: the fallback is the ONE by-name lookup, and it only
        // ever names crow_csrf.
        assertEquals("oldvalue", CsrfToken.choose(null, "__Host-crow_session_1a2b3c4d=s1; crow_csrf=oldvalue"));
        assertEquals("oldvalue", CsrfToken.choose(null, "crow_session_local=s1; crow_csrf=oldvalue"));
        assertEquals(REAL, CsrfToken.choose(REAL, "__Host-crow_session_1a2b3c4d=s1; crow_csrf=oldvalue"));
    }

    @Test
    public void chooseIsNullWhenNeitherIsThere() {
        assertNull(CsrfToken.choose(null, null));
        assertNull(CsrfToken.choose(null, ""));
        assertNull(CsrfToken.choose(null, "crow_session=s1"));
        assertNull(CsrfToken.choose(null, "crow_csrf="));
        assertNull(CsrfToken.choose(null, "crow_session=s1; crow_csrf=; x=1"));
        // A cookie whose NAME merely starts the same way is not the crow_csrf cookie.
        assertNull(CsrfToken.choose(null, "crow_csrf_extra=oldvalue"));
    }

    // ---- csrfUrlFor ----------------------------------------------------------

    @Test
    public void csrfUrlForIsTheGatewaysDashboardCsrfUrl() {
        assertEquals("a gateway on a port, an act endpoint", "https://h:8444/dashboard/csrf",
                CsrfToken.csrfUrlFor("https://h:8444/dashboard/widgets-api/needs-me/act"));
        assertEquals("a plain gateway port", "http://100.64.20.2:3001/dashboard/csrf",
                CsrfToken.csrfUrlFor("http://100.64.20.2:3001/dashboard/widgets-api/push"));
        assertEquals("the default port is not written", "https://h/dashboard/csrf",
                CsrfToken.csrfUrlFor("https://h/dashboard/widgets-api/push"));
    }

    @Test
    public void csrfUrlForKeepsTheGatewaysPathPrefix() {
        // A Crow served under a prefix answers /crow/dashboard/csrf, never /dashboard/csrf.
        assertEquals("one segment", "https://h/crow/dashboard/csrf",
                CsrfToken.csrfUrlFor("https://h/crow/dashboard/widgets-api/push"));
        assertEquals("several segments", "https://h/a/b/dashboard/csrf",
                CsrfToken.csrfUrlFor("https://h/a/b/dashboard/widgets-api/needs-me/act"));
        assertEquals("a prefixed gateway on a port", "https://h:8444/crow/dashboard/csrf",
                CsrfToken.csrfUrlFor("https://h:8444/crow/dashboard/widgets-api/needs-me/act"));
    }

    @Test
    public void csrfUrlForCutsAtTheFirstDashboardSegment() {
        assertEquals("the first segment is the gateway's", "https://h/dashboard/csrf",
                CsrfToken.csrfUrlFor("https://h/dashboard/widgets-api/x/dashboard/y"));
        assertEquals("and it is still the first", "https://h/crow/dashboard/csrf",
                CsrfToken.csrfUrlFor("https://h/crow/dashboard/widgets-api/dashboard/push"));
    }

    @Test
    public void csrfUrlForIsNullWithoutADashboardSegment() {
        assertNull("null", CsrfToken.csrfUrlFor(null));
        assertNull("empty", CsrfToken.csrfUrlFor(""));
        assertNull("a bare gateway", CsrfToken.csrfUrlFor("https://h:8444/"));
        assertNull("a gateway with no path", CsrfToken.csrfUrlFor("https://h:8444"));
        assertNull("a path with no dashboard segment",
                CsrfToken.csrfUrlFor("https://h/widgets-api/push"));
        assertNull("a /dashboard that is not a segment", CsrfToken.csrfUrlFor("https://h/dashboard"));
        assertNull("a segment that only starts the same way",
                CsrfToken.csrfUrlFor("https://h/dashboards/widgets-api/push"));
        assertNull("junk", CsrfToken.csrfUrlFor("not a url"));
    }

    @Test
    public void csrfUrlForIgnoresAQueryOrFragmentThatLooksLikeOne() {
        // Query and fragment are never where a path segment lives, and never carried along.
        assertNull("a query that looks like one",
                CsrfToken.csrfUrlFor("https://h/widgets-api/push?next=/dashboard/"));
        assertNull("a fragment that looks like one",
                CsrfToken.csrfUrlFor("https://h/widgets-api/push#/dashboard/"));
        assertEquals("a real segment still wins over a query", "https://h/dashboard/csrf",
                CsrfToken.csrfUrlFor("https://h/dashboard/widgets-api/push?x=/dashboard/"));
        assertEquals("and the query is not carried", "https://h/crow/dashboard/csrf",
                CsrfToken.csrfUrlFor("https://h/crow/dashboard/widgets-api/push?x=1&y=/dashboard/"));
        assertEquals("nor is a fragment", "https://h/crow/dashboard/csrf",
                CsrfToken.csrfUrlFor("https://h/crow/dashboard/widgets-api/push#frag"));
    }

    // ---- decide --------------------------------------------------------------

    /** Whether a {@link CsrfToken#decide} answer is the SKIP marker (send no POST at all). */
    private static boolean skips(String decision) {
        return CsrfToken.SKIP.equals(decision);
    }

    @Test
    public void decideSkipsThePostWhenTheGatewayNeverAnswered() {
        // A timeout, offline, an exception on the socket: the gateway did not speak, which is
        // unreachable — NOT signed out. The POST is not sent (its caller sees status 0).
        assertTrue("no answer, no cookie", skips(CsrfToken.decide(false, null, null)));
        assertTrue("no answer, an old gateway's cookie",
                skips(CsrfToken.decide(false, null, "__Host-crow_session_1a2b3c4d=s1; crow_csrf=old")));
        assertTrue("no answer never uses a value", skips(CsrfToken.decide(false, REAL, "crow_csrf=old")));
    }

    @Test
    public void decideSendsTheFetchedToken() {
        assertEquals("over an old cookie", REAL, CsrfToken.decide(true, REAL, "crow_csrf=old"));
        assertEquals("with no cookie", REAL, CsrfToken.decide(true, REAL, null));
    }

    @Test
    public void decideFallsBackToAnOldGatewaysCookieOnlyWhenAnswered() {
        // A gateway without /dashboard/csrf answers 404: an answer, and its cookie is what it wants.
        assertEquals("a 404 and the cookie", "old", CsrfToken.decide(true, null, "crow_session=s1; crow_csrf=old"));
        assertEquals("a 404 and only the cookie", "old", CsrfToken.decide(true, null, "crow_csrf=old"));
        assertEquals("sent exactly as the cookie holds it", "a+b/c==",
                CsrfToken.decide(true, null, "crow_csrf=a+b/c=="));
    }

    @Test
    public void decideSendsWithoutATokenWhenAnsweredWithNothing() {
        assertNull("no cookie", CsrfToken.decide(true, null, null));
        assertNull("a cookie that is not the old csrf one", CsrfToken.decide(true, null, "crow_session=s1"));
        assertNull("an empty old csrf cookie", CsrfToken.decide(true, null, "crow_csrf="));
    }

    @Test
    public void decideSkipsOnlyWhenNothingAnswered() {
        assertFalse("an answer with a token is a token", skips(CsrfToken.decide(true, REAL, "crow_csrf=old")));
        assertFalse("an answer with a cookie is the cookie", skips(CsrfToken.decide(true, null, "crow_csrf=old")));
        assertFalse("an answer with nothing still sends", skips(CsrfToken.decide(true, null, null)));
    }

    private static String repeat(char c, int times) {
        StringBuilder out = new StringBuilder(times);
        for (int i = 0; i < times; i++) out.append(c);
        return out.toString();
    }
}