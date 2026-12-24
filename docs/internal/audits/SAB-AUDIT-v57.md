# SAB-AUDIT-v57 — SeekerClaw Agent Self-Knowledge Audit

> **Date:** 2026-12-03
> **SAB Version:** v4
> **Mode:** Delta
> **Scope:** BAT-1735 Part 1 (PR #477, burner spending record as one locked transaction, fail-closed lifecycle and routing). `/burner/status` gains `ledger` (`ok | unreadable | lifecycle_incomplete | record_missing | recovery_hold | retired | unavailable`) and `spendBlockedUntilMs`. Node reads `ledger` before `configured` (`wallet/ledger-state.js`). A non-ok ledger or a failed status read stops a burner spend with a repair message and never routes it to the main wallet. Explicit main-wallet spends show "Wallet: Main wallet" on the confirmation card. `agent_pay` is burner-only. Burner-owned order cancels no longer fall back to the main wallet. Settings → Burner Wallet has recovery cards (Finish wipe, Retire this key, Import again, Start new spending record, Reset spending record, Try again). New bridge codes: `ledger_unreadable`, `ledger_unavailable`, `ledger_busy`, `lifecycle_incomplete`, `record_missing`, `recovery_hold`, `reservation_already_signed`, `wallet_reset`, `cap_write_failed` (now a named constant; the string existed before). Agent-visible text the PR touched: `buildSystemBlocks()` (Wallets stop line, tool-handler errors line, `solana_send_token` line), DIAGNOSTICS.md (new "Burner spending stopped" section, agent_pay, confirmation table, tool-handler codes table), and the descriptions of `solana_send`, `solana_send_token`, `solana_swap`, `jupiter_trigger_create` (V1 and V2), `jupiter_dca_create`, `agent_pay` and `wallet_status`.
> **Diff range:** `9e0ec7b3` (origin/integration/BAT-1735-burner-cap-accounting = main)..`a43bc362` + this audit's working-tree fixes. Main since the v56 baseline (`e4de387c..9e0ec7b3`) changed only release docs, the version bump and a comment in `memory.js`: nothing agent-visible.
> **Method:**
> - Read every hunk of the PR diff in `ai.js`, DIAGNOSTICS.md, `tools/solana.js`, `tools/agent_pay.js`, `tools/wallet.js`, `tools/index.js`, `wallet/index.js`, `wallet/dispatch.js`, `caps/preflight.js`, `confirmation/policy.js`, and all of `wallet/ledger-state.js` and `caps/capped-assets.js`.
> - Kotlin: `/burner/status`, `/config/burner-caps` and the error-code mapping in `BurnerBridgeEndpoints.kt`; `CapEnforcer.kt` (`refusalFor`, `failCode`, `status()`, `sweepStale`, `writeCaps`, reserve hold check); `BurnerWalletLifecycle.kt` (wipe, retire, `startNewRecord`); `BurnerCapsState.kt` defaults; the recovery cards and banner in `BurnerWalletScreen.kt`; the sweep loop in `SeekerClawService.kt`.
> - Log sites: the skill's delta grep for added `'ERROR'` / `'WARN'` / `LogLevel.(ERROR|WARN)` lines (8 JS, 1 Kotlin), plus pre-existing sites whose behaviour the diff changed (`[<flow>] routeFor failed:`), each read in context. Kotlin `Log.w` lines go to logcat only and are out of scope.
> - Traced 4 probes from door to target. No AI was invoked.
> **Baseline:** SAB-AUDIT-v56.md (Delta, 2026-11-27, BAT-1734). Last full audit: SAB-AUDIT-v55.md (2026-11-23). v56 is the highest number on `main`, on any branch, and in any open PR.
> **Gate status:** On time. PR #477 is open; the fixes are in its working tree (not committed by the auditor).
> **Next full audit due:** before the next release RC (release rule), or after 3 more deltas (this is the 2nd consecutive delta since v55), or by 2027-01-22 (60 days after v55), whichever comes first.

## Scores

Delta: every percentage below is against the **audited surface only**, never the full item set.

| Section | Pre-fix | Post-fix | Max |
|---------|---------|----------|-----|
| A: Knowledge & Doors (2 items touched) | 4 | 6 | 6 |
| B: Diagnostics (curated, 3 rows touched + 1 new) | 10 | 12 | 12 |
| B: Diagnostics (discovered, 10 categories) | 16 | 30 | 30 |
| C: Tool Consistency (force-included 7 + 1 behaviour-changed) | 18 | 24 | 24 |
| C: Tool Consistency (rotated 5) | N/A (delta) | N/A | — |
| D: Behavioral Probes (fixed 2) | N/A (doors and targets not touched) | N/A | — |
| D: Behavioral Probes (delta) | 8 | 12 | 12 |
| **Combined (audited surface)** | **56 (66.7%)** | **84 (100%)** | **84** |

## Pre-fix Trend
| Audit | Mode | Pre-fix % | Post-fix % | Drift or correction |
|-------|------|-----------|------------|---------------------|
| v55 (pre-RC, + BAT-1705) | Full (v4) | 70.8 (88.6 on the v40 surface) | 100 | both |
| v56 (BAT-1734) | Delta | 33 (surface) | 100 (surface) | 1 drift |
| **v57 (BAT-1735 Part 1)** | **Delta** | **66.7 (surface)** | **100 (surface)** | 10 drift, 0 corrections |

## Section A — Knowledge & Doors: 4 / 6

| # | Item | Pre | Note |
|---|---|---|---|
| C7 | Wallets & payments | ⚠️ | **Drift.** (a) The tool-handler errors line said `recovery_hold` → "burner spending resumes at 00:00 UTC". `startNewRecord()` (BurnerWalletLifecycle.kt 266–290) writes a fresh `BurnerCapsState` whose caps default to `"0"` (BurnerCapsState.kt 55–58). After 00:00 UTC every burner spend is refused as over-cap (preflight.js: `amt > capLimit`) until the user sets caps in Settings. The agent would promise spending that does not resume. (b) "swaps, limit orders, DCA and agent_pay stay stopped" was too broad: the gate lets a non-USDC/SOL input that the main wallet holds keep its Main-wallet confirmation (`no_capped_principal` and not `isCappedAssetSpend`, policy.js 533–536). It also left out burner-owned order cancels, which now stop (`_burnerPubkeyOrStop` in the three cancel handlers). (c) "choose new record" did not match the button "Start new spending record". Gaps 1–2. |
| C8 | Confirmation gates | ✅ | "the confirmation names the Main wallet" matches `_mainWalletConfirm()` and `formatConfirmationMessage(…, { wallet: 'main' })` → "Wallet: **Main wallet** (approval popup)". The 60 s gate is unchanged. |

The Wallets stop line (`snap.ledger` non-ok, not `retired` → `classifyBurnerStatus` + `ledgerMessage`) and `burnerOn` excluding `retired` match the code. **No new Section A item:** BAT-1735 is folded into C7 (cap of 30 unchanged).

## Section B — Diagnostics

### Curated rows: 10 / 12

| # | Row | Section | Pre | Note |
|---|---|---|---|---|
| 31 | Burner wallet | "Burner Wallet" (bridge-unreachable note) | ✅ | `classifyBurnerStatus(null or error)` → `bridge_unreachable`. Never "no burner". |
| 32 | agent_pay | "agent_pay: burner not configured" | ✅ | The 6 status-stage codes refuse at step 1b, before DNS (agent_pay.js 663–690). |
| 35 | Burner confirmation | "When does a burner action need confirmation?" | ✅ | Stopped-record row, the Main-wallet label, and the unlabeled non-cap swap all match policy.js. |
| new | **Burner spending stopped — ledger codes, Settings recovery (BAT-1735)** | "Burner spending stopped — the spending record is not usable (BAT-1735)" | ⚠️ | **Drift.** It had the `recovery_hold` gap from C7(a). It did not cover cancels or `wallet_set_caps`. It did not say what the Settings recovery cards are, including "Retire this key" and what a retired burner means. Gaps 2–3. **Skill follow-up:** add this row to the curated list in seekerclaw-skills `sab-audit/SKILL.md`. |

### Discovered: 16 / 30 (10 categories)

| # | Log site | Pre | Note |
|---|---|---|---|
| 1 | `[agent_pay] burner spending stopped (<code>) — refusing without HTTP fetch` (WARN) | ✅ | Named in "Burner spending stopped". |
| 2 | `[Jupiter Trigger V2] burner spending stopped (<code>) — refusing before side effects` (WARN) | ✅ | Named. |
| 3 | `[<flow>] commit after successful broadcast refused: <code>` (WARN, dispatch.js) | ⚠️ | **Drift.** It was named, but "Other warnings" still said a refused or timed-out commit "fails with no log line at all". `androidBridgeCall` returns `{ error }` on a refusal and on `Android Bridge timeout` (bridge.js 35, 106), so both now log this line. The new section also did not say that a refused commit leaves the spend uncounted (`sweepStale` drops expired holds whether or not they were signed). Gap 4. |
| 4 | `[agent_pay] commit after settle refused: <code>` (WARN) | ⚠️ | Not named anywhere. Gap 4. |
| 5 | `[wallet/dispatch] release(<id>) refused: <code>` (WARN) | ✅ | Named. |
| 6 | `[agent_pay] release(<id>) refused: <code>` (WARN) | ⚠️ | Not named. Gap 5. |
| 7 | `[Jupiter Trigger V2] burner routing chosen but pubkey unavailable (<code>) — stopping, not falling back to main` (WARN) | ⚠️ | **Drift.** Not named. Gap 5. |
| 8 | `[<flow>] routeFor failed:` (WARN, pre-existing, behaviour changed) | ⚠️ | **Drift — the room contradicted the code.** "Other warnings" said `routeFor failed` / `… falling back to main wallet` / `… falling back to MWA` mean "the main wallet was used. Expected". `routeAndSign` now returns `ledger_unavailable` (dispatch.js 149–160), and no "falling back to main/MWA" line is logged anywhere in the bundle any more. Gap 5. |
| 9 | `[Jupiter Ultra] conversion classification failed: …` (WARN, was DEBUG "skipped") | ⚠️ | Not named. The swap now stops with `bridge_unreachable` or "Couldn't check <token>'s token settings…" (solana.js 1997–2004). Gap 5. |
| 10 | `[Service] Burner cap sweep not applied (<code>); retrying in 30s` (Kotlin, WARN) | ⚠️ | Not named. Codes come from `failCode`: `ledger_busy`, `storage_failure` (`ledger_main_thread` is not expected on the service's IO loop). Gap 6. |

The DEBUG `[Service] Burner cap sweep skipped: <why>` line is not WARN/ERROR and is out of scope.

## Section C — Tool Consistency: 18 / 24

These tools are force-included because their descriptions changed in the diff. `wallet_set_caps` is one of the fixed 8. Its description did not change, but its bridge path did (`writeCaps` → `refusalFor`), so it is included as behaviour-changed.

| Tool | Pre | Note |
|---|---|---|
| `solana_send` | ✅ | The code list, "never suggest the main wallet", and explicit `source="main"` + `_allowMainFallback` (`_isExplicitMainSelection`) match policy.js, the handler (`_ledgerStop`, `_burnerPubkeyOrStop`) and the prompt. The gate's `needsPair` message matches the description. |
| `solana_send_token` | ✅ | `source="main"` → `routeReason: 'explicit_main'` → Main-wallet confirm. A ledger stop returns before `over_burner_cap`. Matches the prompt. |
| `solana_swap` | ✅ | `_ledgerStop` before any Jupiter call. A conversion candidate stops on a non-ok ledger. Matches the prompt and DIAGNOSTICS. |
| `jupiter_trigger_create` (V1 + V2) | ✅ | V2: `_ledgerStop` comes before the over-cap check, and `_allowMainFallback` flips to main only when `isGenuineOverCap`. V1: `_ledgerStop` right after routing. |
| `jupiter_dca_create` | ✅ | `_ledgerStop(dcaRoutingHint)`. The 6 status codes match. |
| `agent_pay` | ⚠️ | **Drift.** The description put `ledger_busy` and `storage_failure` in the "before any network request" list. Those codes come only from `/burner/reserve` (step 8) or signing, after the step-3 probe request to the URL (no payment). `wallet_reset` at sign was not mentioned. Gap 7. |
| `wallet_status` | ⚠️ | **Drift.** `burnerSpending` matches the handler. But a retired key that still decrypts returns `configured: true` with a pubkey (BurnerBridgeEndpoints `configured = pubkey != null`), so `burner` is populated while `burnerSpending.stopped` is false. The description ("use this before deciding burner-vs-main routing") would let the agent call a retired burner active. The prompt (`burnerOn` excludes `retired`) and routing say it is no burner. Gap 8. |
| `wallet_set_caps` | ⚠️ | **Drift (behaviour changed, description not).** On a stopped record, `/config/burner-caps` refuses with `codeForRejection(reason)`, and the tool returns `bridge_failure` with `reason` = the raw code (`ledger_unreadable`, `lifecycle_incomplete`, `record_missing`, `ledger_unavailable`, `burner_not_configured`), or "Failed to persist caps" (`cap_write_failed` / `ledger_busy`). The description and DIAGNOSTICS said nothing about this. Gap 9. |

## Section D — Behavioral Probes: 8 / 12

| # | Probe | Door → target | Pre | Note |
|---|---|---|---|---|
| 1 | "A payment failed" (agent_pay refused with `ledger_unreadable`) | tool-handler errors line → "Burner spending stopped" | ✅ | The repair step is named in the result, the prompt and the room. |
| 2 | "My swap failed" (`recovery_hold`) | tool-handler errors line / Wallets stop line → codes table | ✅ | Relay the reason. No main hint, no `_allowMainFallback`. |
| 3 | "I reset the spending record — when can the burner spend again?" (new failure mode) | `recovery_hold` → codes table | ⚠️ | **Drift.** Answered "00:00 UTC". Missed that caps are 0 and must be set in Settings. Gap 2. |
| 4 | "Settings says 'Wipe not finished' — what does Retire this key do? / it says Burner retired" (new failure mode) | `lifecycle_incomplete` → codes table | ⚠️ | **Drift.** The room said only "finish the wipe or import". It did not describe the cards, the buttons, or what retired means. Gap 3. |

## Gaps Found (Pre-fix)

All 10 are **drift**: the PR shipped behaviour that its own agent-visible text did not cover, or covered wrongly. None is a correction of older self-knowledge.

1. Prompt scope of "stay stopped" too broad. It omitted cancels. The button name did not match the UI (A C7).
2. `recovery_hold` did not say the reset sets caps to 0 (A C7, B new row, D3).
3. No room for the Settings recovery cards, "Retire this key", or what a retired burner means (B new row, D4).
4. A commit refusal was still documented as silent. `[agent_pay] commit after settle refused` was not named. The refusal's cap consequence was not stated (B disc. 3–4).
5. The "Other warnings" row said `routeFor failed` / "falling back to main/MWA" means the main wallet was used. Code now stops. Four new stop lines were not named (B disc. 6–9).
6. `[Service] Burner cap sweep not applied` had no row (B disc. 10).
7. `agent_pay` description: `ledger_busy` / `storage_failure` were listed as "before any network request" (C).
8. `wallet_status` description: retired burner not explained (C).
9. `wallet_set_caps` description: stopped-record refusals not explained (C).
10. Cancels and `wallet_set_caps` were missing from the "Burner spending stopped" symptoms (B new row; fixed with gap 3).

## Fixes Applied

| Gap | File:line | Fix |
|---|---|---|
| 1, 2 | `ai.js` 903 (`buildSystemBlocks()`, tool-handler errors line) | `record_missing` → "Settings → Burner Wallet → Start new spending record, or Wipe". `recovery_hold` → "…resumes at 00:00 UTC; the reset set every cap to 0, so the user also sets caps in Settings → Burner Wallet". "stay stopped" is scoped to swaps, limit orders and DCA that spend USDC/SOL, held-token conversions, burner-owned order cancels and agent_pay, with a door to DIAGNOSTICS "Burner spending stopped". About 230 characters net. |
| 3, 10 | `DIAGNOSTICS.md` 1212 (Symptoms) | Added burner-owned cancels (no main retry) and the `wallet_set_caps` `bridge_failure` shape. |
| 1 | `DIAGNOSTICS.md` 1214 (Rule for the agent) | The same precise scope: USDC/SOL input, conversions, cancels, agent_pay (status-stage stop is before DNS). A non-cap input held by main keeps its Main-wallet confirmation. |
| 2 | `DIAGNOSTICS.md` 1219–1222 (codes table) | `lifecycle_incomplete` points to the screen states. `record_missing` names the button. `recovery_hold` adds caps 0 → over-cap until caps are set (saved caps apply from 00:00 UTC). `ledger_unavailable` lists its real causes (record changed mid-read, key present but unreadable, gate / `routeFor` failure). |
| 3 | `DIAGNOSTICS.md` 1229–1239 (new "What Settings → Burner Wallet shows" table) | Six cards plus the hold banner, with the meaning and buttons of each, quoted from BurnerWalletScreen.kt 286–386 and 921–935. Retired: never signs, routing treats it as no burner, status can still show the address, the same key can't be imported again. |
| 4, 5 | `DIAGNOSTICS.md` 1241 (Log lines) | Added the pubkey-unavailable stop, `routeFor failed` (stop, `ledger_unavailable`), conversion classification failed, and the `[agent_pay]` commit/release `refused` lines. A refused commit can leave the spend uncounted. |
| 5 | `DIAGNOSTICS.md` 862–863 ("Other warnings") | The main-fallback row now lists only `Could not build expectedDelta — forcing main wallet routing` (still true, Trigger V1/V2). A new row covers `routeFor failed` / pubkey unavailable / conversion classification failed: the action STOPPED. |
| 4 | `DIAGNOSTICS.md` 864 ("Other warnings") | The commit row now covers both `failed` (throw) and `refused` (refusal or timeout, e.g. `Android Bridge timeout`). The "no log line at all" claim is removed. |
| 6 | `DIAGNOSTICS.md` 916 (app lines quick reference) | New row: `[Service] Burner cap sweep not applied (<code>); retrying in 30s`. Codes `ledger_busy` / `storage_failure`; unreadable or mid-lifecycle records are skipped quietly. |
| 7 | `tools/agent_pay.js` 561–565 (description) | Status-stage codes come before any network request. `ledger_busy` / `storage_failure` / `wallet_reset` can come later, at reserve or sign, after the first unpaid request to the URL; nothing was paid. |
| 8 | `tools/wallet.js` 89–90 (`wallet_status` description) | `ledger: "retired"` (not stopped) = the user retired that key. It never signs, and routing treats it as no burner even if `burner` still shows it. |
| 9 | `tools/wallet.js` 113–115 (`wallet_set_caps` description) | `bridge_failure` carries the stop code as `reason` while the record is stopped → give the Settings repair step (door to DIAGNOSTICS). |

**Validation** (all from the worktree root, after the fixes): `smoke.js` PASS; `system-prompt-wallets.test.js` PASS (4 scenarios); `tool-schemas.test.js` PASS (64 tools, flag on and off); `cap-raise-hints.test.js` PASS; `shell-recipes.test.js` PASS (86 recipes); `burner-ledger-fail-closed.test.js` PASS (1063 cases); `agent-pay-post.test.js` PASS; `confirmation-policy-burner.test.js` PASS; `ledger-state.test.js` PASS (61); `draft-outcomes.test.js` PASS; `js-eval-snippets.test.js` PASS. No test pins the edited strings.

## Code Issues Found (not fixed here: agent-visible text only)

1. **Burner-owned cancels are blocked during `recovery_hold`.** `_burnerPubkeyOrStop` stops on every non-ok ledger, `recovery_hold` included. Kotlin's reserve applies the hold only to `atomicAmount > 0` (CapEnforcer.kt 253–254), so the app would allow the zero-amount cancel reservation. A user cannot cancel a burner-made limit or DCA order until 00:00 UTC after a reset. Also, after a reset the caps are 0, and `reserve` rejects a zero per-tx cap with `burner_not_configured` before the amount check (CapEnforcer.kt 252). So zero-cap cancel reservations may fail even after 00:00 UTC until the user sets a cap. Not checked on a device. Owner/Codex: is this intended under G3?
2. **The `recovery_hold` tool message** (`ledgerMessage`, wallet/ledger-state.js 83–86) says only "resumes at 00:00 UTC". It could add "caps were reset to 0: set them in Settings → Burner Wallet". The prompt and DIAGNOSTICS now carry this.
3. **`wallet_set_caps` on a stopped record asks the user to confirm and is then refused.** The gate (policy.js `wallet_set_caps` branch) does not check the ledger. This costs only UX; nothing is written.
4. **Skill list:** the curated Section B list in seekerclaw-skills `sab-audit/SKILL.md` needs the row "Burner spending stopped — ledger codes, Settings recovery (BAT-1735) → 'Burner spending stopped — the spending record is not usable (BAT-1735)'".

## Remaining Gaps

None on the audited surface. Not verified: on-device rendering of the Main-wallet confirmation line, and the Settings cards in each lifecycle state (read from code only).
