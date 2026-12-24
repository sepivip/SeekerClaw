<div align="center">
  <img src="design/banner.png" alt="SeekerClaw" width="100%">
  <br><br>
  <p>
    <img src="https://img.shields.io/badge/Android-14+-3DDC84?logo=android&logoColor=white" alt="Android 14+">
    <img src="https://img.shields.io/badge/Kotlin-2.0-7F52FF?logo=kotlin&logoColor=white" alt="Kotlin">
    <img src="https://img.shields.io/badge/Compose-Material_3-4285F4?logo=jetpackcompose&logoColor=white" alt="Jetpack Compose">
    <img src="https://img.shields.io/badge/Node.js-18_on--device-339933?logo=nodedotjs&logoColor=white" alt="Node.js">
    <img src="https://img.shields.io/badge/Claude-Powered-cc785c?logo=anthropic&logoColor=white" alt="Claude">
    <img src="https://img.shields.io/badge/OpenAI-Powered-412991?logo=openai&logoColor=white" alt="OpenAI">
    <img src="https://img.shields.io/badge/OpenRouter-Powered-6467F2?logo=data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCI+PHBhdGggZmlsbD0id2hpdGUiIGQ9Ik0xMiAyQzYuNDggMiAyIDYuNDggMiAxMnM0LjQ4IDEwIDEwIDEwIDEwLTQuNDggMTAtMTBTMTcuNTIgMiAxMiAyem0wIDE4Yy00LjQyIDAtOC0zLjU4LTgtOHMzLjU4LTggOC04IDggMy41OCA4IDgtMy41OCA4LTggOHoiLz48L3N2Zz4=&logoColor=white" alt="OpenRouter">
    <img src="https://img.shields.io/badge/xAI-Grok-000000?logo=x&logoColor=white" alt="xAI Grok">
    <img src="https://img.shields.io/badge/MCP-Streamable_HTTP-1a1a2e" alt="MCP">
    <img src="https://img.shields.io/badge/Telegram-Bot-26A5E4?logo=telegram&logoColor=white" alt="Telegram">
    <img src="https://img.shields.io/badge/Discord-Bot-5865F2?logo=discord&logoColor=white" alt="Discord">
    <img src="https://img.shields.io/badge/Solana-Wallet-9945FF?logo=solana&logoColor=white" alt="Solana">
    <img src="https://img.shields.io/badge/License-MIT-blue" alt="MIT License">
    <a href="https://coderabbit.ai"><img src="https://img.shields.io/coderabbit/prs/github/sepivip/SeekerClaw?utm_source=oss&utm_medium=github&utm_campaign=sepivip%2FSeekerClaw&labelColor=171717&color=FF570A&label=CodeRabbit+Reviews" alt="CodeRabbit Pull Request Reviews"></a>
  </p>
  <p>
    <a href="https://play.google.com/store/apps/details?id=com.seekerclaw.app"><img src="https://img.shields.io/badge/Google_Play-Download-414141?logo=google-play&logoColor=white&style=for-the-badge" alt="Google Play"></a>
    &nbsp;
    <a href="https://github.com/sepivip/SeekerClaw/releases/latest"><img src="https://img.shields.io/badge/APK-GitHub_Releases-181717?logo=github&logoColor=white&style=for-the-badge" alt="Direct APK download"></a>
  </p>
  <p><sub>On a Solana Seeker, SeekerClaw is also in the Solana dApp Store app.</sub></p>
  <p>
    <img src="https://img.shields.io/badge/🏆_Solana_Mobile_Hackathon-Winner-FFD700?labelColor=0d1117" alt="Solana Mobile Hackathon Winner">
    <br>
    <a href="https://www.producthunt.com/products/seekerclaw"><img src="https://api.producthunt.com/widgets/embed-image/v1/featured.svg?post_id=seekerclaw&theme=dark" alt="SeekerClaw on Product Hunt" width="250" height="54"></a>
  </p>
</div>

---

**SeekerClaw puts a personal AI agent on your Android phone.** It runs around the clock in the background, and you talk to it in Telegram or Discord. It can use your phone, remember what matters to you, run tasks on a schedule, search the web, and, if you want, trade and pay on Solana within limits you set.

Bring your own model: Claude, OpenAI, xAI Grok, OpenRouter, or any OpenAI-compatible endpoint. The model answers from your provider's servers (or your own); the agent around it, with its tools, memory and rules, lives on the phone. In technical terms, SeekerClaw is an **on-device agent harness**.

