#!/usr/bin/env node
/**
 * A stand-in for Proton's `pass-cli`, for tests only (Argus's tests never run the real one or touch a real vault).
 * It answers the commands Argus uses with the JSON shapes and error texts of pass-cli's docs
 * (https://protonpass.github.io/pass-cli/), from a state file:
 *
 *   FAKE_PASS_STATE = path to JSON: { state: "ready"|"signed-out"|"locked"|"keyring", account, lock,
 *                     requireReason, vaults: { <name>: [{ id, title, username, email, password, urls, totp_uri,
 *                     totp, modify_time, type? }] } }
 *   FAKE_PASS_LOG   = path of a JSON-lines file: one { args, reason } per call (the test checks what was asked).
 *
 * A vault's share id is "share-<name>". `logout` signs the state out; `session lock` locks it.
 */
import fs from "node:fs";

const statePath = process.env.FAKE_PASS_STATE;
const logPath = process.env.FAKE_PASS_LOG;
const args = process.argv.slice(2);
const reason = process.env.PROTON_PASS_AGENT_REASON ?? null;
if (logPath) fs.appendFileSync(logPath, JSON.stringify({ args, reason }) + "\n");

const st = statePath ? JSON.parse(fs.readFileSync(statePath, "utf8")) : { state: "signed-out", vaults: {} };
const save = () => statePath && fs.writeFileSync(statePath, JSON.stringify(st, null, 2));
const fail = (msg) => {
  process.stderr.write(`Error: ${msg}\n`);
  process.exit(1);
};
const out = (v) => process.stdout.write(typeof v === "string" ? v + "\n" : JSON.stringify(v, null, 2) + "\n");
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const needSession = () => {
  if (st.state === "signed-out") fail("This operation requires an authenticated client");
  if (st.state === "keyring") fail("Could not access the keyring: NoStorageAccess (Windows Credential Manager)");
  if (st.state === "locked") fail("Session is locked. Run `pass-cli session unlock` first");
};
const findItem = () => {
  const shareId = opt("--share-id");
  const itemId = opt("--item-id");
  for (const [name, items] of Object.entries(st.vaults ?? {})) {
    if (`share-${name}` !== shareId) continue;
    const it = items.find((x) => x.id === itemId);
    if (it) return { name, it };
  }
  fail("Item not found");
};

if (args[0] === "--version") {
  out("pass-cli 1.4.2");
  process.exit(0);
}

switch (`${args[0]} ${args[1] ?? ""}`.trim()) {
  case "info --output":
    needSession();
    out({ user_id: "u-123", username: st.account?.split("@")[0] ?? "owner", email: st.account ?? "owner@example.com", release_track: "stable", session_has_lock: !!st.lock });
    break;
  case "item list": {
    needSession();
    const v = opt("--vault-name");
    if (!v || !st.vaults?.[v]) fail("Error finding vault");
    const items = st.vaults[v]
      .filter((x) => (opt("--filter-type") ? (x.type ?? "login") === opt("--filter-type") : true))
      .map((x) => ({ id: x.id, share_id: `share-${v}`, vault_id: `vault-${v}`, title: x.title, item_type: x.type ?? "login", state: "Active", flags: [], create_time: "2026-01-01T00:00:00Z", modify_time: x.modify_time ?? "2026-01-02T00:00:00Z" }));
    out({ items });
    break;
  }
  case "item view": {
    needSession();
    if (st.requireReason && !reason) fail("PROTON_PASS_AGENT_REASON must be set for agent sessions");
    const { name, it } = findItem();
    const field = opt("--field");
    if (field) {
      const map = { username: it.username, email: it.email, urls: (it.urls ?? []).join(","), password: it.password, totp_uri: it.totp_uri, title: it.title };
      const v = map[field];
      if (v === undefined || v === "") fail("Field does not exist");
      out(v);
      break;
    }
    out({
      item: {
        id: it.id,
        share_id: `share-${name}`,
        vault_id: `vault-${name}`,
        content: {
          title: it.title,
          note: "",
          item_uuid: `uuid-${it.id}`,
          content: { Login: { email: it.email ?? "", username: it.username ?? "", password: it.password ?? "", urls: it.urls ?? [], totp_uri: it.totp_uri ?? "", passkeys: [] } },
          extra_fields: it.extra_totp ? [{ name: "2FA", content: { Totp: it.extra_totp } }] : [],
        },
        state: "Active",
        flags: [],
        create_time: "2026-01-01T00:00:00Z",
        modify_time: it.modify_time ?? "2026-01-02T00:00:00Z",
      },
    });
    break;
  }
  case "item totp": {
    needSession();
    if (st.requireReason && !reason) fail("PROTON_PASS_AGENT_REASON must be set for agent sessions");
    const { it } = findItem();
    if (!it.totp) fail("Item does not have a TOTP");
    out({ totp: it.totp, expires_in: 21 });
    break;
  }
  case "logout":
  case "logout --force":
    st.state = "signed-out";
    save();
    out("Logged out");
    break;
  case "session lock":
    if (!st.lock) fail("No lock is configured for this session");
    st.state = "locked";
    save();
    out("Session locked");
    break;
  default:
    fail(`unknown command: ${args.join(" ")}`);
}
