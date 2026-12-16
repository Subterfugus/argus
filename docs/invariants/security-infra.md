# Invariants: security and infrastructure

Area: the autonomy rules (`core/src/autonomy.ts`), the web guard (`tools/web/guard.ts`), Proton Pass site binding
(`vault/domain.ts`), path refusals (`tools/pc/files.ts`), the browser and screen sensitive-step checks
(`browser/sensitive.ts`, `computer/screen-sensitive.ts`), research's never-open list (`browser/research-sites.ts`),
screen geometry and keys (`screen/geometry.ts`, `screen/keys.ts`), backups (`backup.ts`), the local model's prompt
budget and gateway (`providers/budget.ts`, `tools/gateway.ts`), Claude's Haiku context rule and search
(`providers/claude.ts`), settings merging (`util/misc.ts`), PowerShell helpers (`util/proc.ts`, `util/psenv.ts`),
memory's near/duplicate bands (`memory/store.ts`) and the simulated test clock (`core/test/virtual-time.ts`).

Tests: `core/test/props/security-infra-*.test.ts` (guard, screen, policy, sites, paths, infra, clock): 66 tests,
about 1.5 s of wall time when `npm test` runs them alongside the others (the slowest file, infra, is 1.5 s alone; it
starts one Windows PowerShell for the quoting check).

Labels: **Proved** = exhaustive over a finite domain, or a written proof from the code where noted. **Property-tested**
= fast-check found nothing in the stated runs. **Counterexample** = a real input that broke the rule.

## Bug catalog

