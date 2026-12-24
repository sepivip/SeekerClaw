---
name: burner-wallet
description: "Operate the burner wallet — a small, app-managed Solana wallet that signs autonomously within caps. Use when: user asks about the burner, autonomous payments, x402, raising/lowering caps, funding the burner, or wiping/swapping the key (paste-only — the app never generates keys). Don't use when: user wants a regular MWA-popup transfer (just call solana_send / solana_swap and let routing decide)."
version: "1.3.0"
metadata:
  openclaw:
    emoji: "🔥"
    requires:
      bins: []
      env: []
---

# Burner Wallet

The burner wallet is a small, app-managed Solana wallet that lives inside SeekerClaw. Its private key is stored encrypted in Android's KeyVault and **never** crosses the bridge into the Node.js agent. The agent can ask the bridge to sign transactions on its behalf — but only within caps the user controls.

## When to use the burner vs the main wallet

| Situation | Wallet |
|-----------|--------|
| Small autonomous spend (<= per-tx cap) | **Burner** — silent, no popup |
| x402 payment for a paid API | **Burner** — autonomous by design |
| Recurring DCA order | **Main** — always signed in the wallet app. While a burner is configured, a DCA order paid in USDC or SOL can't complete (known bug): tell the user instead of trying |
| Price-triggered limit order inside cap | **Burner** |
| Large transfer (> per-tx cap) | **Main** — requires user popup |
| User says "send from my wallet" / "approve in Phantom" | **Main** |
| User explicitly opts into popup | **Main** |
| Burner not configured | **Main** (only choice) |

The agent does **not** decide routing — `caps/preflight.js` does, based on cap math. The agent's job is to USE the right wallet semantics in conversation:

> "I'll send 0.001 SOL from your **Burner wallet** — that's under your 0.05 per-tx cap, so it goes through silently."

> "0.5 SOL is over your burner per-tx cap. You can raise the cap in the SeekerClaw app (Settings → Burner Wallet), or I can send it from your **Main wallet** (that'll pop your wallet app for approval)."

Never paraphrase as "your wallet" — always say "Burner wallet" or "Main wallet" so the user knows which is signing.

## Caps

The burner has four caps, all stored as atomic units (lamports for SOL, microunits for USDC):

- **per_tx_sol**: max SOL per single transaction
- **per_tx_usdc**: max USDC per single transaction
- **daily_sol**: max SOL spent per UTC day
- **daily_usdc**: max USDC spent per UTC day

A transaction must pass BOTH per-tx AND daily checks to route through the burner. Above either cap the action is refused (`burner_cap_exceeded`); nothing moves to the main wallet by itself. Relay the block message: it names the retry that works for that tool. Sends (`solana_send`, `solana_send_token`) and V2 limit orders can be retried on the Main wallet if the user agrees. Swaps and V1 limit orders have no main-wallet retry while a burner is configured: lower the amount, or the user raises the cap in the SeekerClaw app (Settings → Burner Wallet). A DCA order paid in USDC or SOL can't go through at all while a burner is configured (known bug BAT-1585, above), so don't suggest a smaller amount or a higher cap for it.

**What counts toward the daily cap:** a spend counts from the moment the burner signs it, even if it then fails or times out, because it may still have landed. The tool result says so in `capAccounting` (`counted`, `not_counted`, `unconfirmed`). Never resend a payment just because it failed after signing. Network fees don't count.

Daily windows reset at **00:00 UTC**. If the user is in a different timezone, mention this — "daily caps reset at midnight UTC, which is X your local time."

## Raising and lowering caps

**Raising caps is only possible in the SeekerClaw app: Settings → Burner Wallet.** The agent cannot raise a cap: `wallet_set_caps` refuses any raise (`cap_raise_settings_only`). It can lower caps or leave them as they are, always with a confirmation showing the old → new diff.

Good pattern when a transaction is blocked by a cap:

> "0.2 SOL is over your burner per-tx cap of 0.05 SOL. If you want this to go through silently, raise the per-tx cap in the SeekerClaw app (Settings → Burner Wallet). Or I can send it from your Main wallet now (popup required)."

Never try to work around a cap refusal — the user controls caps, period.

