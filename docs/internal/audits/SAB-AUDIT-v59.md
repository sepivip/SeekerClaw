# SAB-AUDIT-v59 — SeekerClaw Agent Self-Knowledge Audit

> **Date:** 2026-12-21
> **SAB Version:** v4
> **Mode:** Delta
> **Scope:** BAT-1784 (PR #480). Only the owner's own plain-text reply answers a confirmation, and the owner's Discord DM is set only by opening it for the configured Owner ID or by a message that passed the owner gate. Agent-visible text: the confirmation-gate paragraph in `buildSystemBlocks()`, and the cron, session and "Other warnings" rows of DIAGNOSTICS.md. No tool description changed.
> **Diff range:** `e4de387c` (the commit that added v56)..`e0f6dae0`. Everything agent-visible in it comes from BAT-1784; the rest is the v2.4.0 release prep, README and test commits, and one code comment.
> **Method:**
> - Read every hunk of `ai.js`, `DIAGNOSTICS.md`, `chat-ingress.js`, `confirmation/reply.js`, `discord.js`, `cron.js`, `channel.js` and `message-handler.js`, plus `requestConfirmation` / `formatConfirmationMessage` in `tools/index.js` and `runHeartbeat` and the "Back online" send in `main.js`.
> - Grepped the diff for added `'ERROR'` / `'WARN'` log sites, and the prompt, DIAGNOSTICS.md, tool descriptions, bundled skills and the PLATFORM.md generator for older wording about confirmations and the Discord DM.
> - Checked each quoted log line against the code, and ran the changed Discord recipe's pattern against the lines `discord.js` writes.
> - Traced 7 probes from door to target. No AI was invoked.
> **Baseline:** SAB-AUDIT-v56.md (Delta, 2026-11-27); last full audit: SAB-AUDIT-v55.md (2026-11-23). v57 and v58 are taken by open PRs #477 and #479.
> **Gate status:** On time. This audit runs before PR #480 merges, and its fixes are in the same PR.
> **Next full audit due:** before the next release that ships code, or after 5 consecutive deltas (v55 was the last full one).

## Scores

Delta: every percentage below is against the **audited surface only**. The pre-fix column was scored before any edit.

| Section | Pre-fix | Post-fix | Max |
|---------|---------|----------|-----|
| A: Knowledge & Doors (1 item touched) | 3 | 3 | 3 |
| B: Diagnostics — curated (6 rows touched, 1 new failure mode) | 15 | 21 | 21 |
| B: Diagnostics — discovered (4 log sites) | 12 | 12 | 12 |
| C: Tool consistency (no description changed) | N/A (not touched) | N/A | — |
| D: Behavioral probes (7) | 17 | 21 | 21 |
| **Audited surface** | **47 / 57 (82%)** | **57 / 57 (100%)** | 57 |

## Section A — Knowledge & Doors

| Item | Pre-fix | Post-fix | Evidence |
|------|---------|----------|----------|
| Confirmation gate: who can answer, what happens to other messages, the timeout | ✅ 3 | ✅ 3 | Each clause of the prompt paragraph matches `confirmation/reply.js`, `chat-ingress.js` and the 60 s timer in `tools/index.js` |

## Section B — Curated rows touched

| Subsystem | Failure mode | Pre-fix | Post-fix | Class |
|-----------|--------------|---------|----------|-------|
| Tools | Confirmation gate timeout (60s) | ✅ 3 | ✅ 3 | — |
| Cron | Job fails to send reminder | ✅ 3 | ✅ 3 | — |
| Burner confirmation | When a burner action needs confirmation; `confirmation_buttons_not_allowed` | ⚠️ 1 | ✅ 3 | **Drift** (Gap 1) |
| Discord | WebSocket disconnect / reconnection | ⚠️ 1 | ✅ 3 | **Correction** (Gap 2) |
| Discord | Messages the agent starts itself don't arrive (new failure mode) | ⚠️ 1 | ✅ 3 | **Drift** (Gap 3) |
| Owner | Someone's messages are ignored — owner claim refused | ✅ 3 | ✅ 3 | — |
| Logs | A WARN/ERROR line no other section names | ✅ 3 | ✅ 3 | — |

## Section B — Discovered log sites

| Log line | Level | Covered in | Score |
|----------|-------|------------|-------|
| `[Confirm] Ignored a reply from someone other than the owner for <tool>` | WARN | "Other warnings on the Logs screen" | ✅ 3 |
| `[Cron] WARNING: ownerChatId missing, cannot deliver reminder for job <id>` | ERROR | "Job Fails to Send Reminder" | ✅ 3 |
| `[Discord] DM channel open failed: <detail> (<trigger>)` (two sites) | WARN | "Other warnings on the Logs screen" | ✅ 3 (its effect column was part of Gap 3) |
| `Message handler error:` (moved to `chat-ingress.js`, text unchanged) | ERROR | "Other warnings on the Logs screen" | ✅ 3 |

## Section C — Tool consistency

N/A (not touched). The descriptions that mention confirmation (`agent_pay`, `solana_*`, `android_sms` / `android_call`, `telegram_send` buttons) were read; none says who may answer or how, so none went stale.

## Section D — Behavioral probes

Every probe can also start from the general door in the prompt, "For detailed troubleshooting … read DIAGNOSTICS.md".

| # | Scenario | Target | Pre-fix | Post-fix |
|---|----------|--------|---------|----------|
| 1 | "Someone else in the group replied YES and nothing happened" | Prompt, "Tool Confirmation Gates"; `[Confirm] Ignored a reply…` row | ✅ 3 | ✅ 3 |
| 2 | "I sent /approve and got 'No pending confirmation to approve'" | Prompt, "Tool Confirmation Gates": canceled after 60 s; a /approve with a photo or file is not an answer | ✅ 3 | ✅ 3 |
| 3 | "What happened to the message I sent while you waited for my YES?" | Prompt, "Tool Confirmation Gates": not processed, ask the user to resend | ✅ 3 | ✅ 3 |
| 4 | "Heartbeat alerts and 'Back online' never reach me on Discord" | Only a log-table row, found by a line the user would not know | ⚠️ 1 | ✅ 3 — own section under Discord |
| 5 | "My reminder never arrived on Discord" | "Job Fails to Send Reminder" | ✅ 3 | ✅ 3 |
| 6 | "Replies fail with an expired session, and I was never told on Discord" | `[Session] … session marked expired` row | ✅ 3 | ✅ 3 |
| 7 | "Discord disconnected" | "WebSocket Disconnect / Reconnection" | ⚠️ 1 — the check command misses the close code the fix asks for | ✅ 3 |

## Gaps Found (pre-fix)

**Gap 1 (drift).** The `confirmation_buttons_not_allowed` section said "only a literal `YES`/`NO`/`/approve`/`/deny`" satisfies the gate. With BAT-1784 the words alone are not enough: they must be the owner's own plain-text reply. The prompt sends the agent to this section to explain confirmations.

**Gap 2 (correction).** "WebSocket Disconnect / Reconnection" quoted a log line, "Gateway disconnected", that `discord.js` does not write. Its check command did not match `[Discord] WebSocket closed: <code>`, although the fix steps ask for the close code. Older than this PR; fixed here because the PR changes what happens on a reconnect.

**Gap 3 (drift).** While the owner's Discord DM is not known, the agent now skips messages it starts itself instead of guessing a channel. Nothing under Discord described that symptom, what was missed, or how to restore it. The one log row that did said heartbeats "skip sending", but a heartbeat does not run at all then, and it left out "Back online".

## Fixes Applied

All in `DIAGNOSTICS.md`. No code or prompt text changed.

1. `confirmation_buttons_not_allowed`: "only the owner's own plain-text `YES`/`NO`/`/approve`/`/deny` does" (Gap 1).
2. "WebSocket Disconnect / Reconnection": the real log lines, and a check command that matches them (Gap 2).
3. New section "Heartbeats, reminders or "Back online" don't arrive on Discord": symptoms, check command, what each kind of message does until the DM is known, and the fix (Gap 3).
4. `[Discord] DM channel open failed:` row: corrected effect, and a pointer to the new section (Gap 3).

Validation: `smoke.js` and `shell-recipes.test.js` (every recipe passes the shell validator) pass.

## Code Issues Found

None.

## Remaining Gaps

None on the audited surface. For the next full audit:

- The prompt's "Authorized Senders" section says "do not assume they are the owner", while the only authorized sender is the owner. It is older than this PR and was not scored here.
- The audit skill's curated row "Confirmation gate timeout (60s)" quotes the prompt line this PR replaced ("…(or 60s passes), the action is canceled…"). It lives in the skills repo and needs the new quote, plus a row for the new Discord section.
