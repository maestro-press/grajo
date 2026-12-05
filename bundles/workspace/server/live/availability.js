/**
 * Live co-editing exists only where the ONLYOFFICE document server is: the instance that RUNS Workspace, whose
 * .env carries WORKSPACE_ONLYOFFICE_JWT_SECRET (bootstrap writes it). An ATTACHED instance (ops/attach.sh) is a
 * second Crow using the first one's Workspace: it deliberately has no editor secret and no editor plugin, so every
 * editor/live entry point there answers `not_available` with ONE fixed sentence — never an unsigned request, never
 * a crash, and never an HTTP call to a document server it does not own.
 */
import { WsError } from "../result.js";

export const LIVE_UNAVAILABLE_MESSAGE = "Live co-editing is not available on this Crow.";

export const isLiveAvailable = (cfg) => !!cfg?.jwtSecret;

/** The editor secret, or WsError("not_available"). Callers sign/verify only with what this returns. */
export function requireLiveSecret(cfg) {
  if (!isLiveAvailable(cfg)) throw new WsError("not_available", LIVE_UNAVAILABLE_MESSAGE);
  return cfg.jwtSecret;
}