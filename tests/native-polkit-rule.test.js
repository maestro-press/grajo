/**
 * The polkit rule that lets the gateway's user start/stop/restart its own native
 * model units, and nothing else (scripts/ops/native-runtime/50-crow-native.rules).
 *
 * The RENDERED rule is evaluated in a `vm` context with a fake `polkit.addRule`, the
 * way polkitd's JS engine would call it: (action, subject) -> a polkit.Result, or
 * NOT_HANDLED for everything outside the one narrow grant.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";

import { renderPolkitRule } from "../scripts/ops/native-runtime/render-unit.mjs";

const RESULT = Object.freeze({ YES: "yes", NO: "no", AUTH_ADMIN: "auth_admin", AUTH_SELF: "auth_self", NOT_HANDLED: "not_handled" });

function loadRule(text) {
  const rules = [];
  const polkit = { Result: RESULT, addRule(fn) { rules.push(fn); }, log() {} };
  vm.runInNewContext(text, { polkit });
  assert.equal(rules.length, 1, "exactly one rule");
  return (actionId, details, user) => {
    const action = { id: actionId, lookup: (k) => details[k] };
    const r = rules[0](action, { user, local: true, active: true, isInGroup: () => false });
    return r === undefined || r === null ? RESULT.NOT_HANDLED : r;
  };
}

const MANAGE = "org.freedesktop.systemd1.manage-units";
const rule = loadRule(renderPolkitRule({ gatewayUser: "alex" }));

test("YES for start, stop and restart of a valid unit, for the configured user", () => {
  for (const verb of ["start", "stop", "restart"]) {
    for (const unit of ["crow-native@18100.service", "crow-native@18150.service", "crow-native@18199.service"]) {
      assert.equal(rule(MANAGE, { unit, verb }, "alex"), RESULT.YES, `${verb} ${unit}`);
    }
  }
});

test("not handled: another user", () => {
  for (const user of ["root", "bob", "alex2", "", undefined]) {
    assert.equal(rule(MANAGE, { unit: "crow-native@18100.service", verb: "start" }, user), RESULT.NOT_HANDLED, String(user));
  }
});

test("not handled: another unit", () => {
  for (const unit of [
    "crow-native@1.service", "crow-native@123.service", "crow-native@123456.service",
    // I3: only the native pool 18100-18199, never zero-padded, never another port.
    "crow-native@1024.service", "crow-native@65535.service", "crow-native@18099.service", "crow-native@18200.service",
    "crow-native@018100.service", "crow-native@0018100.service", "crow-native@8080.service", "crow-native@1810.service",
    "crow-native@181000.service", "crow-native@3001.service",
    "crow-native@18100.service.d", "crow-native@18100.socket", "crow-native@abcd.service",
    "crow-native@.service", "other.service", "crow-gateway.service", " crow-native@18100.service",
    "crow-native@18100.service\n", "xcrow-native@18100.service", undefined, null, 18100,
  ]) {
    assert.equal(rule(MANAGE, { unit, verb: "start" }, "alex"), RESULT.NOT_HANDLED, JSON.stringify(unit));
  }
});

test("not handled: another verb", () => {
  for (const verb of ["enable", "disable", "mask", "unmask", "reload", "kill", "reload-or-restart", "try-restart", "", undefined]) {
    assert.equal(rule(MANAGE, { unit: "crow-native@18100.service", verb }, "alex"), RESULT.NOT_HANDLED, String(verb));
  }
});

test("not handled: another action", () => {
  for (const id of [
    "org.freedesktop.systemd1.manage-unit-files", "org.freedesktop.systemd1.reload-daemon",
    "org.freedesktop.systemd1.set-environment", "org.freedesktop.login1.reboot", "org.freedesktop.systemd1.manage-units.x",
  ]) {
    assert.equal(rule(id, { unit: "crow-native@18100.service", verb: "start" }, "alex"), RESULT.NOT_HANDLED, id);
  }
});

test("render refuses a user name that is not a plain account name", () => {
  for (const gatewayUser of ["", "a\"b", "a b", "root\n", "x');polkit", "../x", undefined]) {
    assert.throws(() => renderPolkitRule({ gatewayUser }), /user/i, String(gatewayUser));
  }
});