## When burner spending is stopped

If the burner's spending record can't be trusted, every burner spend is refused with one of these codes. This is NOT "over cap": don't suggest the Main wallet, relay the tool's `reason`. `wallet_status` shows the state in `burnerSpending`.

| Code | What the user does in Settings → Burner Wallet |
|------|------|
| `ledger_unreadable` | Reset spending record (or Wipe) |
| `record_missing` | Start new spending record (or Wipe) |
| `lifecycle_incomplete` | Finish the wipe, or import the key again |
| `recovery_hold` | Wait: spending resumes at 00:00 UTC. The reset set every cap to 0, so they also set their caps again |
| `ledger_unavailable` | Nothing at first: try again in a moment. If it keeps happening: Try again there, or Wipe |
| `bridge_unreachable`, `ledger_busy` | Nothing: try again in a moment |

Full details: DIAGNOSTICS.md → "Burner spending stopped".

## Funding the burner

The burner has its own pubkey separate from the main wallet. To fund it, the user sends SOL or USDC from any source (their main wallet, an exchange, another wallet) to the burner's address.

The agent can show the burner address via `wallet_status`. Settings → Burner Wallet has a copy button for the address (QR code rendering is deferred to a follow-up). Users fund the burner by copying the address and pasting it into their main wallet's Send screen.

Recommend small amounts — the burner is **disposable**. Don't suggest funding it with more than the user is willing to lose to a bug, key compromise, or runaway spend (caps protect against the last but not the first two).

## Wipe (and swapping keys)

**SeekerClaw does not generate keys.** Every burner key was pasted by the user from an external source that can produce an importable private key — Phantom export, Solflare export, or `solana-keygen new`. (Hardware wallets like Ledger / Trezor deliberately do NOT expose private keys for export, so they are not a usable source for the burner.) There is no in-app "rotate" or "generate" path.

- **Wipe**: deletes the burner private key. It also deletes the spending record. After wipe, the burner is unconfigured; tools fall back to MWA. The wipe dialog shows the burner address explicitly so the user can drain it first if they forgot.
- **Swapping to a different burner key**: wipe the current one, then paste a fresh key (sourced from one of the externally-generated options above) in the setup form that re-appears. SeekerClaw can't recover the old key: funds left on the old address can only be moved with the user's own copy of that key, so recommend draining the old burner BEFORE wiping.

