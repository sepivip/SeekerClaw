# WEBSITE.md — Website Content

> Last updated: 2026-09-24 | Last deployed: _never_
>
> **Rule:** Every item must earn its screen space. Less is more.
> Before deploying, review the Editorial Notes in each section.
>
> **How to use:** Compare this file with `SeekerClaw_Web/js/config.js` + `index.html`.
> Copy updated content into those files. After deploying, set "Last deployed" date.

---

## Content Strategy

<!-- Review this section every 2 weeks or when major features ship -->

**Target audience:** Solana Seeker phone owners who want more from their device
**Primary hook:** Your phone becomes an autonomous AI agent (24/7, on-device, via Telegram)
**Secondary hooks:** Crypto-native (wallet, swaps, DCA, autonomous USDC payments + on-chain trading), device control, privacy (runs locally)

**Current market trends to leverage:**
- AI agents are mainstream — position as "your personal one"
- On-device AI is trending (Apple Intelligence, Galaxy AI) — we're the crypto version
- Jupiter/Solana ecosystem is active — show DeFi capabilities

**What NOT to lead with:**
- Internal tech details (SQL.js, OpenClaw parity, cron implementation)
- Developer-facing features (MCP servers, shell exec, js_eval)
- Feature counts alone — "64 tools" means nothing without context

---

## Stats (4 values)
<!-- Maps to: config.js → stats[] -->
<!-- Derived from: PROJECT.md → Stats -->

<!-- VERIFY BEFORE PUBLISHING. Every number here is re-derivable; do not copy
     forward. Checked 2026-09-24 at v2.3.1:
       Built-in Tools  64  = assembled TOOLS.length (telegram, no MCP).
                            NEVER a raw grep of input_schema — that
                            overcounts badly (it returned 79).
       PRs Shipped    364  = gh pr list --state merged. Was "437+", which was
                            a PR *number*, not a count — overstated.
       Seeker Devices      = external figure, not ours to verify. -->

| Value | Label | Why this stat? |
|-------|-------|---------------|
| 150,000+ | Seeker Devices | Social proof — large addressable market |
| 64 | Built-in Tools | Shows depth — but consider "60+" for cleaner number |
| 364 | PRs Shipped | Shows velocity — but do users care about PRs? |
| 24/7 | Autonomous Agent | Key differentiator — always on |

<!-- REVIEW: Is "PRs Shipped" the right 3rd stat? Alternatives:
  - "34 Skills" — shows extensibility
  - "16 Integrations" — sounds more user-facing
  - "13 Device Controls" — highlights Android bridge
  Consider what makes a user think "I need this" -->

---

## Hero
<!-- Maps to: config.js → hero -->

- **Tag:** Built for Solana Seeker
- **Title:** The AI Agent Layer / for Solana Seeker
- **Description:** SeekerClaw turns your Seeker phone into an autonomous AI agent. Monitor your wallet, trade on Jupiter, get Telegram alerts, control your device — all running 24/7 on your phone.
- **CTA Primary:** Get on dApp Store
- **CTA Secondary:** Quick Setup

<!-- REVIEW 2026-09-24: Google Play is live alongside the Solana dApp Store (see Roadmap → Distribution),
   but the primary CTA names only the dApp Store. Consider a badge for each store, or a neutral
   "Get the app" CTA that offers both. -->

<!-- REVIEW: "AI Agent Layer" — is this clear to non-technical users?
   Alternatives: "Your Phone's AI Brain", "Always-On AI Assistant" -->

---

## Feature Cards (6)
<!-- Maps to: config.js → features.items[] + index.html static cards -->

### 1. Solana Wallet Integration (icon: clock)
Check SOL & SPL token balances, send transactions, swap tokens via Jupiter,
create limit orders and DCA positions — all secured by Seed Vault hardware.

### 2. Autonomous AI Agent (icon: brain)
Powered by Claude, OpenAI, OpenRouter, or xAI Grok (100+ models) with persistent memory,
session continuity, customizable personality, and scheduled AI turns running 24/7.
Self-aware — knows its own capabilities, diagnoses its own issues,
and tells you what went wrong instead of failing silently.

### 3. Social & Messaging (icon: chat)
Telegram and Discord integration with reactions, file sharing, and vision analysis.
Draft texts and calls you send with one tap, manage contacts — your agent handles it all.

