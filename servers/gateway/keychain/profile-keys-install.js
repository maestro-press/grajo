/**
 * The gateway's profile-key wiring.
 *
 * At boot the gateway LOADS (never mints: minting is boot-key.js's job, which runs
 * first) this instance's keychain key and, when it is usable, builds the profile
 * keyring (provider-key-box.js `makeProfileKeyring`, purpose `profile`) and
 * installs it into servers/shared/profile-key-reader.js, where the
 * `includeKeys: true` profile readers and the settings pages open a profile key
 * sealed at rest (`apiKeySealed: sk1:`).
 *
 * Instance sync does not use it: profile keys are device-local and never travel
 * (outbound strips them, inbound keeps this instance's own).
 *
 * No usable key: nothing is installed, so a sealed key reads as no key. Only the
 * gateway calls this; a stdio server, a bundle or a bot never does, so none of them
 * ever holds the keyring.
 */
import { loadKeychainKey } from "./key.js";
import { makeProfileKeyring } from "./provider-key-box.js";
import { readProfileKey } from "../ai/profile-keys.js";
import { installProfileKeys } from "../../shared/profile-key-reader.js";

/**
 * @param {{crowHome?: string}} [args]
 * @returns {boolean} true when a usable keyring was installed
 */
export function installGatewayProfileKeys({ crowHome } = {}) {
  let key = null;
  try { key = loadKeychainKey(crowHome ? { crowHome } : undefined); } catch { key = null; }
  if (!key) {
    installProfileKeys({ keyring: null, read: null });
    return false;
  }
  const keyring = makeProfileKeyring(key);
  installProfileKeys({
    keyring,
    read: (profile, kind) => readProfileKey(profile, { kind, keyring }),
  });
  return true;
}