Works on any Android 14+ phone (arm64). SeekerClaw was built on the Solana Seeker, and on a Seeker it is also in the Solana dApp Store.

**Latest: v2.4.0.** New default models (Opus 5.5, GPT-6.2 Sol), texts and calls as drafts you send yourself, and the agent's files and commands kept inside its own workspace. Full history in [CHANGELOG.md](CHANGELOG.md).

<div align="center">
  <img src="design/screenshots/01-first-launch.png" width="130">
  <img src="design/screenshots/02-always-on.png" width="130">
  <img src="design/screenshots/03-quick-deploy.png" width="130">
  <img src="design/screenshots/04-memory.png" width="130">
  <img src="design/screenshots/05-solana.png" width="130">
  <img src="design/screenshots/06-skills.png" width="130">
</div>

## What it can do

- **Chat where you already are.** Telegram or Discord, with files, photos, reactions and buttons.
- **Use your phone.** Battery, location, camera with image understanding, contacts, apps, clipboard and text-to-speech. Texts and calls arrive as drafts: tap the notification, then press Send or Dial yourself.
- **Remember.** A personality you can edit, long-term memory and daily notes, all searchable and kept across restarts and app updates.
- **Work on a schedule.** "Remind me in 30 minutes", "every morning at 8, send me the news".
- **Look things up.** Web search (Brave, Perplexity, Exa, Tavily or Firecrawl) and page reading.
- **Learn new skills.** 22 built in, partner skills from third parties, your own skills written in Markdown, and remote tools over MCP.
- **Trade and pay on Solana (optional).** Swaps, transfers and DCA orders that you approve in your wallet app. Add a separate burner wallet and the agent can sign swaps and SOL or USDC transfers itself, within per-transaction and daily caps you set, and pay for paid APIs in USDC over x402. DCA orders always need your approval.
- **Switch models any time.** Five providers. Change the model in Settings or with `/model` in chat, and turn extended thinking on with `/think`.

The app itself stays small: setup, a dashboard with the agent's status, logs, skills, settings and a 26-week activity heatmap.

## Get started

