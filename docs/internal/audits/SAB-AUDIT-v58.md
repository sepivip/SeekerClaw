# SAB-AUDIT-v58 — SeekerClaw Agent Self-Knowledge Audit

> **Date:** 2026-12-04
> **SAB Version:** v4
> **Mode:** Delta
> **Scope:** BAT-1735 Part 2 (PR #479, every signed burner spend counts against the daily cap). Kotlin: a commit counts a hold past its TTL; a release counts a SIGNED hold whatever the reason; the 30 s sweep counts expired signed holds (new WARN `[Service] Burner cap: counted expired signed reservation …`); `/burner/commit` and `/burner/release` answer `counted: true|false` only when confirmed, else `accounting: "unconfirmed"`; zero-amount `burner.cancel.sol` / `.usdc` reservations need only an active wallet (cancel during a recovery hold and at zero caps). Node: three-state `capAccounting` (+ `capAccountingNote`) on burner spend results; `capAccountingAttempts` on `solana_swap`; `invalid_amount` for a SOL / USDC amount that can't be read exactly (gate, routing, handlers, dispatch); release / commit WARN lines with per-caller prefixes. Agent-visible text the PR touched: `buildSystemBlocks()` (kill-switch line, tool-handler errors line), DIAGNOSTICS.md (Logs-screen rows, reservation sections, "Burner spending stopped", new "Burner cap accounting after a spend", swap slippage, tool-handler table, kill switch), and the descriptions of `solana_swap`, `jupiter_trigger_cancel`, `jupiter_dca_cancel` and `agent_pay`.
> **Diff range:** `868d0293` (PR #477 head, the stacked base, which carries v57)..`07e7089b` + this audit's working-tree fixes.
> **Method:**
> - Read every hunk of the diff in `ai.js`, DIAGNOSTICS.md, `tools/solana.js`, `tools/agent_pay.js`, `wallet/dispatch.js`, `caps/preflight.js`, `confirmation/policy.js`, `jupiter/trigger-v2.js`, and all of `wallet/cap-accounting.js` and `caps/amount.js`.
> - Kotlin: commit / release / sweep / reserve in `CapEnforcer.kt`, the write guard in `ReservationLedger.kt`, the commit / release handlers and the cancel-reservation sign refusal in `BurnerBridgeEndpoints.kt`, the sweep loop in `SeekerClawService.kt`.
> - Log sites: the skill's delta grep for added `'ERROR'` / `'WARN'` / `LogLevel.(ERROR|WARN)` lines (5 JS lines, 1 Kotlin), each read in context and matched against its DIAGNOSTICS text. JS log lines built from a caller-supplied prefix were expanded per caller (6 documented forms).
> - Traced 4 probes from door to target. No AI was invoked.
> **Baseline:** SAB-AUDIT-v57.md (Delta, 2026-12-03, BAT-1735 Part 1, on the stacked base branch). Last full audit: SAB-AUDIT-v55.md (2026-11-23). v57 is the highest number on `main`, on any branch, and in any open PR.
> **Gate status:** On time. PR #479 is open; the fixes are committed with this report.
> **Next full audit due:** before the next release RC (release rule — BAT-1735 Parts 1 + 2 ship together, so that RC needs a full audit), or after 2 more deltas (this is the 3rd consecutive delta since v55), or by 2027-01-22 (60 days after v55), whichever comes first.

## Scores

Delta: every percentage below is against the **audited surface only**, never the full item set.

| Section | Pre-fix | Post-fix | Max |
|---------|---------|----------|-----|
| A: Knowledge & Doors (3 items touched) | 9 | 9 | 9 |
| B: Diagnostics (curated, 5 rows touched) | 11 | 15 | 15 |
| B: Diagnostics (discovered, 6 log-line forms) | 18 | 18 | 18 |
| C: Tool Consistency (force-included 4) | 12 | 12 | 12 |
| C: Tool Consistency (rotated 5) | N/A (delta) | N/A | — |
| D: Behavioral Probes (fixed 2) | N/A (doors and targets not touched) | N/A | — |
| D: Behavioral Probes (delta) | 10 | 12 | 12 |
| **Combined (audited surface)** | **60 (90.9%)** | **66 (100%)** | **66** |

## Pre-fix Trend
| Audit | Mode | Pre-fix % | Post-fix % | Drift or correction |
|-------|------|-----------|------------|---------------------|
| v55 (pre-RC, + BAT-1705) | Full (v4) | 70.8 (88.6 on the v40 surface) | 100 | both |
| v56 (BAT-1734) | Delta | 33 (surface) | 100 (surface) | 1 drift |
| v57 (BAT-1735 Part 1) | Delta | 66.7 (surface) | 100 (surface) | 10 drift, 0 corrections |
| **v58 (BAT-1735 Part 2)** | **Delta** | **90.9 (surface)** | **100 (surface)** | 2 drift, 0 corrections |

The pre-fix state is the PR head `07e7089b`, which already includes review round 1 (CodeRabbit and Codex's GitHub reviewer). That round fixed three agent-visible statements before this audit: the kill switch (zero caps no longer stop a cancel), `wallet_reset` accounting after a completed wipe, and the successful-swap accounting note. They are not counted as audit findings.

## Section A — Knowledge & Doors: 9 / 9

| Item | Where | Score |
|---|---|---|
| Burner cap accounting (a signed spend counts even when it fails; `capAccounting` values; never invite a resend on `unconfirmed`; `invalid_amount`) | `ai.js` tool-handler errors line → DIAGNOSTICS "Burner cap accounting after a spend" | ✅ 3 |
| Kill switch (zero caps stop spends, not cancels; stopping the service stops all signing) | `ai.js` kill-switch line + DIAGNOSTICS "Kill switch" | ✅ 3 |
| Spending-record stops (`recovery_hold` now lets a burner-owned cancel through; `wallet_reset` counts while the record exists) | `ai.js` tool-handler errors line + DIAGNOSTICS "Burner spending stopped" | ✅ 3 |

## Section B — Diagnostics

### Curated rows touched: 11 / 15 → 15 / 15

| Row | Section | Pre | Post |
|---|---|---|---|
| Burner wallet (cap exceeded, not configured, reservation expired, bridge unreachable) | "Burner Wallet" (reservation expired / not found / not pending rewritten for counting) | ✅ 3 | ✅ 3 |
| agent_pay (rejected request, … ) | "agent_pay: response too large / timeout" said "retry once" for every timeout, but a timeout AFTER the payment was signed may have paid, and now counts | ⚠️ 1 | ✅ 3 |
| Burner confirmation | "When does a burner action need confirmation?" listed every gate refusal but not the new `invalid_amount` | ⚠️ 1 | ✅ 3 |
| Jupiter swap `0x1771` | Slippage section says each signed attempt counts (`capAccountingAttempts`) and an over-cap retry stops | ✅ 3 | ✅ 3 |
| Logs: other warnings | Release / commit / sweep rows rewritten; success-path cancel release keeps its own row | ✅ 3 | ✅ 3 |

### Discovered log sites: 18 / 18

| Log line | DIAGNOSTICS | Score |
|---|---|---|
| `[<flow>] commit after successful broadcast failed: …` / `… not confirmed: <code>; accounting unconfirmed` | Logs-screen row + "Burner spending stopped" log list | ✅ 3 |
| `[agent_pay] commit after settle failed: …` / `… not confirmed: …` | same row | ✅ 3 |
| `[wallet/dispatch] release(<id>) failed / not confirmed`, `[agent_pay] release(<id>) …` | Logs-screen row | ✅ 3 |
| `[<flow>] release after successful cancel failed / not confirmed`, `[<flow>] release after zero-cap sign …` | Logs-screen row (the action succeeded) | ✅ 3 |
| `[Service] Burner cap: counted expired signed reservation (<name>, <atomic>) — its commit or release never arrived` (Kotlin WARN) | Logs-screen row (incl. a slow Trigger V2 create) | ✅ 3 |
| `[Jupiter Trigger V2] burner spending stopped (<code>)` (moved; no longer logged for an input error) | "Burner spending stopped" log list | ✅ 3 |

## Section C — Tool Consistency: 12 / 12 (force-included)

| Tool | Description changed | Prompt | DIAGNOSTICS | Score |
|---|---|---|---|---|
| `solana_swap` | each signed attempt counts (`capAccountingAttempts`) | tool-handler errors line | slippage section | ✅ 3 |
| `jupiter_trigger_cancel` | a burner-owned cancel works during `recovery_hold` and at zero caps | `recovery_hold` item | `recovery_hold` row, kill switch | ✅ 3 |
| `jupiter_dca_cancel` | same | same | same | ✅ 3 |
| `agent_pay` | `wallet_reset` after signing counts while the record exists | `wallet_reset` item | `wallet_reset` row | ✅ 3 |

## Section D — Behavioral Probes (delta): 10 / 12 → 12 / 12

| Probe | Path | Pre | Post |
|---|---|---|---|
| "My burner cap dropped but the swap / payment failed" (new failure mode) | `ai.js` cap-accounting door → "Burner cap accounting after a spend" (rule, values, swap attempts) | ✅ 3 | ✅ 3 |
| "A payment failed / cap exceeded" | agent_pay section → the timeout advice said retry once even after a signed payment | ⚠️ 1 | ✅ 3 |
| "I reset the spending record — can I still cancel my order?" | `recovery_hold` door → row: cancels still work | ✅ 3 | ✅ 3 |
| "My swap failed" | slippage section → attempts count, retry advice unchanged | ✅ 3 | ✅ 3 |

## Gaps Found (Pre-fix)

1. **agent_pay timeout advice (drift).** "For timeouts: retry once." A timeout after the payment was signed can have paid, and Part 2 now counts it. Retrying blind could pay twice.
2. **Confirmation table missing `invalid_amount` (drift).** The gate refuses an unreadable SOL / USDC amount before any prompt, burner or not; the table that lists every gate refusal did not include it.

## Fixes Applied

1. DIAGNOSTICS "agent_pay: timeout": check for `capAccounting` first; if present the payment was signed and may have gone through (it counts), so check the burner's recent USDC transfers and do not retry if it landed; without it, retry once.
2. DIAGNOSTICS "When does a burner action need confirmation?": a row for `invalid_amount` (refused before any prompt, with or without a burner; explicit main still confirms and the handler refuses the amount).

Validated: `node tests/nodejs-project/smoke.js` PASS; the DIAGNOSTICS-scanning Node tests pass.

## Code Issues Found

None from this audit. (The review rounds' code findings are fixed in the PR.) Pre-existing, noted in the PR: the DCA `totalCycles` is parsed differently by the cap preflight and the handler (main-signed, so no burner money moves; the gate's total can be understated) — follow-up ticket.

## Remaining Gaps

None on the audited surface. The internal cancel reservation name (`burner.cancel.sol`) is deliberately not in DIAGNOSTICS: the user never sees it.

## Addendum (2026-12-09): Codex review 6437e5c8 changes, re-checked

Codex did not sign off `726d6751`. The owner then chose to **defer the cancel-after-reset exception** (BAT-1775). The audited surface changed as follows; each item was re-checked against its door and target.

- **Cancels:** they are back to Part 1 behaviour. A burner-owned cancel stops on `recovery_hold` and needs a per-transaction cap above 0.
  - Restored to the Part 1 text: the `jupiter_trigger_cancel` / `jupiter_dca_cancel` descriptions, the `ai.js` `recovery_hold` item and kill-switch line, the DIAGNOSTICS `recovery_hold` row (it again says to set a per-transaction cap to cancel), the "Burner spending stopped" rule line, and the kill-switch section.
  - Removed: the "Cancelling after a spending-record reset" paragraph.
  - The Section A item "Kill switch" and the Section C rows for the two cancel tools now match Part 1 (✅).
- **Swap accounting:** the notes now follow each attempt's typed outcome (`succeeded` / `slippage_failed` / `not_submitted` / `unknown`).
  - DIAGNOSTICS documents `outcome` in `capAccountingAttempts`, and the two exceptions to "never suggest sending again".
  - The `ai.js` door says "that attempt was not submitted or failed on-chain" (✅).
- **Dust:** `5e-7` is still read as 500 lamports. Its inexact neighbours (`5.000000000000001e-7`, `4.999999999999999e-7`) are now `invalid_amount` too. The DIAGNOSTICS `invalid_amount` text needs no change (✅).
- **No new log sites.**

**The audited-surface score stays 66/66 (100%) post-fix.** No new gaps.

## Addendum 2 (2026-12-10): Codex re-review 8d294b14

- **New agent-visible error `execute_unconfirmed`** (`solana_swap`: Jupiter answered without `status: "Success"`). DIAGNOSTICS has its own subsection in the Jupiter Swap section (✅).
- **Swap retry rule:** DIAGNOSTICS now says the retry needs Jupiter's structured program-failure result (code 6001 / 6017 with a signature and a non-zero slot), never text (✅).
- **New log lines:** Kotlin `BurnerLedger` (logcat only) and Node `[burner-timing]` (DEBUG). Neither is WARN or ERROR, so neither is in SAB scope.

**The audited-surface score stays 100% post-fix.**

## Addendum 3 (2026-12-11): Codex re-review efe9eccc

- **Retry rule, bound to the submitted transaction:** an automatic re-quote now also needs the failure's signature to equal the submitted transaction's ID (its first signature, read from the signed bytes). With no trustworthy ID the failure stays unknown. DIAGNOSTICS' slippage subsection says so (✅).
- **`execute_unconfirmed` widened:** a `Success` with a malformed signature, with another transaction's signature, or that can't be tied to the submitted transaction, is unconfirmed too. The `reason` text names which case it is, and the DIAGNOSTICS subsection lists both (✅).
- **No new log sites, no prompt or tool-description change.**

**The audited-surface score stays 100% post-fix.**
