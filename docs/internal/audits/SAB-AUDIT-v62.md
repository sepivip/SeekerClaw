# SAB-AUDIT-v62 — SeekerClaw Agent Self-Knowledge Audit

> **Date:** 2026-12-24
> **SAB Version:** v4
> **Mode:** Delta
> **Scope:** BAT-1790. A spending record that version 2.4.0 or older left on a phone with no burner key counts as "no burner" again, so spends route to the main wallet. Importing a key over it starts with caps at 0. The Burner Wallet screen no longer offers a new setup when a key is there but can't be read.
> **Diff range:** `55cf3bd1` (main)..this PR.
> **Method:**
> - Scored the text on `main` against the new code (pre-fix), then the text in this PR (post-fix).
> - Read every agent-visible mention of the burner's state: the Wallets block and the tool-error line in `buildSystemBlocks()`, `ledgerMessage()`, the DIAGNOSTICS.md "Burner Wallet" section, the `burner-wallet` skill, and the descriptions of `wallet_status`, `wallet_set_caps`, `agent_pay` and the Solana spend tools.
> - Compared each claim with `CapEnforcer.status()`, `CapEnforcer.refusalFor()`, `BurnerWalletLifecycle.keptOnImport()`, `handleStatus()` and `screenMode()`.
> - Traced 4 probes from door to target. No AI was invoked for the probes.
> **Baseline:** SAB-AUDIT-v61.md (Full, 2026-12-24), the audit for the 2.5.0 release candidate.
> **Gate status:** On time. It runs before the PR merges, and the fixes are in the same PR.
> **Next full audit due:** v61 is the full audit for 2.5.0, and this delta covers the only code change since. The next full audit is due before the release after 2.5.0.

## Scores

Delta: every percentage below is against the **audited surface only**.

| Section | Pre-fix | Post-fix | Max |
|---------|---------|----------|-----|
| A: Knowledge & Doors (1 item touched) | 3 | 3 | 3 |
| B: Diagnostics — curated (2 rows touched, 1 new) | 5 | 9 | 9 |
| B: Diagnostics — discovered (no new log sites) | N/A | N/A | — |
| C: Tool consistency (no description changed) | N/A | N/A | — |
| D: Behavioral probes (4) | 4 | 12 | 12 |
| **Audited surface** | **12 / 24 (50.0%)** | **24 / 24 (100%)** | 24 |

## Section A — Item touched

| Item | Pre-fix | Post-fix | Note |
|------|---------|----------|------|
| Wallets block with no burner | ✅ 3 | ✅ 3 | It is built from `/burner/status`. With a leftover record it now says "You have one wallet", which is right. Before the code change it said that burner spending is stopped. |

## Section B — Curated rows

| Subsystem | Failure mode | Pre-fix | Post-fix | Note |
|-----------|--------------|---------|----------|------|
| Burner wallet | Not configured | ✅ 3 | ✅ 3 | The steps were right. The leftover record is the new row below. |
| Burner spending stopped | `ledger_unavailable` | ⚠️ 1 | ✅ 3 | Gap 1 |
| Burner wallet | An old spending record with no key (new row) | ⚠️ 1 | ✅ 3 | Gap 2 |

Discovery: the diff adds no `'ERROR'` / `'WARN'` / `LogLevel.(ERROR|WARN)` line. The sweep's new skip reason is logged at DEBUG.

## Section C — Tools

N/A: no description changed. `wallet_set_caps` says "Refuses cleanly if no burner is configured". On `main` that was not true for a leftover record: lowering a cap was accepted and turned the record into an active one with no key. The code now matches the description.

## Section D — Behavioral probes

| # | Scenario | Door | Target | Pre-fix | Post-fix |
|---|----------|------|--------|---------|----------|
| 1 | "Every swap says burner status is unavailable. I tried ten times." | Tool-error line, `ledger_unavailable` | DIAGNOSTICS "Burner spending stopped" | ⚠️ 1 | ✅ 3 |
| 2 | "Settings says 'Burner status unavailable'. What do I tap?" | Same | DIAGNOSTICS, screen table | ⚠️ 1 | ✅ 3 |
| 3 | "I set caps in chat but have no burner. Do they block my swaps?" | "Read the burner-wallet skill"; DIAGNOSTICS | DIAGNOSTICS "no burner configured" | ⚠️ 1 | ✅ 3 |
| 4 | "I imported my key. Where did my caps go?" | Same | Same | ⚠️ 1 | ✅ 3 |

## Gaps Found (Pre-fix)

1. **`ledger_unavailable` had no way out** (correction). The error text, the prompt, DIAGNOSTICS and the skill all said "try again in a moment". Two causes do not go away by retrying: a key that can't be read, and a record whose key is gone. The Burner Wallet screen has the repair step, and nothing pointed there.
2. **A leftover record was not described** (drift). The new rules, that it blocks nothing and that its caps go to 0 on import, were not written down.

## Fixes Applied

- **`wallet/ledger-state.js`:** the `ledger_unavailable` text ends with "if it keeps happening, open Settings → Burner Wallet".
- **`ai.js`, tool-error line:** the same step for `ledger_unavailable`.
- **DIAGNOSTICS.md:** the leftover record under "no burner configured"; the lasting causes and the Settings step under `ledger_unavailable`; **Try again**, then Wipe, for the "Burner status unavailable" screen; `burner_not_configured` as a `wallet_set_caps` reason.
- **`burner-wallet` skill:** its own row for `ledger_unavailable`. It stays at 1.3.0, which has not been released yet.

## Code Issues Found

One, found in Codex's review of PR #492 and fixed in the same PR: a record missing one of its eight original fields was filled in with defaults and passed as "no burner". It now reports `ledger_unreadable`. DIAGNOSTICS and the `burner-wallet` skill already describe that code and its repair (Reset spending record, or Wipe), so no text and no score changed.

## Remaining Gaps

- The curated list in the `sab-audit` skill needs the new row from Section B. The skill is in another repository.
