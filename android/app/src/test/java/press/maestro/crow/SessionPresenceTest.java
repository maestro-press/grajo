package press.maestro.crow;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

/**
 * The widget's whole question about a sign-in: did the browser send this gateway ANY cookie?
 *
 * It must never name a cookie. The dashboard session cookie's name is per instance once the gateway's
 * per-instance cookie names land (`__Host-crow_session_1a2b3c4d`, `crow_session_local`, …), so looking
 * for `crow_session=` is what would make both widgets read "signed out" and stop asking the server.
 * Whatever the name, the SERVER decides the rest (401/403/404, a login redirect), and every caller
 * treats those as signed out.
 *
 * Pure Java, so it runs on a plain JVM (org.json and the Android framework are not involved).
 */
public class SessionPresenceTest {

    // ---- present -------------------------------------------------------------

    @Test
    public void presentIsTrueForEverySessionCookieNameAnInstanceMints() {
        assertTrue(SessionPresence.present("crow_session=a"));
        assertTrue(SessionPresence.present("__Host-crow_session=a"));
        assertTrue(SessionPresence.present("__Host-crow_session_1a2b3c4d=a"));
        assertTrue(SessionPresence.present("crow_session_local=a"));
    }

    @Test
    public void presentIsTrueForAnyOtherCookieTheGatewaySent() {
        assertTrue(SessionPresence.present("x=1; y=2"));
        assertTrue(SessionPresence.present("x=1"));
        assertTrue(SessionPresence.present("__Host-crow_session_1a2b3c4d=a; other=b"));
        // Any position among the pairs, with the spaces a Cookie header really carries.
        assertTrue(SessionPresence.present("a=1;  __Host-crow_session_1a2b3c4d=v ;b=2"));
        // An empty VALUE is still a pair the browser sent: only the name has to be there.
        assertTrue(SessionPresence.present("crow_session="));
        // One real pair is enough, whatever rides beside it.
        assertTrue(SessionPresence.present("x=1; =v"));
        assertTrue(SessionPresence.present("a=b=c"));
    }

    @Test
    public void presentIsFalseForNoHeaderAndForAHeaderWithNoPair() {
        assertFalse(SessionPresence.present(null));
        assertFalse(SessionPresence.present(""));
        assertFalse(SessionPresence.present("  "));
        assertFalse(SessionPresence.present(";"));
        assertFalse(SessionPresence.present("; ;"));
        assertFalse(SessionPresence.present(";;"));
        assertFalse(SessionPresence.present(" ; ; "));
        // No `=` at all, and an empty NAME: neither is a cookie pair.
        assertFalse(SessionPresence.present("x"));
        assertFalse(SessionPresence.present("=v"));
        assertFalse(SessionPresence.present("=v; =w"));
        assertFalse(SessionPresence.present(" ; =v ; "));
    }
}