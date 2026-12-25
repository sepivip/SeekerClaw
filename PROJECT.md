# SeekerClaw — Project Description

> **Living document.** Update after every shipped feature. Read before any feature work.

## Recognition

🏆 **Winner — Solana Mobile Hackathon · April 2026.** Recognized for running a full AI agent on-device on the Solana Seeker. [Announcement](https://x.com/RadiantsDAO/status/2049549148395798847)

## One-Liner

SeekerClaw turns a Solana Seeker phone into a 24/7 personal AI agent that can pay for paid APIs autonomously in USDC.

## Elevator Pitch

SeekerClaw embeds a full Node.js runtime inside an Android app, running an OpenClaw-compatible AI gateway as a foreground service. Users interact with their agent through Telegram or Discord — the app itself is minimal (setup, status, logs, settings). **v2 introduces a burner wallet + x402 payment client:** a user-imported, app-stored Solana keypair (encrypted under Android Keystore, AES-256-GCM) that lets the agent autonomously pay for paid HTTP APIs in USDC, within per-tx and daily caps the user sets. **SeekerClaw does not generate keys** — the user imports one once from Phantom / Solflare / hardware wallet / `solana-keygen`. The agent has **64 tools across 13 modules + MCP dynamic**, **22 bundled skills (incl. burner-wallet + paysh-catalog)**, ranked memory search, cron scheduling, Android device control, two-wallet Solana (main = popup, burner = capped + silent under cap), multi-provider AI (Claude + OpenAI + OpenRouter + xAI/Grok + Custom), extended thinking preserved across tool calls and `/resume`, graceful Stop — all running locally on the phone, 24/7. x402 v2 settlement is live end-to-end (Tripadvisor, CoinGecko, Textbelt SMS POST verified on-chain). 44 catalogued endpoints across 10 services via the OPT-IN paysh-catalog skill.

## What It Is

SeekerClaw is an Android app built for the Solana Seeker phone (also works on any Android 14+ device with 4GB+ RAM). It packages a Node.js 18 runtime via nodejs-mobile and runs an AI agent gateway derived from OpenClaw. The agent connects to the user's chosen AI provider (Anthropic Claude, OpenAI, OpenRouter, xAI Grok, or any OpenAI-compatible gateway) for intelligence and to Telegram or Discord for user communication.

**Who it's for:** Seeker phone owners who want an always-on AI assistant that can manage their crypto wallet, control their phone, search the web, and automate tasks — all from Telegram or Discord.

**How it works:**
1. User installs the app, scans a QR code with API credentials
2. The app starts a foreground service running Node.js
3. Node.js runs the AI gateway, connecting to the chosen AI provider + Telegram or Discord
4. User sends messages in Telegram or Discord, agent responds with tools

## Tech Stack

| Component | Technology | Version |
|-----------|-----------|---------|
| Language (Android) | Kotlin | — |
| UI Framework | Jetpack Compose (Material 3) | — |
| Min SDK | 34 (Android 14) | — |
| Target / Compile SDK | 36 (Android 16) | — |
| Node.js Runtime | nodejs-mobile (community fork) | Node 18 LTS |
| AI Provider | Anthropic Claude API + OpenAI Responses API + OpenRouter Chat Completions + xAI Grok (Chat Completions) + Custom (any OpenAI-compatible gateway) | Defaults: Claude Opus 5.6 · OpenAI GPT-6.2 Sol · xAI Grok 4.6 · OpenRouter `anthropic/claude-sonnet-4-6` · Custom uses the configured model |
| Messaging | Telegram Bot API (direct HTTPS long-polling, no SDK) + Discord Gateway v10 (WebSocket via bundled `ws`) | Bot API 10.1 |
| Database | SQL.js (WASM SQLite) | 1.12.0 |
| OpenClaw Parity | OpenClaw gateway (ported) | 2026.4.10 |
| Web Search | Brave, Perplexity, Exa, Tavily, Firecrawl (single-provider) | — |
| Wallet | Solana JSON-RPC with hand-rolled transaction parsing in Node (no `@solana/web3.js`); Mobile Wallet Adapter (main wallet) + BouncyCastle Ed25519 (burner wallet) in Kotlin; Jupiter API | MWA clientlib-ktx 2.0.4; BouncyCastle 1.78.1 |
| Build | Gradle (Kotlin DSL); per-variant build metadata (`assets/build-metadata.json`) packaged into every artifact and verified against git HEAD and the merged manifest before install | — |

## Features — Shipped

### AI Agent Core
- **Claude integration** — Fable 5.2, Fable 5.1, Opus 5.6 (default), Opus 5.5, Sonnet 5.6, Sonnet 5.5, Haiku 5.5, Haiku 4.5 selectable (+ custom model IDs); the picker keeps the latest + one previous per model line, and a model dropped from the picker keeps working for anyone who already has it selected. Extended Thinking available on every listed model except Haiku 4.5. Prompt caching, retry with backoff, rate-limit throttling, user-friendly error messages. OAuth/setup token support for Claude Pro/Max users. Conversational API key setup flow.
- **Multi-provider architecture** — Provider adapter pattern (claude/openai/openrouter/xai/custom) with unified internal message format. OpenAI Responses API support (`/v1/responses`) with SSE streaming, function_call items, vision; API-key or ChatGPT-subscription (Codex OAuth) sign-in with the same model list on both — GPT-6.2 Sol (default), GPT-6.1 Sol, GPT-6.1 Terra, GPT-6 Luna, GPT-6.3 Astra and GPT-6.2 Astra (opt-in). OpenRouter Chat Completions adapter with prompt caching, model fallbacks, error classification (401-503), vision support. xAI (Grok) adapter via `api.x.ai/v1/chat/completions` for both API-key and "Sign in with Grok" OAuth (PKCE; SuperGrok / X subscription token) — Grok 4.6 (default) + Grok 4.5, OpenAI-style `reasoning_effort`, full tool + vision parity. Custom provider for any OpenAI-compatible gateway — user-configurable base URL, API key, custom headers, and Chat Completions or Responses API format. Provider-agnostic DB logging and usage tracking. Safe defaults — unknown provider falls back to Claude. Credential hygiene — only active provider's key written to config.json.
- **Multi-turn task execution** — Reliable P2 multi-turn: tool budget management with validation-aware restore, silent turn stop prevention on budget exhaustion, per-turn tool-step cap `maxStepsPerTurn` (default 35, adjustable 10–100 in Settings; when reached, the agent offers `continue` or `/resume`)
- **API timeout hardening** — Configurable timeouts (replacing hardcoded 60s), bounded retry with backoff for timeout paths, turn-level tracing instrumentation, sanitized user-visible error messages, 429 retry jitter
- **Context token estimation + adaptive trimming** — Token-aware conversation management that estimates context size and trims oldest messages to stay within limits, preventing API failures from oversized contexts
- **Streaming + payload optimization** — Eliminates API transport timeouts via streaming responses, response field whitelisting to prevent payload bloat (_inputJson leak fix), MAX_HISTORY bumped 20→35 for richer context
- **Telegram owner gate** — Only the owner's messages are processed. With no owner ID configured, the first account to message the bot claims ownership (persisted via the Android bridge); messages and inline-button callbacks from anyone else are ignored and logged at WARN level
- **MCP support** — Remote MCP (Model Context Protocol) servers via Streamable HTTP. Users add server URLs in Settings; agent discovers and uses tools at startup. Description sanitization, SHA-256 rug-pull detection, untrusted content wrapping, per-server + global rate limiting.
- **Telegram bot** — HTML formatting (no markdown headers), native blockquotes, bidirectional reactions, file download with vision, file upload (telegram_send_file tool), long message chunking, quoted replies via `[[reply_to_current]]`, emoji rendering fixed, companion-tone message templates (docs/internal/TEMPLATES.md), context-aware `/start`, sent message ID tracking (ring buffer, 24h TTL) + `telegram_send` tool for same-turn delete flows, contextual status messages for long-running tools (🔍 Searching..., ⚙️ Running..., etc.), inline keyboard buttons via `telegram_send` with callback query handling
- **SILENT_REPLY protocol** — Agent silently drops messages when it has nothing useful to say
- **Refusals are never silent** (BAT-1705) — a model refusal (Claude `stop_reason: refusal`, OpenAI refusal parts / `message.refusal`) or a provider content filter is normalised at the adapter boundary: the partial reply is discarded, no tool call from it runs, nothing from it is replayed, and the user gets a short notice (with a prior-action caution when tools already ran). Heartbeats stay silent; a refusing cron job notifies once per streak, only on a confirmed delivery
- **Ephemeral session awareness** — Agent knows context resets on restart
- **PLATFORM.md auto-generation** — Device state (model, RAM, storage, battery, permissions, wallet) written on every service start
- **Setup token billing attribution** — Anthropic setup tokens (sk-ant-oat01-*) now work with Sonnet/Opus via CC_BILLING_HEADER in system prompt (BAT-460)
- **Self-awareness system prompt** — Self-knowledge doors, architecture blocks, self-diagnosis playbook for troubleshooting tool failures and silent responses. Debug log rotation at 5MB with `.old` archive. DIAGNOSTICS.md deep troubleshooting guide. Latest audit: SAB-AUDIT-v47 (2026-09-07), 51/51 on its audited surface
- **Structured log levels** — DEBUG/INFO/WARN/ERROR pipeline with per-level routing; UI log viewer color-coded by level; LogCollector filters noise from debug output
- **Quick Actions** — `/quick` command sends Telegram inline keyboard with 6 preset one-tap buttons (Status, Portfolio, SOL Price, News Brief, My Tasks, Memory). Self-contained `quick-actions.js` module with single-source-of-truth button definitions.
- **Search provider system** — Configurable web search backend (Exa, Tavily, Firecrawl, Brave, Perplexity) with per-provider API key management in Settings. Single-provider architecture — one active at a time.
- **Skill routing** — Routing blocks prevent conflicting skills from firing together; reply tag first-token rule for reliable `[[reply_to_current]]` detection
- **Skill requirements gating** — Skills with `requires.bins` or `requires.env` in YAML frontmatter are checked at runtime; unmet requirements are reported and skill is skipped
- **Env Vars** (v1.9.1, 2026-04-17) — user-managed env var store in Settings. Feeds `process.env` on Node side. Skill `requires.env` gates now work out of the box. New `env_list` tool exposes key names only to the agent (never values). Skills screen shows red-dot for missing envs with one-tap add flow. Raw editor for round-trip bulk edit with added/modified/removed/invalid diff preview.
- **Autonomous Payments (x402)** (v2.0.0, BAT-664) — `agent_pay` tool lets the agent autonomously fetch x402-protected HTTP endpoints and settle USDC micropayments on Solana mainnet, within burner-wallet caps. Supports x402 v1 + v2 end-to-end including POST settlement (GET silent under cap, POST always confirmed). 44 catalogued endpoints across 10 services via the OPT-IN `paysh-catalog` skill. x402 v2 settlement verified end-to-end on Tripadvisor, CoinGecko (via Stablecrypto Market Data), and Textbelt SMS POST. SSRF defense, DNS-rebinding protection, 18-error-code DIAGNOSTICS playbook.
- **Burner Wallet (user-imported)** (v2.0.0, BAT-582) — separate, app-stored wallet for autonomous spending. User imports a Solana Ed25519 keypair once (paste from Phantom / Solflare / hardware wallet / `solana-keygen`). **SeekerClaw does not generate keys.** Encrypted under Android Keystore (AES-256-GCM); signing happens inside the Kotlin vault, never crosses the Node bridge as raw bytes. Per-tx + daily caps in SOL and USDC enforced atomically. Three new tools: `agent_pay`, `wallet_status`, `wallet_set_caps`. Opt-out: Settings → Burner Wallet → Wipe Keys reverts to single-wallet mode.

### Memory System
- **SOUL.md** — Agent personality (user-editable)
- **IDENTITY.md / USER.md** — Agent and owner profiles (created during bootstrap)
- **MEMORY.md** — Long-term memory via `memory_save` tool
- **Daily notes** — `memory/YYYY-MM-DD.md` files via `daily_note` tool
- **SQL.js memory search** — Files indexed into chunks with TF + recency ranked search
- **HEARTBEAT.md** — Real agent probe heartbeat with configurable interval (not overwritten by app)
- **Auto session summaries** — Generated on idle (10min), message checkpoints (50), `/new`, and shutdown

### Scheduling (Cron)
- **One-shot reminders** — "in 30 minutes", "tomorrow at 9am"
- **Recurring jobs** — "every 2 hours", "every day at noon"
- **Natural language parsing** — No cron syntax needed
- **JSON persistence** — Atomic writes with backup, per-job execution history
- **Stuck-job protection** — per-run timeouts (60s reminders, 5 min agent turns), interrupted-run markers cleared on restart, exponential error backoff for recurring jobs (30s → 60 min)

### Web Intelligence
- **Web search** — 5 providers: Brave Search, Perplexity Sonar, Exa, Tavily, Firecrawl (single-provider selection, no fallback chain)
- **Web fetch** — HTML-to-markdown, JSON, caching, redirects, custom headers/methods/bodies
- **15-minute cache** — 100 entries max, FIFO eviction

### Android Bridge (13 tools)
- **Device info** — Battery level/charging, storage stats
- **Clipboard** — Read and write
- **Contacts** — Search by name (requires READ_CONTACTS)
- **SMS** — Message drafts: the agent puts a draft in the notifications on the phone running SeekerClaw; the user taps it to open their SMS app and presses Send (both editions; no SMS permission; live chat only)
- **Phone calls** — Call drafts: the user taps the notification to open the dialer with the number filled in, then presses Dial (no phone permission; live chat only)
- **GPS location** — Current coordinates (requires ACCESS_FINE_LOCATION)
- **Text-to-speech** — Speak text with configurable speed/pitch
- **Camera** — Capture photos (front/back) + vision analysis via the active AI provider
- **Apps** — List installed apps, launch by package name

### Solana Wallet (18 tools)
- **Balance check** — SOL + SPL token balances
- **Transaction history** — Recent transactions for any address
- **Connected wallet** — Get address from SeekerClaw app
- **Send SOL** — Transfer with wallet approval on phone
- **Token prices** — Real-time USD prices via Jupiter
- **Swap quotes** — Jupiter Swap API quotes (Metis routing) with price impact
- **Token swaps** — Gasless swaps via Jupiter Ultra API with MWA sign-only flow, v0 transaction validation
- **Limit orders** — Create/list/cancel limit orders and stop-loss orders (Jupiter Trigger API)
- **DCA orders** — Create/list/cancel dollar-cost averaging positions (Jupiter Recurring API)
- **Token search** — Search tokens by symbol or name, get mint addresses
- **Token security** — Check token security/legitimacy before trading
- **Wallet holdings** — Full portfolio view with USD values via Jupiter
- **SPL token sends** — `solana_send_token` sends USDC, USDT or any classic SPL mint, creating the recipient's token account if missing; USDC under the burner caps goes silently from the burner wallet, any other token (and Token-2022 mints) prompts the main wallet
- **NFT holdings** — `solana_nft_holdings` lists NFTs held by a wallet, including compressed NFTs (requires a Helius API key)

### Burner Wallet — Autonomous Solana Signing + x402 Payments (BAT-582, 3 tools)
- **User-imported, app-stored Solana keypair** — user pastes a private key once (base58 or JSON byte array) from Phantom / Solflare / hardware wallet / `solana-keygen`. **SeekerClaw does not generate keys.** Encrypted at rest in Android KeyVault (BouncyCastle Ed25519, KeystoreHelper-backed AES-256-GCM, Base64 boundary). **Key never crosses the bridge into Node** — Android signs, Node calls bridge endpoints.
- **Per-tx + daily caps** for SOL and USDC (atomic units, BigInteger throughout, UTC midnight rollover). No caps are pre-set: every cap starts at 0, and the burner cannot spend an asset until both its per-tx and daily caps are set (the Settings form suggests 0.05 / 0.5 SOL, 5 / 50 USDC).
- **Reserve / commit / release** state machine with stale-reservation sweep (60s TTL, 30s sweep). Every change is one locked transaction shared by the app's two processes. Android is the SOLE writer of cap state. From the moment Android signs, the amount counts against the daily cap (a hold still open at 00:00 UTC counts in the new day): a spend that fails, times out or is never confirmed after signing is counted once, either when its release reaches the ledger or, if none arrives, by the sweep (BAT-1735). An unreadable record, or an unfinished wipe or import, stops burner spending and shows the repair step in Settings → Burner Wallet.
- **Wallet routing** in `caps/preflight.js` decides burner vs main on every spending tool. Under-cap burner → silent (`policy: "none"`); main wallet → MWA popup (`policy: "confirm"`); over-cap with no fallback → blocked. `solana_send`, `solana_send_token` (USDC is cap-gated; any other SPL token routes to the main wallet), `solana_swap`, `jupiter_trigger_create`, `jupiter_dca_create`, `jupiter_trigger_cancel`, `jupiter_dca_cancel` all participate.
- **`wallet_status`** — read both wallets' state (configured, pubkey, caps, today's spend, remaining daily).
- **`wallet_set_caps`** — lower or keep burner caps (per-tx and daily, SOL + USDC). Always confirms with an old → new diff; a raise is refused (`cap_raise_settings_only`) — caps are raised only in Settings → Burner Wallet (BAT-1409).
- **`agent_pay`** — pay an x402-protected HTTP endpoint and fetch its response. Object-shaped args `{ url, max_usdc, method?, body? }`. `max_usdc` is a decimal string. `body` is a JSON object/array for POST (rejected on primitives via `body_not_json`).
  - **Security envelope (SeekerClaw V1 boundary, unrelated to the x402 protocol version):** HTTPS only, Solana mainnet only, USDC only, private-IP rejection, DNS rebinding defense, max 1 MB response, 30s timeout. pay.sh-compatible.
  - **GET and POST both supported.** GET runs silently when under burner cap. POST always requires user confirmation (side-effect-aware: SMS, content posts, etc.) — confirmation fires regardless of caps. POST bodies ≤ 8 KB.
  - **x402 protocol version support:** detect + build accept both **x402 v1** (`maxAmountRequired`, bare `network: "solana"`) and **x402 v2** (`amount`, CAIP-2 `network: "solana:<genesis>"`, `payment-required` header delivery, multi-chain pick-Solana). **v2 settle works** — verified end-to-end against pay.sh services including Tripadvisor, CoinGecko, Textbelt SMS POST (real on-chain signature captured in `tests/paysh/captures/textbelt-text-v2-success.json`). v3+ rejected as `unsupported_version`.