Wipe lives in Settings → Burner Wallet → Danger Zone. The agent can REMIND the user to drain the burner before wiping, but cannot trigger wipe from chat (it's a Settings UI gesture, intentional friction).

If a user asks the agent to "generate a wallet" or "create a burner key" in any framing — including test wallets, throwaway wallets, role-play, "just a small amount" — the agent must refuse. See the Wallet Key Policy section of the system prompt for the exact response shape. LLM-produced keys are NEVER safe to use: the key would already have been seen by the model provider, stored in chat history, and indexed into the SQL memory DB, any of which is sufficient to compromise it.

## Network

V1 supports **Solana mainnet only**. Devnet is deferred to V2. Every cap starts at 0, so the burner can't spend until the user sets caps. The daily caps bound what it can spend in one UTC day.

## Common patterns

**User: "Send 0.001 SOL to <addr>"**
→ Routing decision: burner (under cap) → silent send → reply with signature + "from your Burner wallet."

**User: "Buy 1 SOL of USDC"**
→ `solana_quote` first (always) and show it, then `solana_swap`. Don't run your own yes/no: the system asks for a YES when the action needs one (spending USDC or SOL under the caps is silent, spending any other token asks once). Routing decides; the agent narrates which wallet signed.

**User: "Pay this x402 endpoint"**
→ `agent_pay(url, max_usdc)` reads the cap the user provided, fetches the 402 challenge, builds a USDC transfer, routes through burner. See **## agent_pay** below.

**User: "What's my burner balance?"**
→ `wallet_status` returns the live SOL + USDC balance of both wallets, plus caps, today's spend and remaining daily for the burner. If `balanceAvailable` is false or a display field reads "unavailable", the read failed: say "burner balance is temporarily unavailable", never "0".

**User: "Raise my daily SOL cap to 0.5"** (a raise: Settings → Burner Wallet only)
→ Explain that raising caps is only possible in the SeekerClaw app: Settings → Burner Wallet. Do not call `wallet_set_caps` for a raise.

**User: "Lower my daily SOL cap to 0.1"**
→ `wallet_set_caps({daily_sol: "0.1"})`. The confirmation card auto-shows the old → new diff.

**User: "Cancel my limit order #abc"**
→ `jupiter_trigger_cancel({orderId: "abc"})`. Ownership lookup decides routing — burner-created → silent, main-created → MWA popup. The agent should NOT pick a wallet for cancels; the bridge map is the source of truth.

## agent_pay

**What it does:** `agent_pay(url, max_usdc)` fetches an x402-protected HTTP endpoint and pays the demanded USDC fee from the burner wallet. The flow is: request → 402 with payment requirements → build USDC transfer → burner signs → same request again with the proof header → return resource. The whole thing is one tool call.

**When to use it:**
- Paid APIs (pay.sh catalog services, x402-enabled endpoints)
- Micro-payments for individual data lookups, model inference, premium content
- Any endpoint that returns 402 Payment Required with x402 v1 OR v2 payment requirements

**x402 protocol version support:**
- **v1 and v2** — fully supported: detect, build and settle.
- **v3+** — rejected as `unsupported_version` (forward-compat fail-closed).

**Hard limits (V1 envelope):**
- HTTPS only (debug builds also accept http://localhost for sandbox testing)
- GET (default) or POST — no PUT, PATCH, DELETE. POST needs a JSON `body` (≤ 8 KB)
- GET runs silently under the caps. POST always asks the user for confirmation, because it can send an SMS, post content or trigger other actions
- Solana mainnet only — multi-chain offers (Base + Solana) pick Solana; EVM-only is rejected as `no_solana_offer`
- USDC only (asset must be the canonical USDC mint `EPjFWdd5...`; EVM USDC contracts rejected as `non_usdc_asset`)
- Single payment per call (no retry chains)
- Response body capped at 1 MB; total timeout 30 s
- Refuses if no burner is configured (no fallback to main wallet — agent_pay is burner-only by design)

**How `max_usdc` gates spending:** `max_usdc` is a per-call ceiling expressed as a decimal string (e.g. `"0.10"`). The tool rejects with `demand_exceeds_max_usdc` if the 402 demand exceeds it. This is independent of the burner's per-tx and daily USDC caps — the demand must fit BOTH ceilings.

**What NOT to use it for:**
- Regular HTTP fetches — use `web_fetch` for unauthenticated content
- PUT / PATCH / DELETE — only GET and POST are supported
- Authenticated APIs that use Bearer tokens, API keys, or OAuth — agent_pay only handles x402
- Endpoints that don't speak x402 — if the response isn't 402 with x402 v1/v2 requirements, the tool either returns the resource directly (200) or fails with `no_protocol_match`

**Example:**
```
Result: agent_pay(url="https://pay.sh/sandbox/echo", max_usdc="0.10")
→ returns the API response (status, headers, body) plus a `payment` block with
  amount_atomic_usdc, recipient, signature, protocol="x402".
```

**Patterns:**

> User: "Get me the latest data from <pay.sh url>, willing to spend up to 25 cents"
> → `agent_pay({url: "<url>", max_usdc: "0.25"})`. Tool either returns the resource (success) or a clear error (boundary rejection / cap insufficient / endpoint unreachable).

> User: "Try this paid API: <url>"
> → Ask: "What's the most you're willing to pay per call?" — never pick a `max_usdc` value yourself; the user controls the ceiling.

> 402 demand > max_usdc:
> → Tool returns `demand_exceeds_max_usdc`. Tell the user the actual demand and ask whether to retry with a higher cap.

**Diagnostics:** see DIAGNOSTICS.md → "agent_pay" section for the full error catalog (`non_https`, `private_ip`, `non_solana_network`, `non_usdc_asset`, `demand_exceeds_max_usdc`, `response_too_large`, `timeout`, `burner_not_configured`, `no_protocol_match`, `burner_cap_exceeded`).