### 4. Deep Device Control (icon: terminal)
GPS location, camera with AI vision, app launching, clipboard, battery
monitoring, text-to-speech — full native control of your Seeker.

### 5. Web Intelligence (icon: globe)
Real-time web search, page reading, crypto prices, news, weather,
and deep research on any topic — delivered to your chat.

### 6. Modular Skill System (icon: tool)
37 built-in skills: crypto prices, calorie tracking, news briefings,
reminders, research, and more. Export, import, and share skills as files.

<!-- REVIEW 2026-09-24: "37" (here and in Roadmap → Shipped) is not re-derivable from the app.
   It is PROJECT.md's old 22 bundled + 13 workspace examples + 2 user-created; the user-created two
   are not shipped, and 3 workspace examples share a name with a bundled skill. The app seeds
   22 bundled skills from assets/default-skills. The "34 Skills" alternative under Stats is stale
   for the same reason. Confirm the figure before deploying. -->

<!-- REVIEW: Card order matters. Currently: Wallet → AI → Social → Device → Web → Skills
   Should Wallet lead? Or should AI Agent lead since that's the primary value prop?
   Consider: AI Agent → Wallet → Web → Device → Social → Skills -->

---

## Self-Aware Agent
<!-- Maps to: new section in index.html, after features/capabilities -->
<!-- Position: after "What SeekerClaw Does" (capabilities), before "How It Works" or Use Cases -->

**Title:** An Agent That Knows Itself

**Subtitle:** SeekerClaw scores 100% on SAB (Self-Awareness Benchmark) — audits and behavioral probes that verify the agent knows its own tools, capabilities, and failure modes (latest: SAB-AUDIT-v47).

<!-- REVIEW 2026-09-24: SAB-AUDIT-v47 (2026-09-07) scored 100% on the areas changed in v2.3.0 but was
   a partial (delta) audit that did not run the behavioral probes. Refresh this line from the next full
   audit before quoting it as a headline figure. -->

**Three points:**

- **Knows what it can do** — Your agent understands its own tools, limits, and configuration. Ask it anything about itself and it answers accurately.
- **Diagnoses its own problems** — When something breaks, it checks logs, reads health files, and pinpoints the issue — across Telegram, wallet, memory, scheduling, and device control.
- **Tells you what's wrong** — No silent failures. If the API is down, a permission is missing, or a tool times out — your agent explains what happened and what to do next.