| Source | What went wrong | Rule it broke | Property / test |
|---|---|---|---|
| d396439 | Fetched pages and card images could reach 127.0.0.1 or the home network | Nothing the model chose reaches this PC or the LAN | guard: exhaustive `v4Private`; "a private IPv4 address in any URL spelling is refused"; IPv6 spellings; "a DNS name that resolves to any private address" |
| d396439 (design) | IPv4 written inside IPv6 (mapped, compatible, NAT64, 6to4) wasn't looked inside | Same | guard: "every IPv4 address embedded in IPv6 … gets the IPv4 verdict" |
| info.md Reliability | Claude's own WebFetch fetched private hosts from this PC | Same (the hook uses `privateName`/`privateAddress`) | Covered by the guard properties; the hook's wiring itself: not expressible here (needs the CLI's hook call) |
| guard (rebinding) | A DNS answer changing between check and connect | The checked address is the one connected to | Not expressible as a pure property: it lives in the socket's `lookup` (`checkedLookup`); existing example tests cover it |
| R03 | A paired token could approve its own dangerous PC action | Only this PC (or a trusted phone, or the PC the tool runs on) approves a PC-scoped dangerous card; only risky tools approved at the PC are remembered | policy: "R03: no card for a dangerous PC action is ever approved by a paired PC…" |
| R14 | An uncertain spoken answer was taken as yes | Uncertainty and negated yes are never approval; long answers count only if they start with yes/no | policy: three R14 properties |
| 9e1907f | "no problem" read as no, "yes but" as yes | A yes with a condition isn't a plain yes | policy: "a yes with a condition…" |
| 53c8304 | Device turns and turns after outside text ran risky tools unasked | Device and outside-text turns never get more than a PC turn | policy: exhaustive `decideCall` proofs |
| 0836e73, 598f692 | A phone's token could claim to be a PC (and a laptop a phone) | Admin and "phone counts as this PC" follow the paired kind | policy: exhaustive `adminClient`/`trustedPhone`/`turnOrigin`. The server's `pairedKind` lookup: not expressible here (needs the hub and auth store; covered by security-holes 1c/1d) |
| R25 | Picking "System default" didn't clear the saved device | `null` in a settings patch clears the key | infra: "R25: deepMerge is the plain merge…" |
| R05 | Safe file reads exposed Argus's own credentials | Read-aloud refuses credential folders and key files however written | paths: two `assertNotSensitive` properties |
| 8b4ab85 | Curly quotes ended a PowerShell single-quoted string | `psq(s)` reads back as exactly `s` in PowerShell 5.1 | infra: "8b4ab85: psq quotes any text…" (300 strings through a real powershell.exe) |
| 8b4ab85, e1abf0f | Network and device paths | Device and raw-disk paths are refused for every tool | paths: "every device or raw-disk path is refused…" and "ordinary files stay allowed" |
| c19b6f7 | pwsh's module folders broke Windows PowerShell 5.1 | Cleaning drops exactly pwsh's folders, keeps the rest in order | infra: "c19b6f7: PSModulePath cleaning…" |
| 1ba2503 | Backups: caps per kind, checked copies | Rotation never exceeds its caps, keeps the newest of each kind, is order-free and idempotent; the copy just made is never pruned | infra: rotation property and "pruning never removes the copy just made". "A bad copy rotates nothing" is code order (`rejectCopy` throws before `pruneBackups`); existing `backup.test.ts` covers it |
| d670355 | A restore could carry a short-read device list | Restores keep the live trust lists | Not expressed here: needs SQLite files; `backup.test.ts` covers it |
| 8f247d8, 024f61d, 7198102 | Sign-ins: lookalikes, http, user@host, sign-up forms | A login fills only on https pages of its own registrable domain | sites: registrable-domain properties and "never filled on a lookalike host, http, or a URL carrying a user name". Sign-up form detection, typing and the no-leak rule live in a real page (`fill.ts` over CDP): not expressible as pure properties (`vault-fill-real.test.ts` covers them) |
| 7f9380b | a site's name not taken as a site | — | Not expressed (needs the vault's item list) |
| 26deecc | Research's never-open list | A listed site is refused on every subdomain | sites: never-open properties (found the trailing-dot counterexample below) |
| 26deecc | `BrowserSession.back()` waited 30 s on a back-forward-cache restore | — | Not expressible: real browser timing |
| 8cc5782 | The browser agent didn't ask before deleting or unsubscribing | Destructive and security steps ask on any page | sites: "a step that deletes, cancels an order or changes a password asks…" |
| dd12fc6 | Computer use (new) | Clicks land on the pixel aimed at; the user's keys are never pressed; card numbers ask | screen and sites properties (found three counterexamples below) |
| info.md Computer use | A Windows security prompt swallowed all input | — | Not expressible: live only |
| ceeffd4 (bug A), 05f30b3 | The local prompt outgrew its budget | Gated tools reach the GPU model only through `more_tools`, each listed once | infra: "the GPU tool set lists every everyday tool once…"; the token totals stay in `prompt-budget.test.ts` |
| 0ce40e6 | Cloud-only arguments in the local prompts | The local copies of the help are byte-identical to the tools' own | infra: "proof (exhaustive over the three)…" |
| 92a5304 | Near memories (supersede) | A memory is never both duplicate and near; near is exactly the band below duplicate | infra: memory properties |
| 7f1d0ea | A voice turn stalled 45 s on the supersede answer | — | Not expressible as a property: a timeout (8 s) |
| claude.ts (owner's rule) | Haiku chats must never pass ~99k tokens | Compaction point + one capped tool result < 99k; the Haiku env always sets the window | infra: arithmetic proof and `sessionEnv` property |
| 26deecc | Claude turns got Argus's own `web_search` | With Claude's search on, `web_search` is dropped and nothing else | infra: `withClaudeSearch` property |
| 393a936 | Simulated clock (new) | Timers fire in due order, the clock is consistent | clock properties (found `Date()` below) |
| R04, R10–R13, 8becf29 | Server sockets: malformed targets, remote auth while off, null frames, pairing throttles, frame size before auth | — | Not expressed here: socket and hub state; `security.test.ts` covers them |
| R30 | `write_file` create could overwrite a file made at the same moment | — | Not expressible as a pure property: a filesystem race (`wx` flag) |

## Invariants

| Statement | Where | Status | How | Test |
|---|---|---|---|---|
| `v4Private` refuses exactly 0/8, 10/8, 100.64/10, 127/8, 169.254/16, 172.16/12, 192.0.0/24, 192.168/16, 198.18/15, 224/3 | guard.ts `v4Private` | **Proved** | Exhaustive over all 2^24 values of the three bytes it reads (by inspection it never reads the fourth), against a CIDR table written from the RFCs | guard: "proof (exhaustive)" |
| Any URL spelling of a private IPv4 (decimal, hex, octal, short forms, trailing dot, mapped/compatible/NAT64/6to4 IPv6) is refused before any connection | guard.ts `hostRefusal` (new, the same check `requestOnce` made inline) | Property-tested | 3,000 runs; and public addresses pass (2,000) | guard |
| Every spelling of a private IPv6 (compression, case, leading zeros, dotted tail, zone id) is refused; all spellings of the same 16 bytes get the same verdict | guard.ts `v6Bytes`, `privateAddress` | Property-tested | 3,000 + 3,000 runs | guard |
| A name resolving to any private address among others is refused | `privateDestination` | Property-tested | 500 runs, stubbed lookup | guard |
| `privateAddress`, `privateName`, `hostRefusal` never throw | guard.ts | Property-tested | 5,000 strings | guard |
| A device turn is never allowed more than the same turn at the PC; outside text, a tool's reason, `alwaysConfirm`, `viaCall` only add asking; standard ≤ frontier; modes ordered full ≤ auto ≤ confirm-risky ≤ confirm-all; a grant never lets a dangerous call through; the hard rules (alwaysConfirm, viaCall, device dangerous PC calls even in full, outside text, confirm-all, the file-tool exemption) | autonomy.ts `decideCall` | **Proved** | Exhaustive over all 24,576 `CallFacts` | policy |
| `ownerOnly` (1.18: schedule_call, a reminder's call_after, lock_pc) only ever removes a card, and only for a risky call in `auto` with no outside text, no tool reason, no `alwaysConfirm`, not on a phone call and not a device's turn (for a file tool those two rules never applied; none is `ownerOnly`). What it can't cover: outside text read in an *earlier* turn of the chat, so a call set with no card isn't `vetted` and its purpose is only a topic on the call (`ownerCallPrompt` `unvetted`, the call's spoken yes covers one step at a time); `update_timer` rewriting a purpose and `timers.create` drop the mark; tested in `security-holes.test.ts` 1e and `calls-scheduled.test.ts` | autonomy.ts `decideCall` | **Proved** | Exhaustive over all 24,576 `CallFacts` | policy |
| A paired PC's turn is always a device turn; a phone's only with trustPhone off; turning the switch off never trusts more | `turnOrigin` | **Proved** | Exhaustive over sources × clients × flags | policy |
| A phone is never admin; with trustPcs off only this PC's app is; `trustedPhone` is a phone with trustPhone not off | `adminClient`, `trustedPhone`, `seesComputerUse` | **Proved** | Exhaustive | policy |
| A PC-scoped dangerous card is approved only at the PC, by the PC it runs on, or by a phone with the phone switch; only risky tools approved at the PC are remembered | `ConfirmManager.respond` | Property-tested | 3,000 runs, fake Db | policy |
| Spoken answers: unsure → null; negated yes → never yes; > 6 words → only a leading yes/no; a yes with a condition → never plain yes; total | `parseYesNo` | Property-tested | 4,000 runs each | policy |
| A host's registrable domain is itself or a dot-suffix of it; idempotent; every subdomain shares it | vault/domain.ts | Property-tested | 5,000 runs each | sites |
| A login is never filled on a lookalike (suffix tricks, glued labels, homographs), on http, or with userinfo in the URL; it is filled on its site over https | `pageMatches` | Property-tested | 3,000 runs | sites |
| `pageMatches` never throws and says ok only for https pages on one of the login's sites | `pageMatches` | Property-tested | 3,000 runs | sites |
| A never-open site is refused on every subdomain, any case, `www.`, port, path and trailing dot; only its own subdomains; what the owner types round-trips | research-sites.ts | Counterexample → fixed, then Property-tested | 3,000 runs | sites |
| A Luhn-valid card number is found with any grouping and with text or other numbers around it | `hasCardNumber` | Counterexample → fixed, then Property-tested | 4,000 runs | sites |
| Password, card and identity fields are never typed into; destructive and security steps ask on any page | `refuseTyping`, `sensitiveReason` | Property-tested | 3,000 runs each | sites |
| Device and raw-disk paths are refused under any case, slash mix, doubled separator after the prefix and trailing separator, for every tool; ordinary drive, `\\?\C:\`, UNC and `\\?\Volume{…}\file` paths are allowed | files.ts `resolveUserPath` → `checkPath` | Property-tested | 4,000 + 1,000 runs | paths |
| Read-aloud refuses credential folders (any case, `\\?\`, `.\`, `..\`, slashes) and key files under every spelling that opens them (`::$DATA`, `:$DATA`) | `assertNotSensitive` | Property-tested | 400 + 400 runs (real files in a temp folder for the second) | paths |
| Image → physical → image is the identity on every axis | geometry.ts `toPhysical`/`toImage` | **Proved** in exact arithmetic (written proof below); **Proved** in floating point exhaustively for every 16:9, 16:10 and 21:9 size from 1 to 8,192 wide and 39 listed monitor sizes at three offsets; Property-tested for any rectangle up to 8K (20,000 runs) | | screen |
| A click always lands inside the rectangle; the picture never passes 1,568 px or 1.15 MP, never upscales, is never empty; `toImage` is null exactly outside the frame; a zoom region covers its pixels and stays inside; the virtual screen contains every monitor | geometry.ts | Property-tested | 10,000–30,000 runs each | screen |
| Ctrl+Alt+End, Ctrl+Alt+Delete and Win+L are never pressed, in any spelling, order, repeat or with extra keys | keys.ts `refusedCombo` | Counterexample → fixed, then Property-tested | 3,000 runs each | screen |
| `parseCombo` throws an Error or returns integer codes and string names | keys.ts | Counterexample → fixed, then Property-tested | 5,000 runs | screen |
| `more_tools` routes only to a gateway tool (never itself), whatever the registry answers | gateway.ts | Counterexample → fixed, then Property-tested | 3,000 runs | infra |
| The GPU tool set keeps every everyday tool once, in order, puts `more_tools` where the first gated tool was, lists every gated tool in it, and holds nothing gated or cloud-only; the CPU set has neither | budget.ts `gpuToolSet`, `cpuToolSet` | Property-tested | 2,000 runs | infra |
| The local copies of `CALL_AFTER_HELP`, `CALL_AFTER_UPDATE_HELP`, `APPROVE_HELP` are byte-identical to the tools' own | budget.ts `CLOUD_ONLY_ARGS` | **Proved** | All three checked: the help and the argument are gone from the local text | infra |
| `deepMerge` is the plain merge over own keys (null clears), never changes a prototype, doesn't touch its input, and is idempotent | util/misc.ts | Counterexample ×2 → fixed, then Property-tested | 4,000 + 3,000 runs | infra |
| PSModulePath cleaning drops exactly pwsh's folders and is idempotent | util/psenv.ts | Property-tested | 2,000 runs | infra |
| `psq(s)` evaluates to `s` in Windows PowerShell 5.1 | util/proc.ts | Property-tested | 300 strings over quotes (straight and curly), `$`, backtick, newlines, emoji | infra |
| Backup rotation: ≤ 7 daily + 4 weekly, ≤ 10 manual, ≤ 5 each before-restore/update; the newest of each kind kept; order-free; idempotent; the new copy never pruned | backup.ts `keepSet`, `pruneBackups` | Property-tested | 3,000 runs; 60 runs on real files | infra |
| A backup name round-trips to its time, and a name that isn't a real time isn't a backup | `parseBackupName` | Counterexample → fixed, then Property-tested | 3,000 + 3,000 runs | infra |
| `cosine` is in [-1, 1], symmetric, scale-free; a memory is never both duplicate and near (different texts); near is exactly the band below duplicate; a `{"replace": false}` reply is never a replace | memory/store.ts | Property-tested | 3,000–4,000 runs | infra |
| No Haiku request passes 99k tokens: 120k window − 33k = 87k compaction point, plus one capped tool result (32,000 chars ≤ 10,667 tokens at ≥ 3 chars a token) = 97.7k; the turn stop is 95k | claude.ts | **Proved** (arithmetic, given the CLI's 33k reserve, stated in the code) | | infra |
| A Haiku session always sets the 120k window and drops overrides; others are untouched | `sessionEnv` | Property-tested | 2,000 runs | infra |
| With Claude's search on, exactly `web_search` is dropped, the rest kept in order; idempotent | `withClaudeSearch` | Property-tested | 2,000 runs | infra |
| Simulated clock: timers fire in (due, creation) order; Date.now, `new Date()` and performance.now agree with the due time; cleared timers never fire; intervals keep their period; `Date()` returns a string | core/test/virtual-time.ts | Counterexample (`Date()`) → fixed, then Property-tested | 300 + 200 runs against a reference event queue | clock |

### Written proof: the screen mapping round-trips (exact arithmetic)

One axis: `w` physical pixels shown as `iw` image pixels, 1 ≤ iw ≤ w, 0 ≤ x < iw. `toPhysical` gives
px = ⌊(x + ½)·w/iw⌋, so 2·px·iw ≤ (2x+1)·w < 2·(px+1)·iw. `toImage` gives y = ⌊(px + ½)·iw/w⌋; y = x needs
2xw ≤ (2px+1)·iw < 2(x+1)·w.
- Lower: (2px+1)·iw = 2·px·iw + iw > (2x+1)·w − 2iw + iw = (2x+1)·w − iw ≥ (2x+1)·w − w = 2xw.
- Upper: (2px+1)·iw ≤ (2x+1)·w + iw ≤ (2x+1)·w + w = 2(x+1)·w, with equality only if 2·px·iw = (2x+1)·w and
  iw = w, i.e. 2px = 2x+1, impossible by parity. So it is strict.
- In range: px ≤ (2x+1)·w/(2iw) ≤ (2iw−1)·w/(2iw) < w, so the clamp never moves it.
z3 (5.4.1) was given the same integer constraints and returned "unknown" after 20 s (nonlinear), so it isn't in the
tests; the floating-point cases are checked exhaustively instead (above).

## Counterexamples fixed

| Where | Counterexample (shrunk) | Fix | Regression test |
|---|---|---|---|
| `screen/keys.ts` `refusedCombo` | `"win+l+l"`, `"lwin+rwin+l"`: Win and L held, yet not refused (the check counted names, not keys) | Count distinct key names | screen: Win+L property |
| `screen/keys.ts` `keyName` | `"__proto__"` returned `Object.prototype` as a key code; `"constructor"` a function (the `in` check saw inherited members) | `Object.hasOwn` | screen: parseCombo totality |
| `browser/research-sites.ts` `researchRefuses` | `https://mail.google.com./` (trailing dot: the same site to DNS and Chrome) was opened by research | Strip trailing dots before matching | sites: never-open property |
| `computer/screen-sensitive.ts` `hasCardNumber` | `"4111 1111 1111 1111 123"` (a card number then its CVV) and `"123 4111 1111 1111 1111"` weren't seen as a card number, so typing them in a screen task didn't ask | Also try every run of whole digit groups (13–19 digits); the old check still runs, so it only finds more | sites: card property |
| `tools/gateway.ts` route (and `gpuToolSet`'s two `in` checks) | `{tool: "constructor"}` passed the gateway's name check. Not reachable today (the registry is a Map, so it then said "isn't available") | `Object.hasOwn` | infra: gateway property |
| `util/misc.ts` `deepMerge` | A JSON patch `{"__proto__": {"trustPcs": false}}` set the merged object's prototype, so the merged settings inherited a value nobody stored. Not an escalation today: phones' patches pass an allowlist of top-level keys and `sanitizeSettings` rebuilds each section | Skip `"__proto__"` keys | infra: R25 property |
| `util/misc.ts` `deepMerge` | `deepMerge({}, {a: {a: {a: null}}})` stored the null (a new subtree was copied as is), and a second, identical patch then removed it | A new subtree is merged into `{}`, so its nulls clear too | infra: idempotence property |
| `backup.ts` `parseBackupName` | `jarvis-20261340-000000-daily.db` (month 13, day 40) was read as a backup from February 2027 | Accept only a name whose time formats back to itself | infra: backup-name property |
| `core/test/virtual-time.ts` | `Date()` (without `new`) threw a TypeError under the simulated clock; the real one returns a string | A Proxy whose `apply` returns the simulated time as a string | clock: `Date()` test |

None of these changes anything a user sees, except the card check, which now asks in the one case it was meant to
and missed (a screen task typing a grouped card number next to other digits).

## Counterexamples and gaps left for the owner

- **The web guard doesn't refuse `::ffff:0:a.b.c.d`** (IPv4-translated, RFC 6052 SIIT) or Teredo (`2001::/32`) forms of
  a private address. Windows routes neither to the IPv4 network without a translator on the LAN, so no fetch reaches
  the home network through them today; refusing them would also be harmless. The local-use NAT64 prefix
  `64:ff9b:1::/48` is refused already (the NAT64 check looks only at the first four bytes).
- **The bare names `home.arpa` (and other listed suffixes with no label before them, which have a dot)** aren't refused
  by name; their DNS answer is still checked, so a private answer is refused.
- **Win+Shift+L and other Win+L combinations with extra modifiers** are pressed. Whether Windows locks on them wasn't
  checked (it would mean pressing them for real).
- **Paths:** `\\.\` alone and `\.\PhysicalDrive0` are normalised by Node to `\` and `\PhysicalDrive0` (this drive's
  root and an ordinary file) before the check, and the file tools then use that normalised path, so what is checked is
  what is opened. A share named `pipe.` or `pipe ` (trailing dot or space) passes the pipe check; whether an SMB server
  maps it to its pipes wasn't tried (it needs a real server).
- **Memory:** when two notes have the same words but their embeddings differ (an embedder change), `findDuplicate` and
  `findNear` both name the old one; `remember` checks duplicates first, so nothing goes wrong.
- `budget.ts` still reads `LOCAL_DESCRIPTIONS[t.name]` and `CLOUD_ONLY_ARGS[t.name]` by plain indexing; only a tool
  named after an `Object.prototype` member could trip it, and none is.
