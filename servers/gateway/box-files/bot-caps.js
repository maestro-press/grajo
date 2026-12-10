/**
 * Box for bots (phase 3, §5): the per-BOT call cap on the Box door.
 *
 * One bot may make SIXTY Box calls per ten minutes and have at most FOUR in flight. A Bot Builder turn
 * is a model looping over tools: without a cap, "file everything in that folder" is a bulk export of the
 * owner's Box, so the cap is per bot id — NOT per mount, per session or per server instance — because a
 * bot opens a new session (and the gateway builds a new server) for every turn.
 *
 * A refused call costs nothing and reads nothing: `enter()` answers `{ok: false, code:
 * "too_many_calls"}` before any Box request is made, and the tool answers the fixed sentence in
 * `BOX_ERROR_TEXT.too_many_calls`. The in-flight slot is released by `leave()` on every path (the tool
 * wrapper uses try/finally), so a failed call never leaks a slot.
 *
 * The window is a sliding one: the timestamps of the last ten minutes' calls are kept, so a bot that
 * spent its sixty at once waits for the window to roll rather than for a fixed clock tick.
 *
 * Process-wide, keyed by bot id, in memory only: a restart starts the count again, which is the safe
 * direction for a rate limit (the alternative — a bot-writable counter — would let a bot reset its own).
 */

/** How many calls one bot may make in the window. */
export const BOX_BOT_CALLS_PER_WINDOW = 60;
/** The window's length. */
export const BOX_BOT_CALL_WINDOW_MS = 10 * 60 * 1000;
/** How many calls one bot may have in flight at once. */
export const BOX_BOT_CALLS_IN_FLIGHT = 4;

/** bot id → its cap. */
const caps = new Map();

/**
 * One bot's cap.
 *
 * @param {{now?: () => number}} [opts] the clock seam (tests)
 * @returns {{enter: () => {ok: true} | {ok: false, code: string}, leave: () => void, inFlight: () => number}}
 */
export function createBotBoxCap({ now = Date.now } = {}) {
  const stamps = [];
  let inFlight = 0;
  return {
    enter() {
      const at = now();
      // Forget the calls that fell out of the window first, so the count is the window's own.
      while (stamps.length && at - stamps[0] > BOX_BOT_CALL_WINDOW_MS) stamps.shift();
      if (stamps.length >= BOX_BOT_CALLS_PER_WINDOW) return { ok: false, code: "too_many_calls" };
      if (inFlight >= BOX_BOT_CALLS_IN_FLIGHT) return { ok: false, code: "too_many_calls" };
      stamps.push(at);
      inFlight += 1;
      return { ok: true };
    },
    leave() {
      if (inFlight > 0) inFlight -= 1;
    },
    inFlight: () => inFlight,
  };
}

/** The cap for one bot in THIS process (created on first use). */
export function botBoxCapFor(botId, opts = {}) {
  const id = typeof botId === "string" ? botId : "";
  let cap = caps.get(id);
  if (!cap) {
    cap = createBotBoxCap(opts);
    caps.set(id, cap);
  }
  return cap;
}

/** Test seam: forget every cap. */
export function _resetBotBoxCapsForTest() {
  caps.clear();
}