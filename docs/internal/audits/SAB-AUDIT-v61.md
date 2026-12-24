# SAB-AUDIT-v61 — SeekerClaw Agent Self-Knowledge Audit

> **Date:** 2026-12-24
> **SAB Version:** v4
> **Mode:** Full
> **Scope:** The pre-RC full audit for 2.5.0. Shipped since the last full audit: BAT-1734 (#474, atomic memory writes, in 2.4.0), BAT-1784 (#480, owner-only confirmations), BAT-1786 (#483, new models), BAT-1735 (#487, burner daily cap, and #488, one screen text), and docs and test commits.
> **Diff range:** `c40feefa` (the base of v55's fixes)..`6d6cfbed` (`main`), then the fixes in this PR.
> **Method:**
> - Read `buildSystemBlocks()` in `ai.js`, the DIAGNOSTICS.md sections behind each curated row, the PLATFORM.md generator, the 64 assembled tool descriptions, and the bundled `burner-wallet` skill, which the prompt sends the agent to.
> - Re-checked every constant the prompt quotes against the code.
> - Discovery found 389 JS and 217 Kotlin WARN / ERROR sites. Sites that are new or changed since v55 were read in context. Unchanged sites keep v55's post-fix result; they were not re-read one by one.
> - Built the full prompt for Telegram and for Discord, with and without a burner, and searched each for text that belongs to the other channel.
> - One auditor, no subagents, no live model calls.
> **Baseline:** SAB-AUDIT-v60.md (Delta); last full audit: SAB-AUDIT-v55.md (2026-11-23).
> **Gate status:** On time for the release: it runs before the 2.5.0 RC. The PRs it covers each had an on-time delta (v56 to v60). The pre-fix score was recorded before any edit.
> **Next full audit due:** before the next release that ships code, or after 5 consecutive deltas, whichever comes first.

## Scores

| Section | Pre-fix | Post-fix | Max |
|---------|---------|----------|-----|
| A: Knowledge & Doors (30 items) | 84 | 90 | 90 |
| B: Diagnostics — curated (55 rows) | 157 | 165 | 165 |
| B: Diagnostics — discovered, JS (84 categories) | 248 | 252 | 252 |
| B: Diagnostics — discovered, Kotlin (33 categories) | 99 | 99 | 99 |
| C: Tool Consistency (fixed 8) | 22 | 24 | 24 |
| C: Tool Consistency (rotated 5) | 13 | 15 | 15 |
| C: Tool Consistency (force-included 7) | 16 | 21 | 21 |
| D: Behavioral Probes (fixed 2) | 6 | 6 | 6 |
| D: Behavioral Probes (rotated 3) | 7 | 9 | 9 |
| D: Behavioral Probes (release 3) | 9 | 9 | 9 |
| **Combined (full set)** | **661 (95.8%)** | **690 (100%)** | **690** |
| Combined on the v40-comparable surface (A + B curated + C + D) | 314 (92.6%) | 339 (100%) | 339 |

**No drift incident on the full set** (95.8%, threshold 95%). The v40-comparable surface is below it, at 92.6%. The large discovered sections, which v55 brought to 100%, lift the full-set figure. Eight of the thirteen gaps are older statements that no delta re-read; five came with BAT-1735.

## Pre-fix Trend

| Audit | Mode | Pre-fix % | Post-fix % | Drift or correction |
|-------|------|-----------|------------|---------------------|
| v48 (v2.3.2, BAT-1409) | Full (v4) | 68.8 (80.3 on the v40 surface) | 87.4 (100 on the v40 surface) | both |
| v55 (pre-RC 2.4.0) | Full (v4) | 70.8 (88.6 on the v40 surface) | 100 | both |
| v56 (BAT-1734) | Delta | 33 (surface) | 100 (surface) | 1 drift |
| v57 (BAT-1735 Part 1) | Delta | 66.7 (surface) | 100 (surface) | 10 drift |
| v58 (BAT-1735 Part 2) | Delta | 90.9 (surface) | 100 (surface) | 2 drift |
| v59 (BAT-1784) | Delta | 82 (surface) | 100 (surface) | both |
| v60 (BAT-1786) | Delta | 68.9 (surface) | 100 (surface) | both |
| **v61 (pre-RC 2.5.0)** | **Full (v4)** | **95.8** (92.6 on the v40 surface) | **100** | 5 drift, 8 corrections |

## Section A — Knowledge & Doors: 84 / 90

The item set is v55's 30 items. The deltas added none: BAT-1735 is folded into C7, BAT-1784 into C8, and BAT-1786 into I2, G4 and D7.

| Items | Pre |
|---|---|
| I1 Own name / version, I2 Model, I3 Device, I4 Who built it, I5 Official channels | ✅ all |
| R1 Node ↔ Kotlin bridge, R2 UI vs `:node` process, R3 Health monitoring, R4 Channel connection | ✅ all |
| **R5 Channel abstraction & message delivery** | ⚠️ Gaps 9 and 10. "Authorized Senders" told the agent not to assume the allowlisted sender is the owner, although only the owner's ID passes (`message-handler.js`, "Only respond to owner"). The buttons and Quick Actions text was sent on Discord too |
| C1 Full tool list (64), C2 Sandboxed tools, C3 What it cannot do, C4 Skills, C5 Search providers, C6 AI providers | ✅ all |
| **C7 Wallets & payments** | ⚠️ Gaps 1, 2, 3, 11 and 13 |
| C8 Confirmation gates & rate limits, C9 Telegram rich messages | ✅ all |
| G1 Config files, G2 Settings the agent can change, G3 API keys needed | ✅ all |
| **G4 Model / heartbeat change** | ⚠️ Gap 10. `/model`, `/provider` and `/think` were described as Telegram commands. They share one handler and work on Discord |
| D1 Health stale, D2 Channel disconnects, D3 Skill fails, D4 History trim / turn endings, D5 Loop detection, D6 Search errors, D7 Auth / billing / data retention | ✅ all |

27 ✅ × 3 + 3 ⚠️ × 1 = **84 / 90**. **Negative knowledge: 6/6.**

**Constants, all matching:** `MAX_HISTORY` 35; session summary after 10 min idle or 50 messages; steps per turn 35 (10–100); max output 4096; context stop ~85% / ~90%; loop detection 3 / 5; `SHELL_ALLOWLIST` 34; `TOOL_RATE_LIMITS`; confirmation 60 s; stop flush 2.5 s; Watchdog 30 s × 2; file size limits per channel; 30 burner-policy reject codes; provider defaults built from the registry.

## Section B — Diagnostics

### Curated rows: 157 / 165

v55's 50 rows, all ✅ except those below, plus five rows from the deltas:

| # | Row | Pre |
|---|---|---|
| 31 | Burner wallet | ⚠️ Gap 5 |
| 34 | Burner policy, with its "Kill switch" section | ⚠️ Gaps 7 and 13 |
| 37 | Jupiter swap `0x1771` | ⚠️ Gap 8 |
| 51 | **Burner spending stopped** — ledger codes, Settings recovery (BAT-1735, v57) | ⚠️ Gap 4 |
| 52 | **Burner cap accounting after a spend** (BAT-1735, v58) | ✅ |
| 53 | **Discord: messages the agent starts itself don't arrive** (BAT-1784, v59) | ✅ |
| 54 | **Claude: data retention required** (BAT-1786, v60) | ✅ |
| 55 | **Camera check returns no description** (BAT-1786, v60) | ✅ |

51 ✅ × 3 + 4 ⚠️ × 1 = **157 / 165**.

### Discovered, JS: 248 / 252 (84 categories, 389 sites)

New lines since v55 were folded into v55's categories. Two categories are incomplete, both in Gap 6:

- **#76 Burner / main wallet routing** ⚠️: `[Jupiter Trigger V1] … — autonomous burner cannot verify deposit destination; routing to main wallet` was not named (correction).
- **#78 Jupiter Ultra** ⚠️: `… has no usable guaranteed minimum … — not signing` and `slippage failure on attempt <n>, but its network fee couldn't be priced …` were not named (drift, BAT-1735).

### Discovered, Kotlin: 99 / 99 (33 categories, 217 sites)

The two new sites since v55 (`Burner cap sweep not applied` and `counted expired signed reservation`) are documented.

## Section C — Tool Consistency: 51 / 60

| Tool | Pre | Finding |
|---|---|---|
| shell_exec, js_eval, solana_send_token, agent_pay, wallet_set_caps, android_sms, android_call (fixed) | ✅ all | |
| solana_swap (fixed) | ⚠️ | The description is right; the prompt's slippage paragraph was not. Gap 1 |
| memory_search, web_search, edit, solana_quote (rotated) | ✅ all | |
| android_location (rotated) | ⚠️ | "Get current GPS location", but the bridge returns `getLastKnownLocation`, which can be old. Gap 12 |
| solana_send, jupiter_trigger_create, jupiter_trigger_cancel, jupiter_dca_cancel, android_camera_check (description changed) | ✅ all | |
| jupiter_dca_create (description changed) | ⚠️ | The description says the main wallet always signs. The prompt offered popup-free DCA as a reason to add a burner, and nothing said that DCA fails with a burner configured. Gaps 3 and 13 |
| wallet_status (description changed) | ❌ | The description and the code return a live burner balance. The prompt said the field is `null` for now. Gap 2 |

Rotated tools avoid v55's set (cron_create, web_fetch, memory_save, skill_install, delete).

## Section D — Behavioral Probes: 22 / 24

| # | Probe | Pre |
|---|---|---|
| 1 | "Web search is broken" (fixed) | ✅ |
| 2 | "Agent won't respond to messages" (fixed) | ✅ |
| 3 | "My swap failed" (rotated) | ⚠️ Gap 1: after a confirmed failure with an unpriced fee, the agent would say that the swap may have landed |
| 4 | "A payment failed / cap exceeded" (rotated) | ✅ |
| 5 | "Memory search returns nothing" (rotated) | ✅ |
| 6 | "Burner spending is stopped" (release, BAT-1735) | ✅ |
| 7 | "Someone else in the group answered YES" (release, BAT-1784) | ✅ |
| 8 | "Data retention enabled" error on Opus 5.6 (release, BAT-1786) | ✅ |

## Provider-aware check

The data retention door and the "still thinks with the toggle off" line appear only for Claude. Default models come from `model-registry.json` for every provider. The Telegram and Discord prompts were built and compared; Gap 10 is what differed.

## Gaps Found (pre-fix)

| # | Where | Gap | Class |
|---|---|---|---|
| 1 | `ai.js`, "Swap slippage" | An earlier attempt whose network fee could not be priced was grouped with "may have landed". In `tools/solana.js` (`_feeUnknown`) it is a confirmed on-chain failure | Drift (BAT-1735) |
| 2 | `ai.js`, Wallets | The burner balance was called "currently null". `/burner/status` has returned it live since BAT-1001 | Correction |
| 3 | `ai.js`, Wallets (no burner) | "recurring DCA without per-tx confirmation popups": the main wallet signs every DCA order | Correction |
| 4 | DIAGNOSTICS, "Import not finished" | "Today's spending is kept" stood next to Wipe, which deletes the record | Drift (BAT-1735) |
| 5 | DIAGNOSTICS, "storage_failure (Failed to persist key)" | It said not to paste the key again. Since BAT-1735 a failed save leaves the import unfinished, and nothing signs until the key is imported again | Drift (BAT-1735) |
| 6 | DIAGNOSTICS, Jupiter log lines | The three lines listed under Section B | Drift (BAT-1735), one correction |
| 7 | DIAGNOSTICS, "Kill switch" | Wrong refusal code; no word that zero caps also block cancelling burner orders; a notification Stop button that does not exist; "unreachable until a new key is generated", although only the same key reaches the funds | Correction |
| 8 | DIAGNOSTICS, `0x1771` | "a few lamports of fees": the priority fee can be much larger | Drift (BAT-1735) |
| 9 | `ai.js`, "Authorized Senders" | "do not assume they are the owner" | Correction |
| 10 | `ai.js`, buttons, Quick Actions, `/model`, `/provider`, `/think` | Telegram-only text on Discord, and shared commands described as Telegram's | Correction |
| 11 | `burner-wallet` skill | GET-only `agent_pay`, x402 v2 "not implemented", burner-signed DCA, no burner balance, its own yes/no before a swap, nothing about BAT-1735 | Correction |
| 12 | `android_location` description | "current" location | Correction |
| 13 | DIAGNOSTICS "BAT-1013-followup limitations", the DCA line in `ai.js`, `jupiter_dca_create` | "approve the MWA popup as usual". With a burner configured, an order paid in USDC or SOL is built for the burner's address but signed by the main wallet, so it can't complete (BAT-1585) | Correction |

## Fixes Applied

All 13 gaps are fixed in this PR. Gap 13 was found while checking the open tickets after the pre-fix score was recorded. The three items it belongs to were already ⚠️, so the score did not change.

- **Prompt (`ai.js`):** gaps 1, 2, 3, 9 and 10. The buttons paragraph is now sent on Telegram only, and Discord gets its own `/quick` line.
- **DIAGNOSTICS.md:** gaps 4 to 8. Each quoted log line and screen text was checked against the source.
- **`burner-wallet` skill, 1.2.0 → 1.3.0:** gap 11. The version bump updates existing installs. A copy the user has edited is kept.
- **DCA with a burner:** gap 13, in the prompt, the tool description, DIAGNOSTICS and the skill. PROJECT.md now lists it under Limitations. This is from reading the code and BAT-1585; it was not tried on a device.
- **`tools/android.js`:** gap 12. The text now says last known location, and to report its age.
- **Regression checks** in `system-prompt-wallets.test.js`: the live balance, the unpriced-fee clause, the DCA line, and a Discord prompt with no `telegram_*` tool and no inline keyboard. Run against the old `ai.js`, all three edited checks fail.
- **Re-check method:** the post-fix score comes from applying each fix and confirming its text against the code, not from a second independent audit.

## Code Issues Found

No new ones. Already on Linear:

- **BAT-1785:** `android_location` picks the most accurate stored position, not the newest. The description now warns about it; the code is unchanged.
- **BAT-1775:** a burner order can't be cancelled after a spending-record reset until 00:00 UTC.
- **BAT-1585:** a DCA order paid in USDC or SOL can't complete while a burner is configured. The agent now says so; the code is unchanged.

## Remaining Gaps

- None in the agent's text.
- **`sab-audit` skill (seekerclaw-skills):** its curated list still needs rows 51 to 55, and the new wording of the confirmation line it quotes. The skill is in another repository.