<!-- REVIEW: Consider a visual element — a circular badge showing "100%" (not "36/36" — that is one section's sub-score, not the full audit total)
   alongside the three points. Keeps it punchy and adds visual proof. -->

---

## Use Cases (6)
<!-- Maps to: config.js → useCases.items[] -->

### Wallet Watcher (icon: eye)
- "Alert me on Telegram when my SOL balance drops below 5"
- "Check my portfolio every morning and send me a summary"

### DeFi Assistant (icon: trending-up)
- "What's the current price of SOL, JUP, and BONK?"
- "Swap 1 SOL to USDC with less than 1% slippage"

### Onchain Notifications (icon: bell)
- Agent monitors your wallet and sends alerts for incoming/outgoing transactions.

### Crypto Calendar (icon: calendar)
- "Remind me about the Jupiter airdrop claim on March 15th"
- "Every Friday at 6pm, show me my weekly portfolio performance"

### Smart Home (icon: home)
- "Turn off the outdoor lights"
- "Set heating to 23 degrees"
- Home Assistant integration — lights, climate, fan, vacuum, alarm, media, scenes

### Web Research (icon: globe)
- "Search the web for the latest Solana Mobile news"
- "Fetch this article and give me a 3-bullet summary"

<!-- Smart Home is now live via Home Assistant partner skill.
   Consider also adding: "Health & Fitness" (CalClaw calorie tracker) -->

---

## Comparison Table
<!-- Maps to: config.js → comparison.rows[] -->

| Feature | Regular AI Apps | SeekerClaw on Seeker |
|---------|----------------|---------------------|
| Runs on device | Cloud only | ✓ Native on Seeker |
| Wallet access | ✗ | ✓ Via Seed Vault |
| Persistent memory | ✗ | ✓ Learns and remembers |
| Shell access | ✗ | ✓ 33 Unix commands + curl |
| Messaging + reactions | ✗ | ✓ Telegram with full formatting |
| Crypto-native | ✗ | ✓ Solana-first |
| Cron scheduling | ✗ | ✓ Natural language + recurring |
| Usage analytics | ✗ | ✓ Per-session token tracking |
| Error resilience | ✗ | ✓ Auto-retry + graceful fallback |
| Self-diagnosis | ✗ | ✓ Agent knows when something's wrong and tells you |
| Hardware wallet security | ✗ | ✓ Seed Vault signing |

<!-- REVIEW: "Regular AI Apps" is vague. Users compare against ChatGPT, Siri, Gemini.
   Consider: "ChatGPT / Gemini" as the comparison column header — more concrete.
   Also: "Usage analytics" and "Error resilience" are technical. Do users care?
   Consider replacing with:
   - "Photo analysis" — food photos, documents, screenshots
   - "File sharing" — send/receive files via Telegram
   - "Device control" — GPS, camera, SMS, calls -->

---

## Roadmap
<!-- Maps to: config.js → roadmap.columns[] -->
<!-- Shipped derived from: PROJECT.md → Features Shipped + Changelog -->

### Shipped
- Persistent memory with ranked search
- Android device bridge (SMS, calls, GPS, camera, apps, contacts)
- Solana wallet (balance, send, swap, limit orders, DCA)
- Telegram with reactions, file sharing, and AI vision
- 64 built-in tools with analytics
- Natural language cron scheduling
- Multi-provider web search + page reading
- MCP server support for extensible tools
- 37 skills with export/import — CalClaw calorie tracker, Netwatch security audit, and more
- Skill marketplace: export as .md or ZIP, import custom skills from files
- NFT holdings viewer (Helius DAS API — regular + compressed NFTs)
- Cron agent turns — scheduled jobs run full AI conversations
- Session memory — agent remembers context across restarts
- Multi-provider support (Claude + OpenAI + OpenRouter + xAI Grok + Custom OpenAI-compatible gateways) — newest models include Claude Opus 5.6, Sonnet 5.6 and Fable 5.2, GPT-6.2 Sol and GPT-6.3 Astra, and Grok 4.6
- OAuth / ChatGPT subscription auth — connect your Claude Max or ChatGPT plan instead of paying per token
- User-managed env vars — skill `requires.env` gates unlocked, paste-`.env` bulk import
- Extended thinking on every provider (Anthropic, OpenAI, OpenRouter, Custom) — survives tool calls + `/resume`
- Live Settings — provider, model, MCP servers, search provider, agent name all change without a restart
- `/model` and `/provider` Telegram commands — switch live from chat
- 26-week activity heatmap on the System screen
- OpenClaw v2026.4.10 parity
- Open-source: MIT license, CI/CD, community contribution ready
- Self-aware agent: 100% SAB score (Self-Awareness Benchmark)
- Discord channel support — use your agent from Discord instead of Telegram, with the same agent core, confirmations and tools (except the Telegram-specific messaging tools)
- Autonomous USDC payments (x402) — the agent pays for paid HTTP APIs on Solana, within your caps
- Burner wallet — user-imported, app-encrypted keypair for autonomous spending under per-tx + daily caps
- Autonomous on-chain trading — burner swaps, SOL/SPL sends, convert held tokens → USDC/SOL, all cap-bounded
- Telegram Rich Messages — optional tables, headings, task lists, math, spoilers (Bot API 10.1)
- "Sign in with Grok" — connect a SuperGrok or X Premium subscription, no API key needed

<!-- REVIEW 2026-09-24 (covers v2.2.0 → v2.3.1): apart from Sign in with Grok (already listed above), no
     major new capability shipped in this window — it brought new models, interface polish, security
     hardening and fixes — so the Feature Cards are unchanged. Considered for Shipped and left out:
     - Interface polish pass — status indicators show a status word, not color alone (accessibility)
     - Shared logs strip message text; API keys are masked from the AI model and from logs (privacy/security)
     - Android 16 target, Play build verification, and the v2.3.0 fixes (compliance / bug fixes)
     If a privacy/trust line is wanted, REPLACE a weaker internal item (e.g. "OpenClaw v2026.4.10 parity")
     rather than appending: the list is 29 items against a target of ~8. -->

<!-- REVIEW 2026-07-12: Two big shifts since the last website pass are NOT yet reflected above the fold:
     (1) The v2 thesis is "your phone's AI can autonomously PAY for paid APIs in USDC" (burner wallet + x402)
         and now TRADE on-chain within caps. This is the strongest, most differentiated hook we have —
         it belongs in the hero + as a Feature Card, likely REPLACING the weaker "Modular Skill System" card.
     (2) 🏆 Solana Mobile Hackathon Winner (April 2026) — PROJECT.md leads with it; the site still omits it.
         Add a hero badge + a short Award/Recognition section above Features (announcement:
         https://x.com/RadiantsDAO/status/2049549148395798847).
     Also: the Shipped list is now ~22 items — overdue for a prune to ~8 user-facing wins before deploy. -->

<!-- REVIEW 2026-04-21: OAuth/ChatGPT-auth and Env Vars are new user-facing wins since last update.
     OAuth lets users bring their existing Claude Max / ChatGPT subscriptions — strong hook.
     Consider promoting OAuth to a Feature Card (replace "Modular Skill System" which is weaker)
     or lead with it in the hero subheader. -->
<!-- REVIEW 2026-05-08 (post-v1.10.0): Extended Thinking, Env Vars, /model + /provider, Live Settings,
     and Activity Heatmap are the v1.10.0 user-facing wins. Strongest hooks for the homepage:
     1. "Extended Thinking on every provider" — differentiates from single-provider agents.
     2. "Bring Your Own Keys (Env Vars)" — concrete, lets users wire up GitHub/Linear/etc.
     3. "Switch model + provider live from Telegram" — power-user tangible.
     Consider replacing a weaker feature card (e.g. "Modular Skill System") with one of these. -->
<!-- REVIEW 2026-04-21: Shipped list now 21 items — still too long. Candidates to cut for
     user-facing deploy: "Open-source", "OpenClaw parity", "MCP server support".
     Keep "Self-aware agent" — the 100% SAB is a tangible quality signal. -->
<!-- REVIEW 2026-04-21: Consider replacing "Modular Skill System" feature card with
     "Bring Your Own AI" — Claude / OpenAI / OpenRouter / Custom + OAuth flows. Many users
     already have Claude Max or ChatGPT Plus; this removes a payment barrier. -->

<!-- REVIEW: 10 items. Max ~8 for readability. Consider cutting:
   - "OpenClaw parity" — meaningless to users, internal metric
   - "MCP server support" — developer feature
   Keep the items that make users say "I want that" -->

### Distribution — LIVE

<!-- Kept here because a release post nearly shipped without store links:
     "dApp Store listing" sat under Next long after it went live, and Google
     Play was not mentioned at all. Both are listed. Confirmed 2026-09-08. -->

- **Google Play** — live
- **Solana dApp Store** — live
- **Direct APK** — GitHub Releases

### Next
- Transaction monitoring & smart alerts
- Vector embeddings for semantic memory
- Community skill marketplace

### Future
- Multi-agent coordination
- X & WhatsApp integration
- Multi-chain support
- DePIN & IoT device control
- Agent-to-agent economy on Solana

---

## Vision
<!-- Maps to: config.js → vision -->

**Title:** The Vision
**Text:** Every Seeker owner gets a personal AI agent that lives on their phone 24/7 — monitors their wallet, keeps them informed via Telegram, and gets smarter every day.
**Tagline:** SeekerClaw is how Solana Seeker becomes the first true AI + Crypto phone.

---

## Static HTML Notes
<!-- These require index.html edits, not config.js -->

**JSON-LD featureList** (index.html ~line 34-79):
- "NFT tracking" — now implemented (solana_nft_holdings via Helius DAS API)
- Remove: "DeFi automation" (overpromise)
- Add: "AI calorie tracking", "MCP extensibility", "Smart home control"

**OG/Twitter meta descriptions:**
- Update to: "Turn your Seeker phone into an autonomous AI agent. Monitor wallets, trade on Jupiter, get Telegram alerts — 24/7 on-device."

---

## Deployment Checklist

When deploying WEBSITE.md to the website:
- [ ] Review all `<!-- REVIEW -->` comments — resolve before deploying
- [ ] Update `config.js → stats[]`
- [ ] Update `config.js → features.items[]` descriptions
- [ ] Update `config.js → roadmap.columns[]`
- [ ] Update `config.js → comparison.rows[]`
- [ ] Update `config.js → useCases.items[]`
- [ ] Update `index.html` → feature cards (static HTML)
- [ ] Update `index.html` → JSON-LD + OG meta
- [ ] Set "Last deployed" date at top of this file
