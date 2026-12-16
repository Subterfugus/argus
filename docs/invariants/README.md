# Invariants and property tests

Every bug fixed in the repo's history (git log, info.md, docs) that can be stated as a rule, written as a property
test, and the rules the code assumes without saying, each proved, property-tested, or broken by a counterexample.
Done on 2026-12-02 for 1.17.5, in three areas:

- [voice-calls.md](voice-calls.md): spoken text, always-on, call end rules and control lines, caller matching, limits.
- [time-data.md](time-data.md): spoken times and dates, recurrence, timers, money, watchers, markets, notices, study.
- [security-infra.md](security-infra.md): the asking rules, the web guard, sign-in domains, refused paths and keys,
  screen geometry, prompt budgets, settings merge, backups, the simulated test clock.

Each file has the bug catalog (with the bugs that can't be a property and why), the invariants with their status, the
counterexamples that were fixed, and the ones left for the owner to decide.

Labels: **Proved** means an exhaustive check over a finite domain, an SMT proof with z3 (both kept as tests), or a
short written proof. **Property-tested** means fast-check found nothing, which is not a proof.

Tests: `core/test/props/<area>-*.test.ts` (part of `npm test`, about 5 s together) and, for the phone's always-on
filter, `android/.../assistant/AlwaysOnAgreementTest.kt` against `alwayson-agreement.tsv`, a table generated from
the desktop's `alwayson.ts` that both sides must agree with.