**Install:** [Google Play](https://play.google.com/store/apps/details?id=com.seekerclaw.app), or the APK from [GitHub Releases](https://github.com/sepivip/SeekerClaw/releases/latest). On a Solana Seeker it is also in the Solana dApp Store app.

**Set up:** Open the app → pick your AI provider (Claude, OpenAI, xAI Grok, or OpenRouter) → enter your API key or sign in + [Telegram bot token](https://t.me/BotFather) + name your agent. Or generate a QR code at [seekerclaw.xyz/setup](https://seekerclaw.xyz/setup) and scan it. The agent starts on the provider's default model. Discord and custom endpoints (DeepSeek, Ollama, LiteLLM, etc.) are set up in Settings afterwards.

> **Step-by-step setup guide:** [How to set up SeekerClaw](https://x.com/SeekerClaw/status/2029197829068005849)

> **Beta:** SeekerClaw is under active development. Expect rough edges. Issues and PRs welcome.

## Important Safety Notice

SeekerClaw gives an AI agent real capabilities on your phone — including wallet transactions, messaging, and device control. Please be aware:

- **AI can make mistakes.** Large language models hallucinate, misinterpret instructions, and occasionally take unintended actions. Always verify before trusting critical outputs.
- **Prompt injection is a real risk.** Malicious content from websites, messages, or files could manipulate the agent. SeekerClaw includes defenses, but no system is bulletproof.
- **Wallet transactions are irreversible.** Swaps, transfers, and DCA orders on Solana cannot be undone. Main-wallet actions always need your approval in your wallet app — read the details before approving. With a burner configured, an action over your caps is refused rather than sent for approval: raise the cap in Settings, lower the amount, or, for a send, retry from the main wallet. (Under-cap burner actions sign automatically; see below.)
- **Start with small amounts.** Don't connect a wallet with significant funds until you're comfortable with how the agent behaves.
- **The burner wallet acts autonomously, within caps.** The burner wallet — a key *you import once* — can **trade (swaps, conversions, SOL and USDC transfers, limit orders)** without prompting you, as long as each transaction stays under your per-tx and daily caps. DCA orders are the exception: within your caps they still go to your main wallet for approval, and over your caps they're refused like any other trade. Other SPL token transfers always go to your main wallet. x402 GET requests also run without a prompt under cap; **x402 POST settlement always asks for confirmation** regardless of caps. Set caps you're comfortable with the agent spending, and only fund the burner with what you'd be okay losing if the agent makes a poor call. Your main wallet remains popup-protected.
- **You are responsible for your agent's actions.** SeekerClaw is a tool, not financial advice. The developers are not liable for any losses.

> **TL;DR:** Treat your agent like a capable but imperfect assistant. Verify important actions, secure your wallet, and don't trust it with more than you can afford to lose.

## Limits

- **The model runs in the cloud.** What the agent reads and remembers for a conversation is sent to the provider you choose. A custom endpoint on your own server keeps it under your control.
- **Some phones stop background apps.** Samsung One UI and Xiaomi MIUI can kill background services. Allow the battery-optimization exemption the app asks for.
- **Chat history resets on restart.** Memory files persist, and summaries plus saved task checkpoints carry the important parts across.
- **Screen actions need the app open.** The camera, launching an app and main-wallet approvals ask you to bring SeekerClaw to the front first.
- **Memory search is keyword-based.** No vector embeddings yet.

## Under the hood

For developers and the curious. Each section expands.

<details>
<summary><strong>Architecture: what runs where</strong></summary>

<br>

"Harness" means the code around a language model that makes it an agent: the loop that calls the model, runs the tools it asks for and feeds the results back, plus context management, memory, and the rules on what it may touch. SeekerClaw's harness began as a port of the [OpenClaw](https://github.com/openclaw/openclaw) gateway (parity baseline `2026.4.10`) and now follows it loosely. It keeps OpenClaw's workspace files (`SOUL.md`, `MEMORY.md`, daily notes) and skill format, re-implemented for Node 18 on a phone.

```
com.seekerclaw.app                     Kotlin + Jetpack Compose, ~47.1K lines
├─ main process
│   └─ UI: setup (QR or manual), dashboard, logs, skills, settings
└─ :node process                       foreground service: specialUse, START_STICKY, partial wake lock
    ├─ Node.js 18 (nodejs-mobile)      libnode.so loaded over JNI; there is no `node` binary on the device
    │   └─ agent bundle                ~45.6K lines of JS in 93 files; the only npm dependency is `ws`
    │        agent loop · 5 provider adapters · 64 tools · memory (SQL.js / WASM) · cron · skills
    │        MCP client (Streamable HTTP) · Telegram long polling · Discord Gateway v10
    ├─ Android Bridge                  127.0.0.1:8765, per-boot token: device APIs, burner signer, cap ledger
    ├─ control server (Node)           127.0.0.1:8766: health, MCP reconcile, flush before Stop
    └─ Watchdog                        checks Node every 30 s, restarts it after 2 missed checks
```

**One turn, end to end:**

1. A message arrives from Telegram (HTTPS long polling, no SDK) or Discord (Gateway WebSocket). Only the owner's account gets through.
2. The harness assembles the request: a system prompt with personality and identity (`SOUL.md`, `IDENTITY.md`), long-term memory and today's notes, device state (`PLATFORM.md`) and the available skills, plus the tool schemas.
3. A provider adapter converts one internal message format to the provider's API (Anthropic Messages, OpenAI Responses or Chat Completions) and streams the reply over SSE.
4. Tool calls run on the phone. The camera, location and wallet spends ask for a YES in chat first (60 s timeout), except burner-wallet spends under your caps. A turn takes up to 35 tool steps by default (10–100 in Settings), and identical repeated calls get a warning at 3 and are stopped at 5.
5. The reply goes back to the chat. Memory, scheduled jobs and usage stats persist in the agent's workspace; the conversation itself is held in memory and summarized on idle, on `/new` and on Stop. Stop Agent runs a short flush handshake first, so pending summaries and database writes are saved.

Settings changed in the app (provider, model, MCP servers, search provider, agent name) reach the agent on its next turn through JSON stores both processes read, with no restart and no lost session. New API keys and sign-ins apply after a restart.

Node 18 is a hard limit: the runtime is nodejs-mobile v18.20.4, so there is no `node:sqlite` (SQL.js/WASM instead), and no standalone `node`, `npm` or `npx` on the device.

</details>

<details>
<summary><strong>Agent bundle module map</strong></summary>

<br>

```
app/src/main/assets/nodejs-project/
├─ main.js                      boot, dependency wiring, heartbeat, cron timer
├─ message-handler.js           inbound routing, owner gate, slash commands, auto-resume
├─ ai.js                        system prompt, conversations, tool loop, confirmations, /think
├─ providers/                   claude · openai (API key + ChatGPT sign-in) · xai (API key + Sign in with Grok) · openrouter · custom
├─ tools/                       64 tool handlers in 13 modules, plus the shell_exec argv grammar and validator
├─ http.js                      HTTPS transport, SSE stream reducer
├─ reasoning-*.js               per-provider reasoning replay, recovery, hash-only logging
├─ refusal-notice.js            a refusal or content-filter block becomes a notice, never silence
├─ loop-detector.js             identical-call detection (warn at 3, stop at 5)
├─ memory.js, database.js       memory files, SQL.js chunk index, ranked keyword search, API usage log
├─ atomic-write.js              all-or-nothing saves (temp file, flush, rename)
├─ cron.js                      scheduler, natural-language times, JSON persistence
├─ skills.js                    SKILL.md loading, requirement gates, routing
├─ mcp-client.js                MCP Streamable HTTP, SHA-256 tool-definition hashing (rug-pull detection)
├─ channel.js                   one interface over telegram.js and discord.js
├─ telegram-commands.js         single registry for the / menu and /help
├─ web.js                       5 search providers, fetch, 15-minute cache
├─ solana.js, jupiter/          Solana JSON-RPC, Jupiter swaps, DCA, limit orders (no @solana/web3.js)
├─ wallet/, caps/, confirmation/, payment/   burner-or-main routing, cap preflight, confirmation policy, x402
├─ security.js                  secret redaction, untrusted-content boundary markers
├─ workspace-path.js            one realpath rule for every agent-facing file path
├─ js-eval-guard.js, net-guard.js   js_eval module allowlist; socket guards for the internal ports
├─ bridge.js                    Android Bridge client
├─ internal-control-server.js   127.0.0.1:8766 control endpoints
├─ runtime-state.js, agent-preferences.js, mcp-servers.js   live settings shared with the UI process
├─ model-catalog.js             reads model-registry.json, the model list Kotlin also reads
└─ config.js                    config load and validation, constants, logging
```

Kotlin side, under `app/src/main/java/com/seekerclaw/app/`: `service/SeekerClawService.kt` (foreground service), `service/NodeBridge.kt` (JNI start/stop), `bridge/AndroidBridge.kt` (device routes), `bridge/burner/` and `data/wallet/` (burner vault and signer), `data/caps/CapEnforcer.kt` (cap ledger), `config/ConfigManager.kt` (config handoff, workspace seeding), `util/BundleIntegrity.kt`.

</details>

<details>
<summary><strong>Security model</strong></summary>

<br>

The working assumption is that the agent can be prompt-injected, so a guard that has to hold does not depend on the model behaving.

- **Owner gate.** Only the owner's messages are processed. With no owner set, the first account to message the bot on the active channel claims it.
- **Secrets.** API keys and tokens are encrypted under Android Keystore (AES-256-GCM). They reach Node through a `config.json` handoff that is deleted about 5 s after start, and the agent's file tools refuse to read it.
- **Workspace confinement.** File tools, `js_eval`'s `fs` and `shell_exec` arguments pass one rule: resolve the real path (links included) and require it to be inside the workspace.
- **`shell_exec`.** 34 allowlisted commands, each with its own flag allowlist, run with `execFile` and no shell: no pipes, redirection, chaining, variables or globs.
- **`js_eval`.** A Node `vm` context with an allowlist of built-in modules (no `child_process`, `vm`, `worker_threads` or npm packages), a workspace-only `fs`, and the internal ports 8765/8766 refused. `vm` is not a security boundary, so treat this as a guardrail rather than isolation.
- **Untrusted content.** Web, search and MCP results are wrapped in boundary markers. MCP tool descriptions are sanitized, and each tool definition is hashed (SHA-256) so a definition that changes between refreshes is blocked rather than silently swapped.
- **Device actions.** The app has no `SEND_SMS` or `CALL_PHONE` permission. Texts and calls are notification drafts you send or dial yourself, and only when you ask in chat. The camera, location and main-wallet spends ask for a YES in chat first.
- **Keys.** Your main wallet signs in your own wallet app over Mobile Wallet Adapter. The burner key is decrypted only inside the Kotlin vault, and Node gets back a signature, never the key. The vault refuses to sign without a live reservation in the Kotlin cap ledger, which only Kotlin writes.
- **Bundle integrity.** Before every start, the agent's JS bundle on disk is checked against the APK's assets and repaired if it differs.

Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

</details>

<details>
<summary><strong>Models and providers</strong></summary>

<br>

| Provider | Sign-in | Default |
|---|---|---|
| Anthropic Claude | API key or Pro/Max setup token | Opus 5.6 |
| OpenAI | API key or ChatGPT sign-in | GPT-6.2 Sol |
| xAI Grok | API key or Sign in with Grok | Grok 4.6 |
| OpenRouter | API key | `anthropic/claude-sonnet-4-6`, or any OpenRouter model ID |
| Custom | any OpenAI-compatible endpoint (Chat Completions or Responses format, custom headers) | your configured model |

Every provider streams, and tool use works on all of them. Prompt caching is used on Claude and OpenRouter.

**Extended thinking:** toggle in Settings → AI Provider → Reasoning or with `/think` in chat. Every model in the picker except Haiku 4.5 can think (Fable 5.2 / 5.1, Opus 5.6 / 5.5, Sonnet 5.6 / 5.5, Haiku 5.5, GPT-6.3 Astra, GPT-6.2 Astra, GPT-6.2 Sol, GPT-6.1 Sol / Terra, GPT-6 Luna, Grok 4.6 / 4.5). Reasoning is preserved across `/resume` and tool-loop turns on Claude, OpenAI, OpenRouter and Custom; on xAI Grok the toggle sets the reasoning effort.

**Env vars:** add your own API keys in Settings → Env Vars (one at a time or as a pasted `.env` block). Skills and tools read them as `process.env.KEY`, values are masked in logs, and a skill can require a key with `requires.env`.

</details>

<details>
<summary><strong>Solana wallet, trading and x402 payments</strong></summary>

<br>

Optional. Without a burner wallet, trades and transfers go through your own wallet app, and x402 payments are off. Two wallets, two roles:

- **Main wallet (you sign):** Phantom or any MWA wallet. Every action goes through a wallet popup. With no burner configured, every trade and transfer routes here. x402 payments need the burner: without one, `agent_pay` returns `burner_not_configured`.
- **Burner wallet (agent signs, within caps):** A Solana Ed25519 keypair *you import once* (from Phantom, Solflare, a hardware wallet, or `solana-keygen`), encrypted at rest under Android Keystore (AES-256-GCM). **SeekerClaw does not generate keys.** You set per-tx and daily caps in USDC and SOL in Settings; every cap starts at 0, and the agent can lower caps from chat but never raise them.

**Capped trading.** `solana_swap`, `solana_send`, `solana_send_token` and `jupiter_trigger_create` route through the burner when a trade is under your caps (signed without a prompt), and to a main-wallet popup when no burner is configured. `solana_send_token` uses the burner for USDC only; any other SPL token goes to a main-wallet popup. `jupiter_dca_create` goes to the main wallet even under your caps: Jupiter's create-order response doesn't name the DCA position account before signing, so the burner can't verify where its deposit lands. A trade over your caps is refused with `burner_cap_exceeded`, not moved to the main wallet automatically: the agent can retry a send from the main wallet, and otherwise suggests a smaller amount or a cap raise in Settings. Held-token conversions (e.g. PYUSD → USDC, under a 1% price-impact limit) and Token-2022 balances are handled natively.

**x402 payments.** `agent_pay` runs the full 402 → build USDC transfer → settle → fetch response loop for x402 v1 and v2. GET requests under cap settle without a prompt; POST requests always ask. SSRF defense and DNS-rebinding protection are built in, and private-range addresses are refused.

**Catalogued services (bundled `paysh-catalog` skill, opt-in):** 44 endpoints across 10 services.

- Stablecrypto Market Data: 21 endpoints (CoinGecko + DefiLlama)
- Tripadvisor (5), Rentcast (5), CrushRewards (4)
- Perplexity (2), WolframAlpha (2), Reducto (2)
- 2Captcha, Textbelt SMS, Purch (1 each)

The catalog comes from an audit of 72 services and 824 endpoints in the [pay.sh](https://pay.sh) ecosystem; 63 known-but-unusable entries are documented in `unsupported.json` with the reason. It stays dormant unless you explicitly ask to pay ("pay", "x402", "paysh").

**Burner key handling:** The imported seed is stored under `filesDir/burner_keys/<id>`, encrypted with a Keystore-derived AES-256-GCM key. Signing happens inside the Kotlin vault: Node sends a transaction and gets back a signature, never the raw key. The loopback bridge requires a per-boot auth token, and `android:allowBackup=false` keeps the key out of cloud backups.

**Opt out anytime:** Settings → Burner Wallet → Wipe Keys. The agent goes back to single-wallet mode with `paysh-catalog` dormant.

</details>

<details>
<summary><strong>Build from source</strong></summary>

<br>

Prerequisites: Android Studio, JDK 17, Android SDK 36.

```bash
git clone https://github.com/sepivip/SeekerClaw.git
cd SeekerClaw
./gradlew assembleDappStoreDebug
adb install -r app/build/outputs/apk/dappStore/debug/app-dappStore-debug.apk
```

- The first build downloads the nodejs-mobile v18.20.4 Android binaries and checks their SHA-256.
- The APK is arm64-v8a only.
- `google-services.json` is optional; without it, Firebase Analytics becomes a no-op.
- Two flavors: `dappStore` (APK) and `googlePlay` (AAB). Contributors run `scripts/pre-push-check.sh` before pushing; see [CONTRIBUTING.md](CONTRIBUTING.md).

</details>

## Partner Skills

SeekerClaw ships 22 bundled skills, including `burner-wallet` and `paysh-catalog`, plus calculator, weather, news, research, summarize, translate, reminders, todo, github, crypto-prices and more. The five partner skills below come from third parties; the [partner skills catalog](https://seekerclaw.xyz/partner-skills) has the details.

Install via Telegram: send your agent the install link and it handles the rest.

| | Skill | What it does | Install |
|---|---|---|---|
| :ocean: | **Byreal** | Trade on Byreal DEX — pool analytics, swap quotes, LP positions, copy top farmers | [Install](https://seekerclaw.xyz/partner-skills/byreal.md) |
| :rocket: | **Career Companion** | AI career coach — job search, resume tailoring, mock interviews, salary research | [Install](https://seekerclaw.xyz/partner-skills/career-companion.md) |
| :paw_prints: | **ClawPump** | Launch tokens on Solana via pump.fun — gasless launches | [Install](https://seekerclaw.xyz/partner-skills/clawpump.md) |
| :crystal_ball: | **Dune Analytics** | Query onchain data — DEX trades, token stats, wallet activity | [Install](https://seekerclaw.xyz/partner-skills/dune-analytics.md) |
| :house: | **Home Assistant** | Control smart home — lights, climate, vacuum, alarm, media | [Install](https://seekerclaw.xyz/partner-skills/home-assistant.md) |

> **Build your own:** Skills are Markdown files with YAML frontmatter. See [SKILL-FORMAT.md](SKILL-FORMAT.md) for the spec.

## Award

**Winner, Solana Mobile Hackathon** · April 2026. SeekerClaw was selected for running a full AI agent on-device on the Solana Seeker. [Announcement →](https://x.com/RadiantsDAO/status/2049549148395798847)

## Community

Thanks to all contributors:

<a href="https://github.com/sepivip"><img src="https://github.com/sepivip.png" width="50" height="50" alt="sepivip" title="sepivip — creator"></a>
<a href="https://github.com/DashLabsDev"><img src="https://github.com/DashLabsDev.png" width="50" height="50" alt="DashLabsDev" title="DashLabsDev — code contributor"></a>
<a href="https://github.com/DyorAlex"><img src="https://github.com/DyorAlex.png" width="50" height="50" alt="DyorAlex" title="DyorAlex — proposed OpenRouter support, shipped in v1.7.0"></a>
<a href="https://github.com/LevanIlashvili"><img src="https://github.com/LevanIlashvili.png" width="50" height="50" alt="LevanIlashvili" title="LevanIlashvili — security audit contributor"></a>
<a href="https://github.com/Tofu-killer"><img src="https://github.com/Tofu-killer.png" width="50" height="50" alt="Tofu-killer" title="Tofu-killer — proposed and prototyped Custom Provider support"></a>
<a href="https://github.com/antcybersec"><img src="https://github.com/antcybersec.png" width="50" height="50" alt="antcybersec" title="antcybersec — reported the issues behind owner-only confirmations and Discord alerts"></a>

## Links

**Website:** [seekerclaw.xyz](https://seekerclaw.xyz) · **Product Hunt:** [SeekerClaw](https://www.producthunt.com/products/seekerclaw) · **Twitter:** [@SeekerClaw](https://x.com/SeekerClaw) · **Telegram:** [t.me/seekerclaw](https://t.me/seekerclaw)

---

<div align="center">

[Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Changelog](CHANGELOG.md) · [License](LICENSE)

</div>
