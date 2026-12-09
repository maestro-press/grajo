---
title: Public report links
---

# Public report links

A report mail can carry a link that opens one report version in a browser, for someone who does not
use Crow and has no Crow account. That link goes to a small, separate process: the **public-link
listener**. It serves exactly three things, and nothing else:

- `GET /r/<token>` — one report version, for the person that version was mailed to;
- `POST /r/<token>/comment` — a comment on that version, from that recipient;
- a sandboxed "this link doesn't open a report" page for every other path, including `/`.

It has no database, no dashboard and no route to any of Crow's private pages. Whoever can reach the
listener's port can reach the report links and nothing else. That is why the whole feature is a
matter of what sits **in front of** that one port.

## The one rule

> **The listener is the ONLY thing you map in public.** Whatever front you use, it publishes the
> listener's port and nothing else. Do not map your dashboard, your gateway or any other Crow port
> on that host, and do not put the listener on a shared address that also answers something else.

Two habits keep that rule true, and both are part of every front below:

1. **Map only the listener's port.** One address, one port, one backend.
2. **Never add or strip response headers on that host.** The listener already sends the headers that
   keep a report page safe (`Content-Security-Policy: sandbox`, `X-Robots-Tag: noindex`,
   `Cache-Control: no-store`, `Referrer-Policy: no-referrer`). Don't add, remove or rewrite
   `Content-Security-Policy`: **Check** passes only when that header is exactly the listener's, so a
   changed one fails Check (safely: nothing unsafe is served). Don't remove or weaken the listener's
   other headers either. Check reads only the status code, `Content-Security-Policy` and
   `X-Robots-Tag`, so it won't notice a front that strips `Cache-Control` or `Referrer-Policy`. Caddy's
   `header_down -Content-Security-Policy` and a Cloudflare Transform Rule on CSP are the usual edits
   that break a working front.

## Set it up

Every front is the same three steps:

1. put the front in place, mapping only the listener's port;
2. save the **https address that front answers** in **Settings → Remote tool exposure → Public report
   links** (the CLI twin is `node scripts/cli/reports-public-origin.mjs set <address>`);
3. press **Check** there.

Check asks the address for three paths — a token-shaped report path, `/`, and `/dashboard` — and
passes only when all three are the listener's own sandboxed "not a report" page. A 200, a login page
or a redirect means the address reaches something else, probably the dashboard, and it says so.

You can also run the same check from a shell:

```bash
node scripts/cli/reports-public-origin.mjs check
```

It prints the same sentence and exits 0 only when the address passed.

## (a) The Tailscale artifacts sidecar with Funnel on 8443

The sample install. The artifacts bundle can run a Tailscale sidecar container next to Crow; it
serves Crow's own dashboard on the tailnet (443) and the public-link listener on Funnel port 8443,
from the same node.

- **Map:** in the sidecar's `serve.json`, the 8443 entry (`HTTPS`, Funnel on) points at the
  listener only — `http://<the listener's bind address>:3093`.
- **Headers:** nothing on that path adds or strips the listener's headers; do not put another proxy
  in front of the sidecar that does.
- **Restart the sidecar container after editing `serve.json`.** It reads that file when the container
  starts, so an edit alone changes nothing.
- **Address to save:** the address Funnel gives you for that port, for example
  `https://crow.example.ts.net:8443`.
- **Check:** press it after the container is back up.

Only Funnel 8443 is public here; 443 stays tailnet-only, so the dashboard is never exposed.

## (b) Caddy on this host, or on a VPS

A normal DNS name and a normal certificate. Caddy can run on the same machine as the listener, or on
a small VPS that reaches this host over the tailnet.

Same host:

```caddyfile
reports.example.com {
  reverse_proxy 127.0.0.1:3093
}
```

On a VPS, the site block is the same and the upstream is this host's tailnet address and the
listener's port.

- **Map:** that one site to that one upstream. No other route, no `/` pointing at the gateway.
- **Headers:** do not use `header_down -Content-Security-Policy` (or any other `header_down` that
  removes what the listener sent).
- **Address to save:** `https://reports.example.com`.
- **Check:** press it once Caddy has its certificate.

## (c) Cloudflare Tunnel

A tunnel from Cloudflare to the listener works the same way, with one extra warning.

- **Map:** a tunnel public hostname with only the listener as its service (for example
  `http://127.0.0.1:3093`). Nothing else on that tunnel.
- **Headers:** do not add a Transform Rule that sets or removes Content-Security-Policy on that
  hostname.
- **Cache:** add a **Cache Rule that bypasses the cache for the whole hostname.** A cached report page
  would be handed to the next visitor, and a cached "not found" would outlive the link.
- **What Cloudflare sees:** the tunnel's request logs record **every link**, token and all, because
  Cloudflare terminates the connection. If that matters to your household, use (a) or (d) instead —
  with those, the only party that sees a link is the front you already run, and Tailscale does not
  keep a per-path request log of it.
- **Address to save:** `https://reports.example.com`.
- **Check:** press it once the tunnel is healthy.

## (d) Tailnet only (Serve without Funnel)

For a household where every reader is on the tailnet. Nothing is public at all.

- **Map:** a Tailscale **Serve** (not Funnel) entry on 443 or 8443, pointing only at the listener.
- **Headers:** the same rule applies here — nothing in between may add or strip the listener's
  headers.
- **Address to save:** this host's tailnet address, for example `https://crow.example.ts.net:8443`.
- **Check:** press it from a tailnet device.
- **What to tell your readers:** the link only opens on a device signed in to your tailnet.

## Turning links off

Two different switches, and it matters which one you want:

- **Stop new links:** open **Settings → Remote tool exposure → Public report links** and press
  **Turn off**, or run `node scripts/cli/reports-public-origin.mjs clear`. New report mail carries no
  public link from then on; links already mailed keep working until their token expires.
- **Stop every link, including ones already out:** remove the public mapping (the Funnel entry, the
  Caddy site, the tunnel hostname). The listener keeps running for whatever still reaches it on the
  host, but nothing outside can.

An address is never trusted from the past: if an older build kept one in the database, the settings
page offers it once and asks you to confirm it is your own address, and **Use it** only succeeds when
that address passes the same Check.

## Where the address lives

`<CROW_HOME>/secrets/reports-public-origin.json`, an owner file — never a database row. The database
is readable and writable by contained bots, and whoever chose this address would choose where every
public link in your report mail points.