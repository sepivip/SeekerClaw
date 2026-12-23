# SAB-AUDIT-v60 — SeekerClaw Agent Self-Knowledge Audit

> **Date:** 2026-12-23
> **SAB Version:** v4
> **Mode:** Delta
> **Scope:** BAT-1786 (PR #483). New models in the picker: Opus 5.6 (default for new Claude setups), Sonnet 5.6, Fable 5.2 and GPT-6.3 Astra. Fable 5, Opus 5, Sonnet 5 and GPT-6 Astra leave it. On Claude, `android_camera_check` sends 1024 more output tokens to leave room for the model's thinking.
> **Diff range:** `fa113994` (main)..`74f8e10`, then the fixes in this commit.
> **Method:**
> - Read every hunk of the diff in `ai.js`, `DIAGNOSTICS.md`, `tools/android.js`, `config.js`, `runtime-state.js`, `providers/claude.js` and the Kotlin config files.
> - Rendered the real system prompt (`buildSystemBlocks()`) for Opus 5.6, Haiku 4.5, Opus 5 (left the picker) and GPT-6.3 Astra, and read the model, error and reasoning lines.
> - Checked that every `DIAGNOSTICS.md → "…"` pointer in `ai.js` and `tools/android.js` matches a heading: 21 of 21.
> - Compared the thinking claims with `formatRequest()` in `providers/claude.js` and with the live results on BAT-1786.
> - Traced 5 probes from door to target. No AI was invoked for the probes.
> **Baseline:** SAB-AUDIT-v56.md (Delta), the latest on `main`; last full audit: SAB-AUDIT-v55.md (2026-11-23). v58 and v59 are on the open PRs #479 and #480, so this one is v60.
> **Gate status:** On time. It runs before PR #483 merges, and the fixes are in the same PR.
> **Next full audit due:** before the next RC (the release rule).

## Scores

Delta: every percentage below is against the **audited surface only**.

| Section | Pre-fix | Post-fix | Max |
|---------|---------|----------|-----|
| A: Knowledge & Doors (4 items touched) | 8 | 12 | 12 |
| B: Diagnostics — curated (3 rows touched, 2 new) | 13 | 15 | 15 |
| B: Diagnostics — discovered (no new log sites) | N/A | N/A | — |
| C: Tool consistency (1 force-included) | 1 | 3 | 3 |
| D: Behavioral probes (5) | 9 | 15 | 15 |
| **Audited surface** | **31 / 45 (68.9%)** | **45 / 45 (100%)** | 45 |

## Section A — Items touched

| Item | Pre-fix | Post-fix | Note |
|------|---------|----------|------|
| Default model and model change | ✅ 3 | ✅ 3 | The "Default models (registry)" line is built from the registry, so it already said `claude-opus-5-6`, and that an update never moves an existing choice. |
| Error playbook | ✅ 3 | ✅ 3 | Item 4b, the data retention 400, came with the change. Claude only. |
| Model identity | ⚠️ 1 | ✅ 3 | Gap 1 |
| Extended Thinking state | ⚠️ 1 | ✅ 3 | Gap 2 |

## Section B — Curated rows

| Subsystem | Failure mode | Pre-fix | Post-fix |
|-----------|--------------|---------|----------|
| AI API | Claude thinking signature / binding errors | ✅ 3 | ✅ 3 |
| AI API | Agent loses the task mid-turn on a long turn | ✅ 3 | ✅ 3 |
| Model selection | A saved model that has left the picker | ✅ 3 | ✅ 3 |
| AI API | Data retention required (new row) | ✅ 3 | ✅ 3 |
| Android | Camera check returns no description (new row) | ⚠️ 1 | ✅ 3 |

Discovery: the diff adds no `'ERROR'` / `'WARN'` / `LogLevel.(ERROR|WARN)` line.

## Section C — Force-included tool

| Tool | Pre-fix | Post-fix | Note |
|------|---------|----------|------|
| `android_camera_check` | ⚠️ 1 | ✅ 3 | Gap 4. The `max_tokens` text (default 400, max 1024, plus 1024 on Claude) matches `visionAnalyzeImage()`. |

## Section D — Behavioral probes

| # | Scenario | Door | Target | Pre-fix | Post-fix |
|---|----------|------|--------|---------|----------|
| 1 | "Every message fails with 'must have data retention enabled'" | Playbook 4b | DIAGNOSTICS, same heading | ✅ 3 | ✅ 3 |
| 2 | "Will the update move me to Opus 5.6?" | "Default models (registry)" | The line itself | ✅ 3 | ✅ 3 |
| 3 | "I'm still on Opus 5. Why does `/think on` do nothing?" | Reasoning block, `unknown` branch | "`/think on` Toggled But Model Doesn't Think Differently" | ✅ 3 | ✅ 3 |
| 4 | "I turned thinking off. Is it really off?" | None | None | ❌ 0 | ✅ 3 |
| 5 | "The camera check came back empty" | None | None | ❌ 0 | ✅ 3 |

## Gaps Found (Pre-fix)

All four are **corrections**: the text was already wrong or missing before this change. The new default model makes the first two reach more users.

1. **Model identity.** The prompt told every Opus model "You are running on the most capable model". The Fable models rank above Opus in the picker.
2. **Thinking when the toggle is off.** The prompt said only that the toggle is `off`. On the Anthropic provider, every listed model except Haiku 4.5 still thinks when the request does not mention thinking, and those tokens are counted as output. The agent would have told the user that it was not thinking. DIAGNOSTICS had no entry.
3. **Empty camera check.** `android_camera_check` can return `(No vision response)` or a description that is cut off. Neither the tool description nor DIAGNOSTICS explained it. The live run on BAT-1786 showed that it happens.
4. **"Claude vision".** The tool description named Claude, but the photo goes to whichever provider is active.

## Fixes Applied

1. `ai.js`, Model Note: "a highly capable model".
2. `ai.js`, Reasoning block: a line for Claude models that support reasoning while the toggle is off. DIAGNOSTICS: "`/think off` But Claude Still Thinks (BAT-1786)".
3. DIAGNOSTICS: "Camera check came back empty or cut off (BAT-1786)", with a pointer in the tool description.
4. `tools/android.js`: "describe it with your current AI model".

## Code Issues Found

- BAT-1787: context summaries fail on the Claude Pro/Max sign-in, so older messages are dropped without a summary. It is not caused by this change and is tracked separately.

## Remaining Gaps

- The curated list in the `sab-audit` skill needs the two new rows from Section B. The skill is in another repository.
- None for the camera check: a live re-measurement on 2026-12-23 returned a complete description in 30 of 30 runs (Opus 5.5, Opus 5.6 and Fable 5.2).