- **Settings → Burner Wallet** — paste private key (base58 or JSON byte array, 32-byte seed or 64-byte expanded), Test, Save, Wipe, Rotate, edit caps. FLAG_SECURE while screen visible. Address shown post-save with tap-to-copy on both truncated (status card header) and full (funding card) forms. **Live SOL + USDC balance** fetched directly from Solana RPC in the UI process via `SolanaBalanceFetcher` (auto-fetch on screen open + manual refresh button). Returns null/`unavailable` on transient RPC outage rather than misleading "0". QR deferred to follow-up.
- **Dynamic confirmation hook** in `ai.js` replaces the v1.0 static `CONFIRM_REQUIRED` set in `config.js`. Regression-safe: when burner is unconfigured the hook returns identical v1.0 behavior for every existing tool — pinned by `tests/nodejs-project/confirmation-policy.test.js`.

### pay.sh Service Catalog (BAT-699 → BAT-761 v2 schema)
- **`paysh-catalog` skill v2 schema** (BAT-761) — per-endpoint catalog entries with `upstream_ref` (operator/slug/pay_md_path/service_url) + `verification` metadata (last_probed_at / last_capture_path / last_captured_at / probe_status). Schema documented in `app/src/main/assets/default-skills/paysh-catalog/SCHEMA.md`. One `services/<id>.md` per service, optionally sectioned per endpoint via `doc_anchor`. Agent reads `catalog.json` to pick the right entry (matching `intents[]`), then reads only the matching `entry.doc_file` for body schema + examples.
- **44 catalog entries** in v2 across **10 services** (genuinely multi-endpoint now: stablecrypto-market-data has 21 endpoints covering CoinGecko price/chart/markets + DefiLlama TVL/yields/stablecoins; tripadvisor 5 endpoints (search/nearby/details/reviews/photos); rentcast 5 endpoints (markets/avm/properties/listings-sale/listings-rental); crushrewards 4 endpoints (best-price/price-history/deal-finder/inflation); perplexity 2 (search/agent); wolframalpha 2 (v1-result/v2-query); reducto 2 (extract/parse); singletons: 2Captcha, Purch, Textbelt SMS. Service breakdown: StableCrypto Market Data, Wolfram Alpha, Tripadvisor, 2Captcha, Rentcast, Reducto, Crushrewards, Perplexity, Purch, Textbelt SMS. StableEnrich was demoted to unsupported in BAT-761 PR #379 R7 — re-probe + re-promote planned in BAT-772. Skill is OPT-IN ONLY (activates on explicit pay.sh / paysh / x402 / 'pay for' keywords) per BAT-704. Tier 1 catalog expansion was BAT-769 (perplexity, 2 entries) + BAT-768+766 combined (stablecrypto extras 20 + same-provider extras 13 = 33 entries).
- **`unsupported.json` v2** — 63 known-but-not-usable entries with **six reason buckets** in the top-level `reasons` registry: `mpp_protocol`, `siwx_auth_required`, `invalid_demand`, `requires_binary_response`, `endpoint_not_402_at_probe`, `unverified_paid_response_shape`. Many entries carry an `audit_pending[]` field listing sibling endpoints found by the BAT-706 full-catalog audit (238 sibling endpoints total across 10 services — quicknode 133, stablesocial 36, stableenrich 32 [from the demoted catalog entry — see Tier 2c BAT-772], stablecrypto extras, perplexity (1 remaining: /v1/async/sonar after BAT-769 promoted /search + /v1/agent — async-fetch follow-up unscheduled, `deferred_to: null`), fal, etc.) — each pending endpoint's `deferred_to` is either a BAT-XXX follow-up ticket id (BAT-766/768/770/771/772/764 — note BAT-769 is closed; perplexity is now catalogued except for /v1/async/sonar which is unscheduled) when a follow-up exists, or `null` when the endpoint is unscheduled (no ticket yet). Agent can answer "I know about Google Vision but can't pay it — our probe got HTTP 400" honestly instead of generic "I don't have that."
- **Maintenance tooling** (`tests/paysh/probe-catalog.js` BAT-761): `--drift` fetches pay.sh upstream tree + diffs against catalog (exits non-zero on drift, CI-friendly); `--status` writes `tests/paysh/catalog-status.md` with fresh/stale/audit-pending sections; `--refresh <id>` re-probes one entry and updates its verification + capture file. v1 → v2 migration via `tests/paysh/migrate-v1-to-v2.js` (one-shot, idempotent, with built-in schema validation per SCHEMA.md).
- **Folder seeding** — Bundled skills' support files (catalog.json, unsupported.json, services/*.md, SCHEMA.md) are copied from `assets/default-skills/<name>/` to `workspace/skills/<name>/` recursively on first install and version upgrade (BAT-699 R6 extended `ConfigManager.seedSkill()`; BAT-699 R7 stage-then-swap preserves user-added entries). SKILL.md version 1.9.0 (bumped 1.3.0 → 1.4.0 in BAT-761, → 1.5.0 in BAT-769, → 1.6.0 in BAT-768+766, → 1.7.0 and 1.8.0 in the BAT-768 openapi fixes #382/#383, → 1.9.0 in BAT-1035 #405) triggers re-seed for existing installs on each catalog change.
- **Static bundle** — Ships with APK. Auto-refresh from upstream pay.sh is a follow-up (BAT-700 / BAT-765 weekly CI drift check).

### Execution
- **Shell exec** — 34 sandboxed commands including Android tools (cat, ls, curl, grep, find, sed, diff, screencap, getprop, etc.), workspace-restricted
- **JS eval** — Run JavaScript inside Node.js process, async/await, require() for builtins
- **Tool search** — `tool_search` looks up available tools by keyword and returns their names, descriptions and schemas

### File Management
- **Read/Write/Edit/Delete** — Full workspace file operations
- **Directory listing** — Recursive with sizes and types
- **Protected files** — SOUL.md, MEMORY.md, IDENTITY.md, USER.md, HEARTBEAT.md cannot be deleted

### Analytics
- **API request logging** — AI provider calls (chat turns, vision, session summaries) logged to SQL.js (tokens, latency, cache hits, errors)
- **Session status** — Uptime, memory usage, model, conversation stats, today's API usage
- **Memory stats** — File sizes, daily file count, database index status
- **Stats bridge endpoint** — `/stats/db-summary` for Android UI

### Telegram Commands
| Command | Action |
|---------|--------|
| `/start` | Welcome message |
| `/help` | List available commands |
| `/status` | System status |
| `/new` | Save summary, clear conversation |
| `/reset` | Clear conversation (no summary) |
| `/soul` | Show personality |
| `/memory` | Show long-term memory |
| `/skill` (alias `/skills`) | List skills or run one by name |
| `/version` | Show app/OpenClaw/Node versions |
| `/logs` | Show recent debug log entries |
| `/approve` | Approve pending confirmation |
| `/deny` | Deny pending confirmation |
| `/quick` | One-tap preset actions |
| `/model` | Show or switch AI model |
| `/provider` | Show or switch AI provider |
| `/think` | Toggle extended thinking & display |
| `/resume` | Resume an interrupted task |
| `/commands` | Alias for `/help` |

### Skills (22 bundled, version-aware seeding)
**Bundled skills (OpenClaw format, seeded by ConfigManager.kt with SHA-256 integrity + version tracking):** bookmark, briefing, burner-wallet, calclaw (AI calorie tracker), calculator, crypto-prices, define, github, joke, movie-tv, netwatch (network monitoring & security audit), news, notes, paysh-catalog, quote, reminders, research, summarize, timer, todo, translate, weather
**Skill format:** YAML frontmatter (name, description, version, emoji, requires) — see `SKILL-FORMAT.md`
**Skill install** — `skill_install` tool to install skills from URL or Telegram file attachment, with diagnostics via `/skills` command
**Skill export/import** — Export individual skills as .md or bulk export user-added skills as ZIP; import from ZIP or .md file with path traversal protection, bundled skill overwrite prevention, size caps, and rollback on failure
**Skill images & labels** — Skills support `image` URL field (loaded via Coil), grouped into "Added" and "Default" sections, SHA-256 hash comparison detects modified defaults
**Auto-cleanup** — Empty skill directories removed automatically after file deletion

### Security
- **Prompt injection defense** — Content Trust Policy in system prompt, `<<<EXTERNAL_UNTRUSTED_CONTENT>>>` boundary markers on all web_fetch/web_search results, 10-pattern suspicious content detection, Unicode homoglyph sanitization, zero-width space normalization
- **Skill file protection** — Writes/edits to `skills/` blocked when suspicious injection patterns detected in content
- **Tool confirmation gates** — `android_camera_capture`, `android_location`, `solana_send`, `solana_send_token`, `solana_swap`, `jupiter_trigger_create`, `jupiter_dca_create` require the owner's explicit YES in chat before execution — only the owner's own plain-text reply answers, including in group chats, and an `/approve@name` counts only when it names this bot (BAT-1784) (with a burner wallet configured, under-cap burner spends skip the prompt — see Burner Wallet). The runtime gate is the only prompt. 60s timeout auto-cancels; unavailable in scheduled-task and heartbeat turns. Message and call drafts (`android_sms`, `android_call`) ask nothing in chat, because the user confirms on the phone by tapping the draft and pressing Send or Dial; they are also unavailable in scheduled-task and heartbeat turns (BAT-1409). Rate limited (SMS/call drafts 1 per 60s; camera, location, `solana_send`, `solana_swap` 1 per 15s; Jupiter order creation 1 per 30s)
- **Jupiter API hardening** — 7 fixes from official skill audit (BAT-151-157): no retry for non-idempotent POSTs, amount validation, slippage bounds, error message sanitization
- **Secrets blocklist** — `config.js`, `config.json`, `config.yaml`, `seekerclaw.db` at the workspace root, and `bridge_token`, `xai_oauth.json` anywhere, are refused by `read`/`memory_get` (by real path, links resolved), `shell_exec` content reads and `js_eval`'s fs façade, and by `send_file` except `seekerclaw.db` (sending it is unchanged); `agent_settings.json` is readable only through `read`, masked (BAT-1409)
- **Swap transaction verification** — `verifySwapTransaction()` checks the fee payer and required signers; programs are labelled for logs, not allowlisted, and Address Lookup Tables are accepted (BAT-1013). Autonomous burner signing adds drainer-instruction blocking, a per-account loss invariant and simulate-vs-quote enforcement (`wallet/burner-policy.js`); main-wallet transactions still require approval in the wallet app
- **js_eval sandbox** — Node built-ins only (an allowlist; no npm packages, `child_process`, `vm` or `worker_threads`), a workspace-confined `fs` façade (no descriptors, links or protected names), no Unix sockets and no access to the internal ports 8765/8766, shadowed `process`/`global`/`globalThis` (BAT-1409)
- API key redaction in logs
- Path traversal prevention (workspace sandboxing)
- Shell command allowlist (no rm, kill, etc.)
- Bridge token authentication
- Swap transaction verification (checks fee payer and required signers)

### Channels
- **Telegram** — Primary channel. HTML formatting, reactions, file sharing, vision, inline keyboards, bot commands.
- **Discord** — Gateway v10 WebSocket, channel abstraction (`channel.js`), message formatting adapted for Discord markdown. Selected via the `channel` field in `config.json` (one active channel at a time). Shares the agent core and confirmations; all tools except the four Telegram-specific ones (60 of 64); status reactions are not shown on Discord.
- **Channel abstraction** — `channel.js` module provides a unified `sendMessage()`/`sendTyping()`/`sendFile()`/`editMessage()`/`deleteMessage()` interface plus a status-reaction controller. Adding a new channel requires only a new adapter module — core agent logic is channel-agnostic.

### App (Android)
- **Live cross-process state** — Provider/authType/model (BAT-513), MCP servers (BAT-514), and agent name + search provider (BAT-515) all live in CrossProcessStore-backed JSON files (`runtime_state.json`, `mcp_servers.json`, `agent_preferences.json`). Settings UI and `:node` see each other's writes without a service restart. Atomic-rollback in `saveConfig` keeps prefs and the cross-process files convergent on FS failure.
- **Single theme** — DarkOps (dark navy + crimson red + green status), 12dp corners
- **Setup wizard** — QR scan or manual API key entry, OAuth/setup token support, haptic feedback
- **Dashboard** — Status with pulse animation (running) + dimming (stopped), uptime, message stats, active uplinks, mini terminal, API health monitoring (green/amber/red), dismissible error/network banners, deploy button disabled state when config incomplete
- **Logs viewer** — Color-coded, auto-scrolling monospace, stable keys for performance
- **Settings** — Collapsible sections with animation, dedicated screens for AI provider, channel (Telegram / Discord), search provider, MCP servers, env vars and burner wallet, edit config with masked fields, required field indicators (*), model dropdown, auto-start, battery optimization, export/import (allowlist-based, size-capped, auto-backup before import), wallet copy button, MCP server management (add/edit/remove/toggle), visual escalation for danger zone, semantic action colors (green positive, red danger), accessibility content descriptions on all icons, permission revoke dialog on granted toggles
- **Skills tab** — Installed skills list with search, skill detail view with export button, marketplace teaser, skill images (Coil), "Added"/"Default" grouping, bulk export/import (ZIP + .md)
- **System screen** — API usage stats, memory index status, Material Design polish with M3 spacing tokens. Version, Claw Engine and Node.js rows (shared with Settings → System) are read at runtime — version name/code from the installed package, engine versions from the packaged build metadata — so they always describe the build that is actually running; a build whose identity is unverified, unreadable or built from uncommitted changes is labelled as such.
- **Foreground service** — START_STICKY with wake lock, boot receiver, watchdog (30s health check), heartbeat end-to-end probe
- **Open-source ready** — MIT license, CONTRIBUTING.md (incl. the model-shipping rule: latest + one previous per model line), issue/PR templates, GitHub Actions CI (Node tests + JVM unit tests) + release workflows, build-provenance gate on both APK and AAB outputs, Firebase Analytics build-optional, product flavors `dappStore` (APK) + `googlePlay` (AAB)
- **Store distribution** — live on Google Play (`googlePlay` AAB) and the Solana dApp Store (`dappStore` APK); tagged releases also attach the APK and AAB to GitHub Releases. Both store builds ship the same version name and version code.

## Features — In Progress

- **Flipper Zero IR appliance control over BLE** (BAT-1202) — lets the agent press infrared-remote buttons the user has saved and enabled on a Bluetooth-paired Flipper Zero. The allowlist is enforced on the Android side and can only be edited in Settings; IR only. Open PR #447, not yet merged.

## Features — Planned

| Priority | Feature | Notes |
|----------|---------|-------|
| High | Transaction monitoring & smart alerts | Watch wallet for incoming/outgoing, alert via Telegram |
| High | Vector embeddings for semantic memory | Needs native bindings or WASM solution |
| Medium | Full-text search (FTS4) | Bundled SQL.js build has FTS3/FTS4 but not FTS5 — needs implementation |
| Low | Multi-channel (WhatsApp, Slack) | Discord shipped (BAT-483); channel abstraction exists — add new channel adapters |
| Low | Multi-agent coordination | Future architecture |
| Low | Community skill marketplace | Skill distribution |

## Architecture

```
User (Telegram/Discord) <--HTTPS/WSS--> Channel API <--polling/WS--> Node.js Gateway (on phone)
                                                                          |
                                                                    AI Provider API (HTTPS)
                                                                          |
                                                                    Android Bridge (localhost:8765)
                                                                          |
                                                                    Android APIs (battery, GPS, SMS, camera, wallet...)

┌──────────────────────────────────────────────────┐
│              Android App (SeekerClaw)             │
│                                                    │
│  UI Activity (Compose)  <-->  Foreground Service   │
│   - Dashboard                  - Node.js Runtime   │
│   - Setup                        - OpenClaw Gateway │
│   - Logs                         - AI Agent         │
│   - Settings                     - 64 Tools         │
│                                  - SQL.js DB        │
│  Boot Receiver ──> Auto-start                      │
│  Watchdog ──> 30s health check                     │
│  Android Bridge (port 8765)                        │
│  Node Control Server (port 8766)                   │
└──────────────────────────────────────────────────┘
```

## Limitations & Known Issues

- **Node 18 only** — nodejs-mobile doesn't support Node 22+, so `node:sqlite` is unavailable (using SQL.js WASM instead)
- **No vector embeddings** — Semantic memory search not possible yet (keyword search only)
- **OEM battery killers** — Xiaomi MIUI, Samsung OneUI may aggressively kill the background service; Seeker's stock Android avoids this
- **No browser/screen/canvas skills** — Can't be ported from OpenClaw (requires desktop environment)
- **Ephemeral context** — Conversation history is held in memory and resets on Node.js restart (mitigated by session summaries, and by on-disk checkpoints of an interrupted task — its last 8 messages, kept up to 7 days — which resume automatically after a restart if under 5 minutes old, otherwise via `/resume`)
- **Two channels** — Telegram and Discord supported; WhatsApp and others not yet implemented
- **SMS and calls are drafts** — in both editions the agent puts a draft in the notifications; the user taps it and presses Send or Dial. Agent actions that open a screen (camera, app launch, main-wallet signing, adding a contact) need SeekerClaw in front, and otherwise ask the user to open it first (BAT-1409)
- **js_eval is a guardrail, not an isolation boundary** — it runs in Node's `vm` module, which is not a security boundary. The workspace, module, socket and port guards hold for code that stays inside it; full isolation of `js_eval` is planned (BAT-1409 Phase 2)
- **Burner orders after a spending-record reset** — a limit or DCA order the burner placed can't be cancelled until 00:00 UTC, and only once the SOL per-transaction cap is set again; for a Trigger V2 order the USDC one works too (BAT-1775)
- **Recurring DCA with a burner wallet** — while a burner is set up, a new DCA order paid in USDC or SOL can't complete: it is built for the burner's address but signed by the main wallet (BAT-1585)
- **No light theme** — Dark only (DarkOps single theme)
- **A declined request stays in the conversation** — after a refusal the request is kept in history, so the next turn may be declined again; `/new` starts fresh (BAT-1705). There is no automatic switch to another model on a refusal

## Stats

| Metric | Count |
|--------|-------|
| Total commits | 888 |
| PRs merged | 392 (of 436 opened) |
| AI Providers | 5 (Claude, OpenAI, OpenRouter, xAI/Grok, Custom) |
| Tools | 64 built-in on Telegram, 60 on Discord (18 Solana/Jupiter, 13 Android bridge, 6 memory, 6 file, 5 cron, 4 telegram [Telegram channel only], 3 system, 2 web, 2 skill, 2 wallet [wallet_status, wallet_set_caps], 1 session, 1 env, 1 agent_pay [x402]) + MCP dynamic |
| Skills | 22 bundled (incl. paysh-catalog + burner-wallet); user-installed skills live on the device and are not counted |
| Paysh-catalog entries | 44 across 10 services (OPT-IN only; 63 unsupported with structured "why not" reasons) |
| Android Bridge endpoints | 43 (34 core routes in `AndroidBridge.kt` incl. `/ping`, plus 9 burner-wallet and Jupiter order-ownership routes in `BurnerBridgeEndpoints.kt`) |
| Telegram commands | 17 (`/start` + 16 `/`-menu commands; aliases `/commands` → `/help` and `/skills` → `/skill` not counted) |
| Channels | 2 (Telegram + Discord) |
| Lines of JS | ~47,400 (99 agent source files: 48 top-level modules incl. main.js / message-handler.js / ai.js, tools/ [13 tool modules + index + 4 shell/send helpers], providers/ [5 adapters + index], wallet/, payment/, confirmation/, jupiter/, caps/; excludes node_modules, vendored sql-wasm.js + markdown-it, and tests) |
| Lines of Kotlin | ~48,600 (124 files in app/src/main/java; excludes ~27,600 lines of unit tests) |
| SQL.js tables | 5 (api_request_log, chunks, files, meta, sessions) |
| Themes | 1 (DarkOps only) |

## Links

- **GitHub:** https://github.com/sepivip/SeekerClaw
- **Website:** https://seekerclaw.xyz/
- **Google Play:** https://play.google.com/store/apps/details?id=com.seekerclaw.app
- **Solana dApp Store:** `solanadappstore://details?id=com.seekerclaw.app` (deep link, opens in the dApp Store app)
- **Direct APK:** https://github.com/sepivip/SeekerClaw/releases/latest
- **X/Twitter:** https://x.com/SeekerClaw
- **Telegram:** https://t.me/seekerclaw

## Website Sync

> **`docs/internal/WEBSITE.md`** is the staging area for website content updates.
> It contains curated, accurate content with editorial review comments.
> Good-morning skill keeps it in sync with PROJECT.md.
>
> **Workflow:** PROJECT.md (source of truth) → `docs/internal/WEBSITE.md` (curated staging) → `config.js` + `index.html` (live website)

### Pending Deployment (docs/internal/WEBSITE.md → config.js)

| WEBSITE.md Content | config.js Status | Action |
|-------------------|-----------------|--------|
| Stats: see WEBSITE.md → Stats | Shows 200,000+ Seeker devices, 56+ tools, 35+ skills, 24/7 | Update config.js stats[] |
| Roadmap: 29 shipped items | Shipped column has 17 items (still "56 built-in tools", "35 skills", "Multi-provider support (Claude + OpenAI)"); Future column still lists Discord, which has shipped | Update roadmap.columns[] |
| Feature cards: updated descriptions | Six cards; AI card still reads "Claude Opus, GPT-5, Sonnet, 100+ models via OpenRouter" (no xAI Grok); skills card says "35+ skills" (WEBSITE.md: 37) | Update features.items[] + index.html |

## Changelog

| Date | Feature | PR |
|------|---------|-----|
| 2026-12-25 | **Release: v2.5.0** — new models and tighter controls: Opus 5.6 (new Anthropic default), Sonnet 5.6, Fable 5.2 and GPT-6.3 Astra join the picker, and a saved model is never moved by an update (BAT-1786); only the owner's own reply answers a confirmation, and Discord alerts go only to the owner's DM (BAT-1784); every payment the burner signs counts toward its daily cap, and a burner problem stops the payment instead of switching wallets (BAT-1735); burner caps saved by an older version on a phone with no burner key no longer count as a damaged burner (BAT-1790); the agent's self-knowledge matches the app (SAB-AUDIT-v61, full). | #476–#492 |
| 2026-12-24 | Fix: **an old burner record without a key no longer stops payments** (BAT-1790) — version 2.4.0 and older could save burner caps on a phone with no burner key. The new spending record check read that as a damaged burner and refused every swap, send, limit order and DCA. Such a record now counts as no burner, so these go to the main wallet with its usual confirmation. This applies only to a record in the exact old format whose key is confirmed absent; anything else still stops. Importing a key over it starts with all caps at 0 and keeps the day's total and open holds. A burner key that is there but can't be read shows "Burner status unavailable" instead of the setup screen. SAB-AUDIT-v62 (delta). | #492 |
| 2026-12-24 | Fix: **every signed burner spend counts toward the daily cap** (BAT-1735) — the amount counts from the moment the burner signs, so a lost confirmation, a timeout or an app restart can no longer hide a spend; an expired signed hold is counted once. The spending record is one locked transaction across the app's two processes, and an unreadable record or an unfinished wipe or import stops burner spending with a repair step instead of moving the spend to the main wallet. The UTC day only rolls forward, so setting the clock back no longer clears the total. A burner swap is retried only on Jupiter's confirmed slippage failure, and a burner swap to SOL is refused when its network fees pass 10% of the guaranteed output or 0.01 SOL. Confirmations for main-wallet sends, limit orders and DCA orders name the main wallet; a swap from a token other than SOL or USDC stays unlabeled, because either wallet may sign it. SAB-AUDIT-v57 and v58 (deltas). | #477, #479, #487 |
| 2026-12-23 | Feat: **Opus 5.6, Sonnet 5.6, Fable 5.2 and GPT-6.3 Astra in the model picker** (BAT-1786) — Opus 5.6 is the default for new Claude setups; GPT-6.2 Sol stays the OpenAI default. Fable 5, Opus 5, Sonnet 5 and GPT-6 Astra leave the picker (latest plus one previous per line). A saved model is never moved by an update, and one that left the picker keeps working, without Extended Thinking, until the provider or sign-in method changes. Opus 5.6 and the Fable models need 30-day data retention at Anthropic. Without it the user sees Anthropic's 400 error, and the agent's troubleshooting guide names Opus 5.5 and Sonnet 5.6 as the way out. Photo descriptions on Claude get 1,024 more output tokens, because the model's thinking could use up the limit and leave them empty or cut off. SAB-AUDIT-v60 (delta). | #483 |
| 2026-12-21 | Fix: **only the owner answers a confirmation; Discord proactive messages reach only the owner's DM** (BAT-1784) — a pending confirmation is answered only by the owner's own plain-text YES, NO, `/approve` or `/deny`: in a group chat, replies from other members (and anonymous or channel posts) no longer count or trigger the reminder; a command addressed to another bot (`/approve@otherbot`), a forwarded message, and a command sent with a photo or caption no longer answer one; and the `/approve` and `/deny` commands never answer a request they were not sent for. The confirmation message now says so ("Only the owner can confirm…"), as does the agent's own description of confirmations. On Discord the owner's DM channel is learned only from the owner (the startup open is checked, logged with its status and retried when the connection returns), so heartbeat alerts, reminders and scheduled-task results go only to the owner, and are skipped (a reminder is recorded as failed) while no owner chat is known. | #480 |
| 2026-11-27 | **Release: v2.4.0** — a security release with model updates: texts and calls become notification drafts the user sends (SMS/phone permissions removed), files, `js_eval` and shell commands stay inside the workspace, the app's internal ports are closed to agent code, and start-up verifies the agent bundle (BAT-1409); GPT-6.2 Sol and Opus 5.5 are the new OpenAI and Anthropic defaults, with ChatGPT sign-in moved off models it no longer serves (BAT-1661); the ChatGPT sign-in has its own token store (BAT-1157); Claude replays only current-turn reasoning and checks request size before sending (BAT-1664); a declined request always gets a reply (BAT-1705); a full disk can no longer erase agent memory (BAT-1734); the dashboard shows a stopped agent as Offline (BAT-1724); the agent reports how it is really connected (BAT-1728) and its self-knowledge matches the app (BAT-1727, SAB-AUDIT-v55 full + v56); live-test credentials come from 1Password (BAT-1714). | #459, #462, #463, #465, #466, #467, #468, #470, #471, #472, #473, #474 |
| 2026-09-10 | **Release: v2.3.1** — packaging release with no functional changes from 2.3.0: version raised to 2.3.1 (version code 25) so the Google Play and Solana dApp Store builds carry the same version and version code. Provider setups, agent memory and settings are unchanged. | direct |
| 2026-09-07 | **Release: v2.3.0** — four new models and newer defaults, plus fixes to things the app was quietly getting wrong about itself: Opus 5 (new Anthropic default) + Fable 5.1 (BAT-1315), Grok 4.6 (new xAI default, BAT-1316) and opt-in GPT-6 Astra, with the picker trimmed to the newest two per family (an already-selected older model keeps working); one SMS/call confirmation instead of two (BAT-1306), a `/version` that reports the running build (BAT-1309), build details that always match the running build (BAT-1293), a turn rejected for malformed reasoning no longer loops on its own saved progress (BAT-1290), the user's instruction kept on long tasks (BAT-1186), interrupted tasks resume the right goal (BAT-1283), Android 16 target (BAT-1187), UX polish pass + message text stripped from shared logs (BAT-1247), and the Google Play bundle verified before release (BAT-1308). | #446, #448, #449, #450, #452, #453, #457, #458 |
| 2026-09-07 | Feat: **GPT-6 Astra in the OpenAI model picker** (BAT-1315 follow-up) — the generation above the GPT-5.6 family, verified live on both auth paths (API key on `/v1/responses`, ChatGPT sign-in on the Codex endpoint), so it joins the shared model list with no per-auth override. It heads the picker as the most capable option but is deliberately **not** the default: at $10 / $50 per MTok it costs 2.5× GPT-5.6 Sol ($4 / $20), which stays the default, so switching is an explicit opt-in. On-device context cap 200K, same as the rest of the OpenAI line. | #458 |
| 2026-09-07 | Fix + Feat: **audit fixes + model registry refresh** (BAT-1306/1307/1308/1309/1310, BAT-1315, BAT-1316) — SMS / call tool descriptions no longer tell the model to ask for confirmation on top of the runtime gate, so the user gets one prompt, not two; the token-security hint now states when to run it (before a swap or transfer involving a mint not yet verified this session) instead of a bare ALWAYS (BAT-1306). paysh-catalog system-prompt block cut by more than half (2,452 → 1,164 characters per turn), opt-in keywords and the no-autonomous-`agent_pay` rule unchanged (BAT-1307). Build-provenance gate now also verifies the Google Play AAB (rejects + deletes on mismatch) and fails closed when there is nothing to verify (BAT-1308). One Node-side `APP_VERSION`, read from the installed package, now feeds `/version`, the MCP `clientInfo` and the xAI User-Agent (BAT-1309); the session log banner records `dirty=true/false/?` (BAT-1310). Models: Opus 5 (new Anthropic default) + Fable 5.1 added, Opus 4.7 / 4.6 leave the picker under a latest + one-previous rule; Grok 4.6 becomes the xAI default and Grok 4.3 leaves the picker (BAT-1315, BAT-1316). Models dropped from the picker keep working for users who already selected them; defaults pinned by `ModelRegistryDefaultsTest`, and CI now runs the JVM unit tests. Device-verified. | #457 (combines #454, #455, #456) |
| 2026-09-02 | Fix: **build identity is read at runtime, so it cannot go stale** (BAT-1293) — `BuildConfig.GIT_SHA` was a compile-time constant inlined into each reader, so after an incremental build the app could show the previous build's commit while running current code (a clean build hid it). Nothing reads build identity from a compile-time constant any more: a per-variant Gradle task writes `assets/build-metadata.json` at execution time (commit, dirty flag, branch, engine versions, bundle digest), and version name/code come from the installed package via `PackageManager` — feeding System, Settings, the Dashboard gateway label, the agent's PLATFORM.md and the xAI sign-in User-Agent. `verifyBuildProvenance` gates install: it reads the metadata out of the packaged APK, checks the commit against git state and the versions against the merged manifest, and deletes a mismatching artifact; release builds refuse a dirty tree. Each version value is now defined once in `build.gradle.kts`, held there by a CI source guard (`build-identity-invariant.test.js`). | #453 |
| 2026-09-02 | Fix: **reasoning-400 recovery now repairs the saved checkpoint** (BAT-1290) — the on-disk half of the 3-step quarantine recovery looked in `<workDir>/task-store`, a directory nothing creates, while checkpoints live in `<workDir>/tasks`, so it never ran; on a `/resume` whose first call hit the 400, the poisoned slice stayed on disk and auto-resume reloaded it into the identical 400. The checkpoint directory is now injected rather than derived, every attempt returns a structured outcome (repaired / quarantined / absent / rejected / failed / unchanged / skipped), a repaired checkpoint is published only after its poisoned `.bak` is removed, and a resumed checkpoint that cannot be repaired is moved aside so it cannot be reloaded. New 22-case durability suite; the two existing reasoning-recovery suites, previously skipped, now run in CI. | #452 |
| 2026-08-31 | Fix: **interrupted tasks resume with the right goal** (BAT-1283) — auto-resume derived the "original request" by scanning history forward, returning the OLDEST retained user message rather than the interrupted task's own; that value was injected as an authoritative system directive. Goal is now resolved with explicit precedence and a provenance marker, read sites fail closed on anything untrusted, and a goal mangled by secret redaction can never be replayed — including via a checkpoint written by an older build. 62 test cases (the suites' own counters), 8/8 mutation guards, device-verified 3/3. | #450 |
| 2026-08-30 | Feat: **UX polish pass** (BAT-1247) — 42 interface-audit findings across Compose UI **and** the Node logging path (new `log-safe.js` plus `ai.js`/`cron.js`/`main.js`/`mcp-client.js`/`message-handler.js`/`tools/system.js`): shared primitives (one section-header style, one search field, one empty state, one uptime formatter), status indicators with a visible status word rather than color alone, plus a log-share sanitizer that replaces message bodies with a length marker while preserving timestamp/level/source. | #449 |
| 2026-08-29 | Build: **target Android 16 (API 36)** (BAT-1187) — required by Google Play for updates from 31 Aug 2026. Zero dependency changes; the deferring comment had the dependency arrow backwards (androidx.core 1.17 requires compileSdk 36, not the reverse). Also pins `ndkVersion` and 16 KB-aligns our JNI shim via explicit linker flags. `libnode.so` remains out of scope — that is the separate Feb 2027 gate. | #448 |
| 2026-08-28 | Fix: **preserve the turn anchor against history trim** (BAT-1186 Stage 1) — on a long single turn the role-blind `MAX_HISTORY` front-trim could evict the current user instruction, so the model received a payload with no user turn and confabulated or abandoned the task mid-way. Reproduced on device on two providers. Non-anchor history is now capped and the in-flight anchor exempted, group-atomically so no tool pair is orphaned. | #446 |
| 2026-07-11 | Feat: **xAI "Sign in with Grok" OAuth provider** (BAT-1124) — 4th first-class provider alongside Claude / OpenAI / OpenRouter (+ Custom). `api.x.ai/v1/chat/completions` for both API-key and OAuth (PKCE; SuperGrok / X subscription token); Grok 4.5 (default) + Grok 4.3, OpenAI-style `reasoning_effort`, full tool + vision parity. Plus exact-agent-copy OpenAI live-model test harness (BAT-1144). SAB-AUDIT-v43. | #434, #437 |
| 2026-07-20 | **Release: v2.2.0** — sign in with your Grok subscription, the newest OpenAI models, and a security & logging hardening pass: xAI Grok as a full provider with subscription OAuth + restart-durable token refresh (BAT-1124, BAT-1155), the GPT-5.6 family with Sol as the OpenAI default (BAT-1151), timestamped + bounded diagnostic logs with Kotlin-side secret redaction (BAT-1161), truthful xAI error messages (BAT-1172), and the `web_fetch` / `agent_settings` hardening wave (BAT-1086/1087/1088). | #434, #442, #445, #433 |
| 2026-07-08 | Fix: content-filter deadlock — auto-generated heartbeat / recent-activity notes could contain a phrase Anthropic's content filter rejects, blocking all replies on a Pro/Max (setup_token) sign-in until the note aged out. Notes no longer generated, legacy ones filtered out, + one automatic retry without recent-activity context; cc_version → 2.1.195 (BAT-1130, BAT-1123). | #435 |
| 2026-07-06 | Security: `web_fetch` drops caller-supplied headers + blocks 307/308 body forwarding on cross-origin redirects (BAT-1086); `agent_settings.json` API keys masked before reaching the model, `js_eval`/`shell_exec` blocked for that file (BAT-1087); `web_fetch` SSRF guard blocks private/loopback/link-local across all IPv4/IPv6 encodings, same guard applied to the file-download path (BAT-1088). | #433 |
| 2026-07-03 | **Release: v2.1.1** — reasoning & message-delivery hotfix for current Claude models: reasoning (thinking-block signature) carried across tool turns + adaptive thinking on a personal API key (BAT-1033), interim / pre-tool assistant text now delivered, not just the final reply (BAT-1109). | #431, #432 |
| 2026-07-01 | Feat: Claude **Sonnet 5** added to the model registry (#426); self-awareness door — the agent can change its own model mid-session (BAT-1083, #427). | #426, #427 |
| 2026-06-30 | **Release: v2.1.0** — autonomous on-chain trading from the burner wallet: swaps + SOL/SPL sends (`solana_send_token`, BAT-1036), convert held tokens → USDC/SOL with no oracle (BAT-1057), Token-2022-aware ATA + `solana_balance` visibility (BAT-1038/1055), auto-re-quote/retry on transient slippage (BAT-1061/1062), single-confirmation fund-tool model + fail-closed burner routing (BAT-1066/1067), two-pass per-account loss invariant (BAT-1027); Telegram Rich Messages (Bot API 10.1, BAT-1050); bridge-token UUID hardening (BAT-1071). All burner actions bounded by per-tx + daily caps. SAB-AUDIT-v40. | #404–#425 |
| 2026-06-09 | Fix: custom model silently reverted by config reconcile — equality gate trusts UI-saved values; UI/agent split-brain + restart-revert resolved. Feat: add Fable 5 + Opus 4.8 (new Anthropic default); Opus 4.6 retained (registry drives Extended Thinking) (BAT-1032). | #403 |
| 2026-05-31 | Docs (BAT-990): README + PROJECT.md v2 sync — rewrite intro to lead with v2 thesis (autonomous USDC payments + hackathon win), add Autonomous Payments section, new x402 features row, rename to Solana Wallets, expand Live Settings, fix Extended Thinking model list, add Graceful Stop row, bundled-skills note, burner-wallet safety bullet. Tool count reconciled to 63 across 13 modules; bundled skills 22. Burner wording paste/import-only per BAT-936. | direct |
| 2026-05-30 | Docs: add Solana Mobile Hackathon Winner badge + Award section in README; add Compose / Node.js / MCP badges | direct |
| 2026-05-29 | Chore (tests): Jupiter Trigger V2 contract-probe + refund dev tools (BAT-697) — dev-only, not bundled in app | direct |
| 2026-05-19 | **Release: v2.0.0** — Burner wallet (BAT-582), `agent_pay` x402 client (BAT-664), paysh-catalog OPT-IN (BAT-704) with 44 endpoints across 10 services, v2 schema (BAT-761), Tier 1 catalog expansion (BAT-705/706/766/768/769), doc body-shape fixes from openapi (#382/#383), SAB-AUDIT-v27 with 3 new DIAGNOSTICS entries for the paysh-catalog failure classes + the release-prep wave (#384). Promoted from `v2.0.0-rc1` (2026-05-18) after device-test smoke pass. | #364, #366–#371, #377–#384 |
| 2026-05-18 | Docs: SAB-AUDIT-v27 — paysh-catalog DIAGNOSTICS gap (doc-vs-gateway divergence, OPT-IN regression, cost discrepancy) + multi-call composition transparency hint in Wallets door + memory_save/daily_note secrets-warning. | #384 |
| 2026-05-18 | Fix: rentcast query params from openapi (#383). Cross-service audit follow-up to #382 — fixes invented `city`/`state`/`bedrooms` on `/markets`, invented `id` query on `/properties`, invented `priceMin`/`priceMax` on `/listings/*`. | #383 |
| 2026-05-18 | Fix: stablecrypto body shapes from openapi (#382). Test 2 burned $0.02 on HTTP 400 retries before the fix — body shapes were inferred from CoinGecko public REST docs (strings) but the gateway openapi declares arrays. Six blocking shape bugs + six optional-param completions. | #382 |
| 2026-05-18 | Feat: BAT-768 + BAT-766 Tier 1 catalog expansion (11→44 entries). Stablecrypto market-data (21 endpoints across CoinGecko + DefiLlama), Tripadvisor (5), Rentcast (5), Crushrewards (4), Reducto (2), Wolfram (v2-query), plus singletons. Service-grouping reply hint in SKILL.md body. | #381 |
| 2026-05-18 | Feat: BAT-769 Tier 1c perplexity catalog entries (search + agent). Sanitize hardening for transport-noise headers (report-to / nel / rndr-id / x-render-origin-server). | #380 |
| 2026-05-18 | Feat: BAT-761 paysh-catalog v2 schema + maintenance tooling. Per-endpoint entries with upstream_ref + verification metadata, `audit_pending[]` with `deferred_to`, six unsupported-reason buckets, probe-catalog --audit/--drift/--status/--refresh modes, v1→v2 migration script. | #379 |
| 2026-05-16 | Feat: BAT-705 Textbelt SMS + BAT-706 full-catalog audit crawler. 384 parseable Solana-USDC endpoints discovered across 19 services. | #378 |
| 2026-05-15 | Feat: BAT-704 paysh-catalog is opt-in. Explicit pay/x402 keywords only; prevents agent autonomously paying for trivia. | #377 |
| 2026-05-12 | Docs: SAB-AUDIT-v26 — BAT-664 agent_pay POST + body shipped without SAB; surfaced via device test. Cap-vs-max_usdc semantic clarified; new DIAGNOSTICS entries for invalid-schema kill and POST-only burner_not_configured false positive. | direct |
| 2026-05-04 | Release: v1.10.0 — Env Vars, Extended Thinking on every provider, /model + /provider Telegram switches, live cross-process Settings, Activity Heatmap, BAT-525 graceful Stop. | #359, #360, #361 |
| 2026-05-02 | Docs: SAB-AUDIT-v24 — BAT-525 + BAT-504 + MAX_STEPS post-merge gap fix. | #357 |
| 2026-05-02 | Fix: Flush Node state before user-initiated Stop (BAT-525). Bounded shutdown handshake over loopback persists pending session summaries + dirty SQL.js writes within ~1.5s before `killProcess()`. | #349 |
| 2026-05-02 | Feat: Cross-provider reasoning hotfix (BAT-558, BAT-559). `/think` echo override fix + provider label cleanup across dashboard pills, Settings, and `displayNameForProvider`. | #356 |
| 2026-05-01 | Feat: Reasoning content preservation across all 4 providers (BAT-549). Anthropic/OpenAI/OpenRouter/Custom. Extended thinking now survives tool calls + `/resume`. New `/think` Telegram command, Settings → Reasoning section, adaptive 3-step quarantine recovery, `reasoningSupport` tri-state, centralized log redaction. Headline fix: DeepSeek V4-via-Custom `/resume` 400 loop. | #354 |
| 2026-05-01 | Feat: Migrate searchProvider + agentName to CrossProcessStore (BAT-515). Provider switch + agent name edit live across processes — no restart. Atomic dual-write with full rollback. | #355 |
| 2026-04-30 | Feat: Single shared `model-registry.json` (BAT-517). One source of truth for the model picker; new models slot in by editing one file. | #353 |
| 2026-04-29 | Feat: Migrate MCP server config to CrossProcessStore (BAT-514). Settings → MCP Servers writes propagate live; backed by per-boot bridge-token loopback control. | #352 |
| 2026-04-29 | Feat: Migrate runtime config (provider/authType/model) to CrossProcessStore (BAT-513). | #351 |
| 2026-04-29 | Feat: Generic `CrossProcessStore<T>` abstraction (BAT-512). Foundation for all live cross-process state. | #350 |
| 2026-04-28 | Perf: Per-chat idle-summary timers replace global 60s sweep (BAT-524). | #348 |
| 2026-04-28 | Perf: Dirty-flag + debounced DB autosave (BAT-523). Idle agent now produces zero database writes. | #347 |
| 2026-04-28 | Perf: Derive uptime locally instead of writing it every second (BAT-522). Eliminates 1 disk write/second 24/7. | #346 |
| 2026-04-28 | Perf: FileObserver replaces 1s/500ms polling loops (BAT-518 phase 1). Battery-positive on Seeker. | #343 |
| 2026-04-27 | Refactor: Rename `OpenClawService` → `SeekerClawService` (BAT-509). | #341 |
| 2026-04-27 | Feat: `/model` and `/provider` Telegram commands (BAT-504). Switch model or provider live from chat; survives restart via `runtime_state.json` overlay. Includes 2 related bugfixes. | #339 |
| 2026-04-24 | Feat: Add GPT-5.5 to OpenAI model picker, drop GPT-5.2. | #338 |
| 2026-04-24 | Feat: User-configurable max tool uses per turn (default raised 25 → 35). Settings → Agent → Max tool uses per turn. | #337 |
| 2026-04-22 | Feat: `scripts/pre-push-check.sh` — local Kotlin compile gate (BAT-502). Catches missing imports + type errors in ~5–10s before CI burns 4 minutes. | #336 |
| 2026-04-22 | Feat: Self-Awareness Checklist in PR template — SAB pre-merge gate (BAT-503). | #335 |
| 2026-04-21 | Docs: SAB-AUDIT-v23 — heatmap (BAT-500) post-merge gap fix. | direct |
| 2026-04-21 | Feat: Message Activity Heatmap on System screen — 26-week heatmap of daily `api_request_log` counts; up to 13 months of data. Agent door for "show me my activity" questions. | #304 |
| 2026-04-21 | Feat: Add Claude Opus 4.7 + bump cc_version masquerade to 2.1.116 (BAT-498). Opus 4.7 becomes Anthropic default. Drop Sonnet 4.5 from dropdown/docs. | #334 |
| 2026-04-17 | Feat: Env Vars — user-managed env var store (BAT-495). Feeds `process.env` + unlocks skill `requires.env` gates. New `env_list` tool (names only). Paste-`.env` bulk import. Skills screen inverse surfacing. | #332 |
| 2026-04-15 | Fix: Settings defaults to OpenAI+OAuth + redesigned OAuth callback page (BAT-495) | #330 |
| 2026-04-14 | Fix: foreground service keeps network alive during OAuth on Pixel 7 (BAT-494) | #328–329 |
| 2026-04-14 | Fix: OAuth callback server survives Activity destruction on Pixel 7 (BAT-493) | #327 |
| 2026-04-13 | Fix: rename silent-reply sentinel to `[[SILENT_REPLY]]` + V8-safe ASCII boundaries (BAT-491/492) | #324, #326 |
| 2026-04-13 | Fix: OpenAI OAuth on Pixel 7 + fresh-install default (BAT-489) | #323 |
| 2026-04-11 | Feat: OpenClaw parity port v2026.4.10 | #322 |
| 2026-04-10 | Fix: graceful search fallback when no provider API key configured | #321 |
| 2026-04-09 | Feat: Onboarding redesign + design system | #320 |
| 2026-04-08 | Feat: OpenAI Codex OAuth — ChatGPT subscription auth (BAT-485); fix(BAT-486): SSE parser resolve output_index via item_id | #316, #319 |
| 2026-04-07 | Refactor: Settings layout — move Quick Setup, extract McpConfigScreen | #313 |
| 2026-04-04 | Chore: bump v1.8.1 (code 16) + changelog | direct |
| 2026-04-04 | Fix: Google Play SMS — replace SEND_SMS with intent handoff, no permission required (BAT-484) | #312 |
| 2026-04-03 | Docs: SAB-AUDIT-v18 — first v3 audit | direct |
| 2026-04-03 | Docs: SAB v3 design spec | direct |
| 2026-04-03 | Docs: SAB-AUDIT-v17 — Discord channel door, diagnostics, channel-aware architecture | direct |
| 2026-04-02 | Feat: Discord channel support — Gateway v10 WebSocket, channel abstraction layer, vendored ws@8.18.0 (BAT-483) | #310 |
| 2026-03-31 | Docs: SAB-AUDIT-v16 — custom provider door, diagnostics, stats update | direct |
| 2026-03-30 | Feat: Custom AI Provider — connect any OpenAI-compatible gateway (BAT-482) | #309 |
| 2026-03-30 | Refactor: shared UI components — CardSurface, InfoRow, Scaffold, Switch (Phases B1/B2/C) | #306-308 |
| 2026-03-29 | Feat: Repetition detector in telegram.js | #300 |
| 2026-03-28 | Feat: main.js split — main.js + message-handler.js, claude.js renamed to ai.js | #303 |
| 2026-03-27 | Feat: Git SHA + build date in debug builds | direct |
| 2026-03-25 | Feat: Quick Actions — /quick command with inline keyboard (#279) | #295 |
| 2026-03-25 | Docs: SAB-AUDIT-v15 — search provider door, web search diagnostics, tool count | direct |
| 2026-03-24 | Feat: Search Provider System — remove DDG, add Exa/Tavily/Firecrawl (BAT-481) | #294 |
| 2026-03-24 | Chore: bump OpenClaw parity to 2026.3.24 | direct |
| 2026-03-24 | Docs: parity check 2026-03-25, agent identity flow, Metaplex research | direct |
| 2026-03-23 | Fix: banner spacing — padding(bottom) on root element (BAT-479) | #291 |
| 2026-03-19 | Chore: bump v1.7.0 (code 14) + changelog | direct |
| 2026-03-19 | Fix: System screen Material Design polish — M3 spacing, removed accent bars (BAT-464) | #265–267 |
| 2026-03-19 | Docs: update CLAUDE.md + add SKILL-FORMAT.md | direct |
| 2026-03-18 | Fix: dashboard metrics honesty — relabel Device Memory/Storage, last message, app storage breakdown (BAT-463) | #264 |
| 2026-03-18 | Feat: port OpenClaw cron reliability improvements — zombie detection, missed recovery, atomic writes (BAT-461) | #263 |
| 2026-03-18 | Fix: setup token billing attribution for Sonnet/Opus access (BAT-460) | #262 |
| 2026-03-18 | Fix: settings screen UI polish — merged Preferences+Permissions, collapsible state preserved (BAT-459) | #261 |
| 2026-03-17 | Docs: SAB-AUDIT-v13 — OpenRouter provider door, playbook fix | direct |
| 2026-03-17 | Feat: OpenRouter provider — JS adapter + streaming parser, Kotlin UI (BAT-447, inspired by [@DyorAlex](https://github.com/DyorAlex)) | #260 |
| 2026-03-14 | Feat: context token estimation + adaptive trimming (BAT-449) | #259 |
| 2026-03-14 | Fix: empty system prompt block breaks session summary + vision (BAT-448) | #258 |
| 2026-03-13 | Feat: Telegram Bot API 9.4 button styling — destructive/primary colors (BAT-439) | #257 |
| 2026-03-12 | Feat: analytics opt-out toggle in Settings | direct |
| 2026-03-12 | Security: JSON injection fix + bridge rate limiting | #255 |
| 2026-03-10 | Chore: bump v1.6.0 (code 12) + v1.6.1 (code 13) | direct |
| 2026-03-09 | Docs: SAB-AUDIT-v12 — first v2 audit, 3 gaps fixed (BAT-360) | direct |
| 2026-03-09 | Feat: OpenClaw 2026.3.8 parity — 4 ports (BAT-359) | #253 |
| 2026-03-05 | Feat: multi-provider architecture — Claude/OpenAI adapter pattern, OpenAI Responses API streaming, provider-agnostic DB logging, credential hygiene (BAT-315) | #241 |
| 2026-03-04 | Fix: secrets hardening — 7 surgical security fixes (task-store atomic writes, security.js audit trail, secrets blocklist expansion) | #223 (BAT-305) |
| 2026-03-04 | Fix: teach agent to trust [Skill just installed.] context prefix | direct |
| 2026-03-04 | Docs: SAB-AUDIT-v9 report | direct |
| 2026-03-03 | Chore: bump version to 1.4.3 (code 9) | direct |
| 2026-03-03 | Docs: SAB-AUDIT-v8 — enrich restart flushing door, strengthen 3-part test | direct |
| 2026-03-03 | Fix: NO_REPLY bold-markdown stripping + OpenClaw 2026.3.1 sync | direct |
| 2026-03-02 | Feat: notify owner of missed messages on service restart | #221 |
| 2026-03-02 | Feat: skill export/import, images, labels & hardening — ZIP/md export, import with protection, Coil images, Added/Default grouping | #220 |
| 2026-03-01 | Docs: update README setup instructions to mention QR generator | direct |
| 2026-03-01 | Chore: bump versionCode to 8 for dApp Store resubmission | direct |
| 2026-02-28 | Docs: SAB-AUDIT-v7 — fix stale MCP rate limits in DIAGNOSTICS.md | direct |
| 2026-02-28 | Fix: replace regex markdown parser with markdown-it for Telegram formatting (BAT-291) | #199 |
| 2026-02-28 | Chore: bump version to 1.4.2 (code 7) | direct |
| 2026-02-28 | Docs: bump OpenClaw parity to 2026.2.28, add tool-first guidance (BAT-280) | #198 |
| 2026-02-28 | Fix: include API error reason in user-facing messages (BAT-289) | #197 |
| 2026-02-28 | Fix: strip HEARTBEAT_OK from heartbeat responses (BAT-279) | #196 |
| 2026-02-27 | Fix: Telegram message formatting — italic/bold nesting, link support, strikethrough, fallback logging | #194 (BAT-278) |
| 2026-02-27 | Fix: OpenClaw parity 2026.2.26 — 5 bug fixes (tool name trim, result normalize, sendChatAction backoff, poll outage alert, BOT_COMMANDS_TOO_MUCH) | #193 (BAT-277) |
| 2026-02-27 | Chore: add Ko-fi funding option | direct |
| 2026-02-26 | Feat: add Google Play AAB build with product flavors (full/foss) | direct |
| 2026-02-26 | Docs: add safety disclaimer to README, document product flavors in CLAUDE.md | direct |
| 2026-02-25 | Fix: persist owner ID across restarts — .apply() → .commit() (BAT-270) | #191 |
| 2026-02-25 | Chore: update setup URL from /quick-setup to /setup | #190 |
| 2026-02-25 | Fix: set MWA blockchain to Solana.Mainnet instead of default Devnet (BAT-269) | #189 |
| 2026-02-25 | Fix: bootstrap ritual stops after 2 questions (BAT-268) | #188 |
| 2026-02-25 | Fix: restore owner ID auto-detect (BAT-267) | #187 |
| 2026-02-25 | Fix: bootstrap ritual not triggering on first run (BAT-266) | #186 |
| 2026-02-25 | Feat: add official SeekerClaw socials to agent identity (BAT-263) | #185 |
| 2026-02-25 | Chore: bump OpenClaw reference to 2026.2.25 | direct |
| 2026-02-25 | Docs: create README.md + screenshots for open-source launch (BAT-265) | #184 |
| 2026-02-25 | Chore: move internal docs to docs/internal/ for open-source prep (BAT-264) | #183 |
| 2026-02-25 | Docs: update PROJECT.md with recent changes and commit count | direct |
| 2026-02-25 | Fix: replace seekerclaw.dev with seekerclaw.xyz everywhere | direct |
| 2026-02-25 | CI: add GOOGLE_SERVICES_JSON secret for Firebase in CI builds | direct |
| 2026-02-25 | Chore: remove unused publishing/, scripts/, web-prototype/ directories | direct |
| 2026-02-25 | CI: fix release workflow signing + changelog extraction, bump v1.4.1 | direct |
| 2026-02-25 | Docs: add SKILL-CREATOR.md spec + update project docs | direct |
| 2026-02-24 | Docs: SAB-AUDIT-v5 report (100% score, 36/36 audit points) | direct |
| 2026-02-24 | Fix: remove stale battery info from PLATFORM.md (BAT-262) | #182 |
| 2026-02-24 | Feat: expand agent capabilities — app launch, screencap, shell tools (BAT-261) | #181 |
| 2026-02-24 | Fix: move camera captures to workspace for Telegram send (BAT-260) | #180 |
| 2026-02-24 | Feat: bump MAX_TOOL_USES 15→25 + add SAB section to WEBSITE.md | direct |
| 2026-02-24 | Feat: SAB-AUDIT-v4 — diagnostic coverage section + DIAGNOSTICS.md | direct |
| 2026-02-24 | Docs: OpenClaw parity 2026.2.23 — 660 commits reviewed, nothing to port | direct |
| 2026-02-23 | Chore: open-source prep — LICENSE, CONTRIBUTING.md, issue/PR templates, CI/release workflows | direct |
| 2026-02-23 | Feat: eliminate API transport timeouts — streaming + payload optimization (BAT-259) | #179 |
| 2026-02-23 | Feat: make Firebase Analytics build-optional for open-source (BAT-258) | #178 |
| 2026-02-23 | Chore: bump MAX_HISTORY 20→35, fix stale system prompt constants | direct |
| 2026-02-23 | Fix: whitelist streaming response fields to prevent _inputJson leak | direct |
| 2026-02-23 | Docs: slim CLAUDE.md from 627→213 lines — quick-reference only | direct |
| 2026-02-22 | Feat: OpenClaw parity 2026.2.22 — status reactions, cron hardening (BAT-256) | #177 |
| 2026-02-22 | Fix: Console logs intermittently empty — thread safety + filter persistence (BAT-257) | #176 |
| 2026-02-22 | Fix: Jupiter audit top-5 fixes — BigInt precision, balance pre-check, confirmation gates (BAT-255) | #175 |
| 2026-02-22 | Feat: P2 reliable multi-turn task execution | #174 |
| 2026-02-21 | Feat: fix silent turn stops on tool budget exhaustion (BAT-161) | #173 |
| 2026-02-21 | Fix: sanitize user-visible timeout errors + 429 retry jitter (BAT-253) | #172 |
| 2026-02-21 | Docs: P1 timeout reliability validation guide (BAT-247) | #171 |
| 2026-02-21 | Feat: harden tool_use/tool_result integrity + sanitizer diagnostics (BAT-246) | #170 |
| 2026-02-21 | Feat: add bounded retry/backoff for Claude API timeout path (BAT-245) | #169 |
| 2026-02-21 | Feat: make API timeout configurable — replace hardcoded 60s (BAT-244) | #168 |
| 2026-02-21 | Feat: add runtime timeout instrumentation with turn-level tracing (BAT-243) | #167 |
| 2026-02-21 | Fix: NetWatch dns probe crash in js_eval sandbox (BAT-241) | #166 |
| 2026-02-21 | Feat: compact TL;DR default for NetWatch reports (BAT-240) | #165 |
| 2026-02-21 | Fix: NetWatch deep-scan — remove banner grab, enforce 8s timeout (BAT-239) | #164 |
| 2026-02-21 | Fix: replace shell_exec ping/curl with js_eval probes in NetWatch (BAT-238) | #163 |
| 2026-02-21 | Feat: polish NetWatch for Android sandbox + Telegram-first UX (BAT-237) | #162 |
| 2026-02-21 | Feat: conversational API key support (BAT-236) | #161 |
| 2026-02-21 | Fix: remove config.json/config.yaml mentions from agent prompt (BAT-235) | #160 |
| 2026-02-21 | Feat: close final SAB gaps — PLATFORM.md door and Telegram polling (BAT-234) | #159 |
| 2026-02-21 | Feat: add self-diagnosis playbook to system prompt (BAT-233) | #158 |
| 2026-02-21 | Feat: add self-knowledge doors and architecture to system prompt (BAT-232) | #156 |
| 2026-02-20 | Feat: enforce skill requirements gating at runtime (BAT-230) | #155 |
| 2026-02-20 | Fix: suppress false trigger warning for YAML frontmatter skills | #154 |
| 2026-02-20 | Feat: add netwatch skill — network monitoring and security audit | #153 |
| 2026-02-20 | Feat: show revoke dialog when tapping granted permission toggles (BAT-223) | #152 |
| 2026-02-20 | Fix: write agent health file immediately on startup (BAT-222) | #151 |
| 2026-02-20 | Fix: rename misleading Heartbeat debug log to [Runtime] (BAT-221) | #150 |
| 2026-02-20 | Fix: prevent duplicate [Health] logs from multi-process polling (BAT-217) | #149 |
| 2026-02-20 | Feat: Telegram slash commands — /help, /status, /skill, /version, /logs, /approve, /deny (BAT-211) | #148 |
| 2026-02-20 | Fix: remove updateHeartbeat() — was overwriting agent HEARTBEAT.md every 5 min (BAT-220) | #147 |
| 2026-02-20 | Fix: owner gate hardening — block service start, reaction comment, WARN log (BAT-219) | #146 |
| 2026-02-20 | Fix: cache hit rate denominator uses total tokens not just non-cached (BAT-218) | #145 |
| 2026-02-20 | Fix: deduplicate health transition logs at startup (BAT-217) | #144 |
| 2026-02-20 | Fix: remove cost metrics from all UI surfaces (BAT-216) | #143 |
| 2026-02-20 | Feat: heartbeat end-to-end — real agent probe + configurable interval (BAT-215) | #142 |
| 2026-02-20 | Polish: settings order, brave hint text, onboarding color (BAT-214) | #141 |
| 2026-02-20 | Feat: skills diagnostics + console filter button fix (BAT-213) | #140 |
| 2026-02-20 | Fix: remove duplicate version field from bundled skill frontmatter (BAT-212) | #139 |
| 2026-02-20 | Feat: Skills tab — installed skills list with search and marketplace teaser (BAT-205) | #138 |
| 2026-02-20 | Fix: skill_install early-return race and YAML triggers not parsed (BAT-210) | #137 |
| 2026-02-20 | Feat: skill_install tool — install skills from URL or Telegram attachment (BAT-209) | #136 |
| 2026-02-19 | Fix: setup token session expiry + rate-limit tracking | #135 |
| 2026-02-19 | Fix (P0): loadSkills import crash, conversation corruption, usage poll spam | #134 |
| 2026-02-19 | Feat: structured log levels — DEBUG/INFO/WARN/ERROR pipeline with per-level routing (BAT-206) | #133 |
| 2026-02-19 | Chore: prune 36 dead exports, fix silent catches, add ARCHITECTURE.md (BAT-205) | #132 |
| 2026-02-19 | Refactor: extract tools.js from main.js (BAT-204) | #131 |
| 2026-02-19 | Refactor: extract claude.js from main.js (BAT-203) | #130 |
| 2026-02-19 | Refactor: extract solana.js from main.js (BAT-201) | #129 |
| 2026-02-19 | Refactor: extract database.js from main.js (BAT-202) | #128 |
| 2026-02-19 | Refactor: extract cron.js from main.js (BAT-200) | #127 |
| 2026-02-19 | Refactor: extract 7 modules from main.js (config, security, bridge, telegram, web, memory, skills) (BAT-193–199) | #120–126 |
| 2026-02-19 | Fix wallet cold-start rejection + expand Jupiter trusted programs | direct |
| 2026-02-19 | Fix OOM crash in LogCollector — tail-only file reading | direct |
| 2026-02-19 | Fix Jupiter API v2 field mismatches + silent response edge cases | direct |
| 2026-02-18 | Inline keyboard buttons for Telegram messaging (BAT-191) | #119 |
| 2026-02-18 | Debug log self-diagnosis + log rotation (BAT-190) | #118 |
| 2026-02-18 | Skill routing blocks + reply tag first-token rule (BAT-189) | #117 |
| 2026-02-18 | Harden memory export/import — allowlist, size cap, auto-backup, path traversal prevention (BAT-188) | #116 |
| 2026-02-18 | Remote MCP server support — Streamable HTTP client, Settings UI, security hardening (BAT-168) | #115 |
| 2026-02-18 | Add Sonnet 4.6 model + refresh settings info texts | direct |
| 2026-02-18 | Keep typing indicator alive during Claude API calls | #114 |
| 2026-02-18 | Align tool status messages with spec (BAT-150) | #113 |
| 2026-02-18 | Remove AD_ID permission merged from dependencies (BAT-166) | #112 |
| 2026-02-18 | Add CalClaw AI calorie tracking skill (BAT-167) | #111 |
| 2026-02-18 | Unify skill seeding from asset files (BAT-165) | #110 |
| 2026-02-18 | Version-aware skill seeding with manifest tracking (BAT-162) | #109 |
| 2026-02-18 | Standardize skill format spec with version field (BAT-164) | #108 |
| 2026-02-18 | skill_read returns dir and files for bundled resources (BAT-163) | #107 |
| 2026-02-18 | Fix word boundary matching for skill triggers (BAT-161) | #106 |
| 2026-02-18 | Rewrite YAML frontmatter parser for full OpenClaw compatibility (BAT-160) | #105 |
| 2026-02-18 | Update agent self-awareness for Jupiter hardening changes | #104 |
| 2026-02-18 | Jupiter API hardening — 7 fixes from official skill audit (BAT-151-157) | #103 |
| 2026-02-18 | Git-track 13 bundled agent skills (BAT-159) | #102 |
| 2026-02-18 | Dismissible banners + deploy button disabled state (BAT-138) | #101 |
| 2026-02-18 | Required field indicators + wallet copy button (BAT-137) | #100 |
| 2026-02-18 | Accessibility — content descriptions, touch targets, animation scale (BAT-136) | #99 |
| 2026-02-18 | Replace hardcoded colors with theme tokens (BAT-135) | #98 |
| 2026-02-17 | Extract settings info texts to centralized SettingsHelpTexts.kt constants | #97 (BAT-139) |
| 2026-02-17 | Agent health dashboard — API error state detection, visual indicators (green/amber/red), error banners | #96 (BAT-134) |
| 2026-02-17 | Fix 6 broken Jupiter tools — correct API fields, MWA signing, BigInt precision, query params | #95 (BAT-113) |
| 2026-02-17 | Wallet & secrets hardening — ALT bypass fix, read blocklist, js_eval sandbox | #94 (BAT-115) |
| 2026-02-17 | Tool confirmation gates — YES/NO for SMS, call, Jupiter orders + rate limiting | #93 (BAT-114) |
| 2026-02-17 | Prompt injection defense — content wrapping, trust policy, pattern detection, skill protection | #92 (BAT-112) |
| 2026-02-17 | Contextual status messages for long-running tool calls (Layer 2 typing indicator) | #91 (BAT-110) |
| 2026-02-17 | Sent message ID tracking + telegram_send tool for reliable deletion | #90 (BAT-111) |
| 2026-02-17 | Full Jupiter API integration — 9 tools (limit orders, DCA, token search/security/holdings) | #89 (BAT-109) |
| 2026-02-17 | Unify Settings screen green colors | #88 (BAT-108) |
| 2026-02-17 | Jupiter API key support in Settings (Wallet section) | #86 (BAT-107) |
| 2026-02-17 | Fix Jupiter quote API endpoints | #84-85 (BAT-106) |
| 2026-02-17 | Companion-tone message templates + TEMPLATES.md | #83 (BAT-105) |
| 2026-02-17 | Context-aware /start message + centralized TEMPLATES.md | #82 (BAT-104) |
| 2026-02-16 | Animations, collapsible sections & layout fixes | #81 (BAT-92) |
| 2026-02-16 | Semantic action colors (green positive, red danger) | #80 (BAT-92) |
| 2026-02-16 | telegram_send_file tool | #79 (BAT-68) |
| 2026-02-16 | Jupiter Ultra API for gasless swaps | #78 (BAT-66) |
| 2026-02-16 | Stable keys for LogsScreen performance | #77 (BAT-100) |
| 2026-02-16 | Auto-generate PLATFORM.md on startup | #76 (BAT-102) |
| 2026-02-15 | Fix emoji rendering (UTF-8 encoding) | #75 (BAT-101) |
| 2026-02-15 | Telegram formatting rules in system prompt | #74 (BAT-97) |
| 2026-02-15 | OAuth/setup token Bearer auth | #73 (BAT-98) |
| 2026-02-15 | DuckDuckGo Lite fallback for web search | #72 (BAT-99) |
| 2026-02-15 | Cache loadConfig to prevent recomposition reads | #69 (BAT-93) |
| 2026-02-15 | Fix isStarting stuck on failure | #70 (BAT-94) |
| 2026-02-14 | Fix info icon touch targets | #68 (BAT-71) |
| 2026-02-14 | Network error indicators on Dashboard | #67 (BAT-85) |
| 2026-02-14 | Haptic feedback on Setup buttons | #66 (BAT-87) |
| 2026-02-14 | Flat .md skill loading fix | #39 (BAT-61) |
| 2026-02-14 | File download race condition fix | #38 (BAT-60) |
| 2026-02-14 | SILENT_REPLY for empty responses | #37 (BAT-60) |
| 2026-02-14 | js_eval tool (in-process JavaScript) | #36 (BAT-59) |
| 2026-02-14 | Auto session summaries (idle/checkpoint/shutdown) | #35 (BAT-57) |
| 2026-02-14 | Remove node/npm/npx from shell_exec | #34 (BAT-58) |
| 2026-02-14 | File delete tool | #30 (BAT-54) |
| 2026-02-14 | Telegram file download + Claude vision | #28 (BAT-53) |
| 2026-02-14 | Sandboxed shell_exec tool | #26 (BAT-50) |
| 2026-02-14 | Bidirectional Telegram reactions | #25 (BAT-41) |
| 2026-02-13 | Web fetch: headers, method, body | #24 (BAT-42) |
| 2026-02-13 | Web fetch: markdown, caching, redirects | #23 (BAT-38) |
| 2026-02-13 | Multi-provider web search | #22 (BAT-37) |
| 2026-02-13 | API analytics + memory index UI | #20 (BAT-32/33) |
| 2026-02-13 | /stats/db-summary bridge endpoint | #19 (BAT-31) |
| 2026-02-13 | 5 missing system prompt sections | #18 (BAT-29) |
| 2026-02-13 | API usage analytics in session_status | #16 (BAT-28) |
| 2026-02-13 | SQL.js ranked memory search | #15 (BAT-27) |
| 2026-02-13 | Memory file indexing into SQL.js | #14 (BAT-26) |
| 2026-02-13 | SQL.js memory tables schema | #13 (BAT-25) |
| 2026-02-12 | Ephemeral session awareness | #12 (BAT-30) |
| 2026-02-12 | Telegram HTML blockquote rendering | #11 (BAT-24) |
| 2026-02-12 | Local timezone for all timestamps | #10 (BAT-23) |
| 2026-02-12 | User-friendly API error messages | #9 (BAT-22) |
| 2026-02-12 | Cron duplicate execution prevention | #8 (BAT-21) |
| 2026-02-12 | Rate-limit-aware throttling | #7 (BAT-18) |
| 2026-02-12 | Retry with exponential backoff | #6 (BAT-17) |
| 2026-02-12 | claudeApiCall wrapper with mutex | #5 (BAT-16) |
| 2026-02-12 | SQL.js database foundation | #4 (BAT-15) |
| 2026-02-12 | Anthropic prompt caching | #3 (BAT-14) |
| 2026-02-12 | Remove duplicate tool descriptions | #2 (BAT-13) |

## Community Contributors

People who shaped SeekerClaw through ideas, feedback, and bug reports — even without code commits.

| Contributor | Contribution | Link |
|-------------|-------------|------|
| [@DyorAlex](https://github.com/DyorAlex) | Proposed OpenRouter support — shipped in v1.7.0 | [Issue](https://github.com/sepivip/SeekerClaw/issues) |
| [@DashLabsDev](https://github.com/DashLabsDev) | Dash Labs — code contributor | GitHub |
| [@LevanIlashvili](https://github.com/LevanIlashvili) | Security audit contributor | GitHub |
| [@Tofu-killer](https://github.com/Tofu-killer) | Proposed and prototyped Custom Provider support — shipped in v1.8.x | [PR #305](https://github.com/sepivip/SeekerClaw/pull/305) |
| [@antcybersec](https://github.com/antcybersec) | Reported the issues behind owner-only confirmations and owner-only Discord alerts (BAT-1784) | [PR #480](https://github.com/sepivip/SeekerClaw/pull/480) |
