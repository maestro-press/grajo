---
name: local-events
description: Finds movie showtimes, concerts, local events and a venue's opening hours from the venue's own page, with the date, time zone and source on every time.
tools:
  - crow-browser
  - brave-search
---

# Local Events Skill

## Description
Finds what is happening near the person right now — movie showtimes, concerts and live music, local events, and a venue's opening hours — from the venue's own page. Every time Crow gives carries its date and time zone, and every answer names the page it came from.

## What It Covers
- Movie showtimes: "where is X playing near me", "what's on at the Y tonight"
- Concerts and live music
- Local events: festivals, markets, theatre, local games
- A venue's opening hours (one listing lookup)

**Not covered:** tickets or booking, directions, prices as fact, recurring watches, weather, anything behind a sign-in.

## Where To Search
- Use a city or ZIP named in the request, or earlier in the same conversation. Otherwise ask once: "Which city or ZIP should I look in?" Never guess. Never write the place to memory, a skill or a card unless the person asks.
- When the turn carries a `[Home]` line, search with its city and ZIP only, never a street address, and never repeat the address in the answer.

## Strategy
1. Pin down what, where and when (no date = today, in the instance time zone; say which).
2. Find the listing page: `brave_local_search` for venues ("cinemas near <ZIP>"); `brave_web_search` for "<title> showtimes <city>" or "<venue> events". One call at a time (the search provider refuses parallel calls); at most 2 searches.
3. Open it in the Crow browser early. Cinema, ticketing and event sites are built with JavaScript: go straight to `crow_browser_launch` → `crow_browser_navigate` → `crow_browser_wait_for` / `crow_browser_extract_text` (or `crow_browser_capture_responses` for the listing data). Use a plain page fetch only for static-looking pages; an empty shell means switch to the browser at once. Never use `bash` or command-line fetch tools.
4. Extract only the requested title, date and venue.
5. A bot check, sign-in or CAPTCHA: one browser try, then say so, give the link, and try the next source. For a CAPTCHA, offer the live browser view; never loop.
6. Limits: at most 3 pages opened and about 12 tool calls for the whole question. After 3 pages with no times, stop and answer with what was found.

No browser: say so and give the listing link.

## Answer Format
Give the times in a block like this one:

```
Naza, Saturday 29 November 2026 (CST):
- Springfield 8 Cinema: 4:10 PM, 7:00 PM, 9:45 PM
Source: <link to the page the times came from>
As of 9:42 PM CST, from the cinema's own page. Times change; check before you go.
```

Then:
- Every time has a date and time zone; every block has a source link and "as of".
- Never invent, round or extend times. Times seen only in a search snippet are labelled "from a search snippet, not checked".
- Not found: say so, and list what was tried and why it failed.

## Voice
The voice model has no browser. Voice offers to hand the question to a bot that has this skill.