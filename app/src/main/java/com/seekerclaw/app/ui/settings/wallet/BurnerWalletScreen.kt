package com.seekerclaw.app.ui.settings.wallet

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.view.WindowManager
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.sp
import com.seekerclaw.app.config.ConfigManager
import com.seekerclaw.app.data.caps.BurnerCapsState
import com.seekerclaw.app.data.caps.CapEnforcer
import com.seekerclaw.app.data.wallet.BurnerWalletLifecycle
import com.seekerclaw.app.data.wallet.EncryptedPrefsKeyVault
import com.seekerclaw.app.data.wallet.KeyImporter
import com.seekerclaw.app.data.wallet.SolanaBalanceFetcher
import com.seekerclaw.app.ui.components.ActionResult
import com.seekerclaw.app.ui.components.CardSurface
import com.seekerclaw.app.ui.components.MorphActionButton
import com.seekerclaw.app.ui.components.PrimaryButton
import com.seekerclaw.app.ui.components.SecondaryButton
import com.seekerclaw.app.ui.components.InCardLabel
import com.seekerclaw.app.ui.components.SeekerClawScaffold
import com.seekerclaw.app.ui.settings.wallet.components.BurnerCaps
import com.seekerclaw.app.ui.settings.wallet.components.CapsConfigSection
import com.seekerclaw.app.ui.settings.wallet.components.DangerZoneSection
import com.seekerclaw.app.ui.settings.wallet.components.KeyInputField
import com.seekerclaw.app.ui.settings.wallet.components.WalletStatusCard
import com.seekerclaw.app.ui.settings.wallet.components.copyToClipboard
import androidx.compose.foundation.clickable
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import com.seekerclaw.app.ui.theme.RethinkSans
import com.seekerclaw.app.ui.theme.SeekerClawColors
import com.seekerclaw.app.ui.theme.Spacing
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.math.BigInteger

private const val BURNER_ID = "burner"

/**
 * BurnerWalletScreen — Settings UI for the autonomous Burner Wallet
 * (BAT-582 Phase 3, paste-only hardened in BAT-936).
 *
 * **BAT-1735:** the mode comes from the spending record's state ([CapEnforcer.status]), not
 * only from whether a key decrypts — mid-wipe the key is gone but the wipe is not finished.
 * Besides the two everyday modes below, the screen offers the Settings-only recovery flows:
 * finish an interrupted wipe (or retire a key whose removal can't be confirmed), finish an
 * interrupted import, start a new spending record when it is missing or unreadable. Wipe and
 * import run through [BurnerWalletLifecycle] in an application-scoped job, so leaving the
 * screen does not stop them half-way. The everyday modes:
 *
 *   1. **Empty** — no burner configured. Hero warning + masked paste field
 *      + Test/Save flow. Once Save lands, transitions to Configured mode.
 *   2. **Configured** — burner exists. Status card + caps editor +
 *      danger zone (wipe only — the app does NOT generate or rotate
 *      keys; to swap a key the user wipes, then pastes a new one).
 *      Transitions back to Empty after wipe.
 *
 * The earlier "Rotating" mode and in-UI rotate action were removed in
 * BAT-936 — SeekerClaw is paste-only and the agent must never produce
 * key material. See `assets/nodejs-project/ai.js` "## Wallet Key Policy"
 * for the agent-side enforcement.
 *
 * **Security contract:**
 *   - `FLAG_SECURE` is set on the host Activity's window for the
 *     lifetime of this composable. Screenshots and screen recordings
 *     are blocked. Cleared on dispose so the rest of the app can be
 *     captured normally.
 *   - The masked input uses [PasswordVisualTransformation] (in
 *     [KeyInputField]); the raw key never appears on screen.
 *   - Per-process direct calls to [EncryptedPrefsKeyVault] and
 *     [CapEnforcer] — the burner UI does NOT round-trip through the
 *     localhost bridge. The key import path runs entirely inside the
 *     UI process; bridge endpoints exist for Node-side callers
 *     (Phase 4+).
 *   - Save button is gated on a successful Test, so we never persist
 *     a key that didn't pass the [KeyImporter] validator. After save,
 *     the input field is cleared and the raw value is no longer held
 *     in any state object.
 *
 * **No QR yet** — the BAT-582 contract calls for a QR alongside the
 * copyable address post-save. zxing-core is declared in libs.versions.toml
 * but NOT wired into app/build.gradle.kts as an active dependency, and
 * Phase 3 hard rules forbid adding new deps. Address shows as copyable
 * text only; QR generator deferred to a follow-up phase that can ship
 * the dep change with explicit user approval.
 */
@Composable
fun BurnerWalletScreen(onBack: () -> Unit) {
    SecureWindow()

    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val keyVault = remember { EncryptedPrefsKeyVault(context.applicationContext) }
    val capEnforcer = remember { CapEnforcer.get(context.applicationContext) }
    val lifecycle = remember { BurnerWalletLifecycle.get(context.applicationContext) }
    // True while a lifecycle operation runs: its buttons are disabled.
    var busy by remember { mutableStateOf(false) }
    // BAT-1000: pass a per-call provider that reads from ConfigManager so
    // toggling the Helius API Key in Settings → Solana Wallet immediately
    // routes balance fetches through Helius (or back to public RPC if the
    // key is cleared) without recreating this composable's fetcher.
    val appContext = context.applicationContext
    val balanceFetcher = remember {
        SolanaBalanceFetcher(rpcUrlProvider = { ConfigManager.getSolanaRpcUrl(appContext) })
    }

    // Loaded state (refreshes when caps file changes via CrossProcessStore
    // or after an explicit save).
    var pubkey by remember { mutableStateOf<String?>(null) }
    var status by remember { mutableStateOf<CapEnforcer.CapStatus?>(null) }
    var loaded by remember { mutableStateOf(false) }
    // Bumped on save/wipe so the LaunchedEffect re-runs and reloads state.
    var refreshKey by remember { mutableStateOf(0) }

    // Balance state — fetched from Solana RPC on screen open + refresh tap.
    // null = not yet fetched / fetch failed → UI shows "balance unavailable".
    var balances by remember { mutableStateOf<SolanaBalanceFetcher.Balances?>(null) }
    var balancesLoading by remember { mutableStateOf(false) }
    // Auto-fetch when pubkey first becomes known.
    var lastFetchedPubkey by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(refreshKey) {
        // BAT-1735: a coherent snapshot. The record is read before and after the key, so the
        // address shown and the record a wipe is bound to (SeenRecord) belong together; if a
        // lifecycle op changed the record in between, read again. A record that never holds
        // still shows "status unavailable", which offers no destructive action.
        val (pk, s) = withContext(Dispatchers.IO) {
            fun readStatus() = try {
                capEnforcer.status()
            } catch (_: Exception) {
                null
            }
            var snapshot: Pair<String?, CapEnforcer.CapStatus?>? = null
            repeat(3) {
                if (snapshot != null) return@repeat
                val before = readStatus()
                val key = try {
                    keyVault.getPubkey(BURNER_ID)
                } catch (_: Exception) {
                    null
                }
                val after = readStatus()
                if (before != null && after != null &&
                    before.generation == after.generation &&
                    before.lifecycle == after.lifecycle &&
                    before.recordPresent == after.recordPresent
                ) {
                    snapshot = key to after
                }
            }
            snapshot ?: (null to null)
        }
        pubkey = pk
        status = s
        loaded = true
    }

    // Fetch balances once per pubkey-change. Bumping `refreshKey` doesn't
    // refetch on its own — explicit refresh tap goes through `refreshBalances`
    // below. Wiped pubkey clears the cached balance so the next
    // configured-state load shows "—" until the fetch completes.
    LaunchedEffect(pubkey) {
        val pk = pubkey
        if (pk == null) {
            balances = null
            lastFetchedPubkey = null
            return@LaunchedEffect
        }
        if (lastFetchedPubkey == pk && balances != null) return@LaunchedEffect
        balancesLoading = true
        val fetched = withContext(Dispatchers.IO) { balanceFetcher.fetch(pk) }
        balances = fetched
        balancesLoading = false
        lastFetchedPubkey = pk
    }

    val refreshBalances: () -> Unit = {
        val pk = pubkey
        if (pk != null && !balancesLoading) {
            scope.launch {
                balancesLoading = true
                val fetched = withContext(Dispatchers.IO) { balanceFetcher.fetch(pk) }
                balances = fetched
                balancesLoading = false
            }
        }
    }

    SeekerClawScaffold(title = "Burner wallet", onBack = onBack) { padding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .background(SeekerClawColors.Background)
                .padding(padding)
                .verticalScroll(rememberScrollState())
                .padding(horizontal = Spacing.lg, vertical = Spacing.lg),
            verticalArrangement = Arrangement.spacedBy(Spacing.lg),
        ) {
            HeroBanner()

            val runOp: (String, () -> BurnerWalletLifecycle.Result) -> Unit = { okMsg, op ->
                if (!busy) {
                    busy = true
                    scope.launch {
                        try {
                            val r = BurnerWalletLifecycle.runDetached(op).await()
                            Toast.makeText(context, lifecycleMessage(r, okMsg), Toast.LENGTH_LONG).show()
                        } finally {
                            // Also on leaving the screen; the detached op itself keeps running.
                            busy = false
                            refreshKey += 1
                        }
                    }
                }
            }
            // The wipe carries the record this screen showed; a record that changed since
            // (an import finished before the refresh) refuses with `stale`.
            val seen = BurnerWalletLifecycle.SeenRecord(status?.generation, status?.lifecycle, pubkey, status?.recordPresent)
            val onWipe = { runOp("Burner wiped") { lifecycle.wipe(seen) } }

            if (!loaded) {
                Text(
                    text = "Loading…",
                    fontFamily = RethinkSans,
                    fontSize = 13.sp,
                    color = SeekerClawColors.TextDim,
                )
            } else when (screenMode(pubkey, status)) {
                ScreenMode.EMPTY -> EmptyStateSection(
                    lifecycle = lifecycle,
                    onSaved = { refreshKey += 1 },
                    busy = busy,
                    onBusyChange = { busy = it },
                )
                ScreenMode.CONFIGURED -> {
                    if (status?.ledger == CapEnforcer.LedgerStatus.RECOVERY_HOLD) {
                        RecoveryHoldBanner(status!!.spendBlockedUntilMs)
                    }
                    ConfiguredStateSection(
                        pubkey = pubkey!!,
                        status = status,
                        balances = balances,
                        balancesLoading = balancesLoading,
                        onRefreshBalances = refreshBalances,
                        onCapsChanged = { caps ->
                            scope.launch {
                                saveCaps(context, capEnforcer, caps)
                                refreshKey += 1
                            }
                        },
                        onWipe = onWipe,
                        wipeEnabled = !busy,
                    )
                }
                ScreenMode.WIPE_INCOMPLETE -> {
                    RecoveryCard(
                        title = "Wipe not finished",
                        body = "The last wipe was interrupted or could not confirm the key was removed. " +
                            "Nothing signs until it finishes. Tap Finish wipe. If the key still can't be " +
                            "removed, retire it: it will never sign again.",
                        enabled = !busy,
                        actions = listOf(
                            "Finish wipe" to onWipe,
                            "Retire this key" to { runOp("Burner retired") { lifecycle.retire(seen) } },
                        ),
                    )
                }
                ScreenMode.IMPORT_INCOMPLETE -> {
                    RecoveryCard(
                        title = "Import not finished",
                        body = "The last key import was interrupted. Nothing signs until you import the key " +
                            "again or wipe the burner. Importing again keeps today's spending. A wipe " +
                            "deletes the spending record.",
                        enabled = !busy,
                        actions = emptyList(),
                    )
                    EmptyStateSection(
                        lifecycle = lifecycle,
                        onSaved = { refreshKey += 1 },
                        title = "Import again",
                        busy = busy,
                        onBusyChange = { busy = it },
                    )
                    RecoveryWipe(pubkey = pubkey, enabled = !busy, onWipe = onWipe)
                }
                ScreenMode.RECORD_MISSING -> {
                    var confirmNew by remember { mutableStateOf(false) }
                    RecoveryCard(
                        title = "Spending record missing",
                        body = "The burner key is on this device, but its spending record is gone. " +
                            "Start a new record (caps start at 0 and burner spending stays off until " +
                            "00:00 UTC), or wipe the burner.",
                        enabled = !busy,
                        actions = listOf("Start new spending record" to { confirmNew = true }),
                    )
                    RecoveryWipe(pubkey = pubkey, enabled = !busy, onWipe = onWipe)
                    if (confirmNew) {
                        RecordResetDialog(
                            title = "Start a new spending record?",
                            pubkey = pubkey,
                            onConfirm = {
                                confirmNew = false
                                runOp("New spending record started") { lifecycle.startNewRecord(seen) }
                            },
                            onDismiss = { confirmNew = false },
                        )
                    }
                }
                ScreenMode.UNREADABLE -> {
                    var confirmReset by remember { mutableStateOf(false) }
                    RecoveryCard(
                        title = "Spending record unreadable",
                        body = "The burner's spending record can't be read, so the burner can't spend. " +
                            "Reset it (caps start at 0 and burner spending stays off until 00:00 UTC), " +
                            "or wipe the burner. If a wipe was in progress, wipe again.",
                        enabled = !busy,
                        actions = listOf("Reset spending record" to { confirmReset = true }),
                    )
                    RecoveryWipe(pubkey = pubkey, enabled = !busy, onWipe = onWipe)
                    if (confirmReset) {
                        RecordResetDialog(
                            title = "Reset spending record?",
                            pubkey = pubkey,
                            onConfirm = {
                                confirmReset = false
                                runOp("Spending record reset") { lifecycle.startNewRecord(seen) }
                            },
                            onDismiss = { confirmReset = false },
                        )
                    }
                }
                ScreenMode.RETIRED -> {
                    RecoveryCard(
                        title = "Burner retired",
                        body = "Removing the old key could not be confirmed, so it was retired: it never " +
                            "signs again. Tap Finish wipe to try removing it again, or import a different key.",
                        enabled = !busy,
                        actions = listOf("Finish wipe" to onWipe),
                    )
                    EmptyStateSection(
                        lifecycle = lifecycle,
                        onSaved = { refreshKey += 1 },
                        title = "Import a different key",
                        busy = busy,
                        onBusyChange = { busy = it },
                    )
                }
                ScreenMode.UNAVAILABLE -> {
                    RecoveryCard(
                        title = "Burner status unavailable",
                        body = "The burner's key or spending record could not be checked, or they don't " +
                            "match (a spending record with no key). Nothing signs until this is resolved. " +
                            "Try again; if it persists, wipe the burner.",
                        enabled = !busy,
                        actions = listOf("Try again" to { refreshKey += 1 }),
                    )
                    // A record that exists can always be wiped: wipe works over any record and a
                    // missing key counts as removed.
                    if (status?.recordPresent == true) {
                        RecoveryWipe(pubkey = pubkey, enabled = !busy, onWipe = onWipe)
                    }
                }
            }

            Spacer(Modifier.height(Spacing.xl))
        }
    }
}

/**
 * SecureWindow — sets [WindowManager.LayoutParams.FLAG_SECURE] on the
 * host Activity's window for the lifetime of the composable, then
 * clears it on dispose.
 *
 * **Why this matters:** without FLAG_SECURE, Android's screen recording
 * and (on rooted/test devices) screenshot APIs would capture the masked
 * input field's raw value out of the View hierarchy. The mask is a
 * visual layer only — the underlying TextField holds plaintext.
 *
 * The flag is set on the host [ComponentActivity] window. If the
 * composable is hosted outside an Activity (e.g. `@Preview`), the
 * effect is a no-op.
 */
@Composable
private fun SecureWindow() {
    val view = LocalView.current
    DisposableEffect(view) {
        val window = (view.context as? ComponentActivity)?.window
        window?.setFlags(
            WindowManager.LayoutParams.FLAG_SECURE,
            WindowManager.LayoutParams.FLAG_SECURE,
        )
        onDispose {
            window?.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
        }
    }
}

@Composable
private fun HeroBanner() {
    val shape = RoundedCornerShape(SeekerClawColors.CornerRadius)
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(SeekerClawColors.Error.copy(alpha = 0.10f), shape)
            .padding(Spacing.lg),
        verticalArrangement = Arrangement.spacedBy(Spacing.sm),
    ) {
        Text(
            text = "EXPERIMENTAL",
            fontFamily = RethinkSans,
            fontSize = 11.sp,
            fontWeight = FontWeight.ExtraBold,
            color = SeekerClawColors.Error,
        )
        // BAT-936: expanded with AI-agent risks. Caps live at the tool-arg
        // preflight layer (agent_pay USDC, solana_send SOL/USDC, solana_swap
        // SOL/USDC input); they don't bound what's inside the actual signed
        // transaction bytes — a tricked agent can still sign drain contracts,
        // SPL approvals, or arbitrary token transfers. Balance management is
        // the real safety rule, hence "only fund what you can afford to lose."
        Text(
            text = "Burner runs on Solana mainnet. Funds can be lost — treat as disposable. " +
                "SeekerClaw cannot recover this key. The agent can be tricked (prompt " +
                "injection, malicious contracts, model error) into signing transactions " +
                "you didn't intend. Caps limit SOL/USDC sends but cannot block every " +
                "case. Only fund what you can afford to lose.",
            fontFamily = RethinkSans,
            fontSize = 13.sp,
            color = SeekerClawColors.TextPrimary,
            lineHeight = 18.sp,
        )
    }
}

/* -------------------------------------------------------------------- */
/* Empty state                                                          */
/* -------------------------------------------------------------------- */

@Composable
private fun EmptyStateSection(
    lifecycle: BurnerWalletLifecycle,
    onSaved: () -> Unit,
    title: String = "Set up burner",
    // The screen's single operation gate: an import and a wipe / retire / reset never overlap,
    // so Finish wipe can't run against a key imported after the user saw the wipe target.
    busy: Boolean = false,
    onBusyChange: (Boolean) -> Unit = {},
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()

    var keyInput by remember { mutableStateOf("") }
    var testState by remember { mutableStateOf<ActionResult>(ActionResult.Idle) }
    // The 64-byte expanded form survives between Test and Save so we
    // don't re-import. Cleared aggressively on input change / save / wipe.
    var stagedExpanded by remember { mutableStateOf<ByteArray?>(null) }
    var stagedPubkey by remember { mutableStateOf<String?>(null) }
    var showClipboardAdvisory by remember { mutableStateOf(false) }

    // Reset stale test state if user edits the field.
    LaunchedEffect(keyInput) {
        if (testState !is ActionResult.Idle) testState = ActionResult.Idle
        // Editing always invalidates the staged-key snapshot.
        stagedExpanded?.let { java.util.Arrays.fill(it, 0.toByte()) }
        stagedExpanded = null
        stagedPubkey = null
    }

    CardSurface {
        // BAT-1247 M4: shared in-card label instead of a hand-rolled
        // bold-white header.
        InCardLabel(title)
        Spacer(Modifier.height(Spacing.sm))
        Text(
            text = "Paste a base58 private key or a Solana CLI JSON byte array. The key is encrypted on this device — Node never sees it.",
            fontFamily = RethinkSans,
            fontSize = 12.sp,
            color = SeekerClawColors.TextDim,
            lineHeight = 17.sp,
        )
        Spacer(Modifier.height(Spacing.lg))

        KeyInputField(
            value = keyInput,
            onValueChange = { keyInput = it },
            onPaste = { showClipboardAdvisory = true },
            isError = testState is ActionResult.Error,
        )

        if (showClipboardAdvisory) {
            Spacer(Modifier.height(Spacing.sm))
            ClipboardAdvisoryRow(
                onClear = {
                    val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                    cm.setPrimaryClip(ClipData.newPlainText("", ""))
                    Toast.makeText(context, "Clipboard cleared", Toast.LENGTH_SHORT).show()
                    showClipboardAdvisory = false
                },
            )
        }

        Spacer(Modifier.height(Spacing.lg))

        MorphActionButton(
            state = testState,
            idleLabel = "Test",
            enabled = keyInput.isNotBlank() && testState !is ActionResult.Loading,
            onClick = {
                testState = ActionResult.Loading
                scope.launch {
                    val outcome = withContext(Dispatchers.Default) {
                        KeyImporter.import(keyInput)
                    }
                    when (outcome) {
                        is KeyImporter.Result.Ok -> {
                            // Stage the canonical bytes for Save. We
                            // deliberately do NOT re-emit the import
                            // result text — it would echo derivation
                            // info that's just noise.
                            stagedExpanded?.let { java.util.Arrays.fill(it, 0.toByte()) }
                            stagedExpanded = outcome.expanded64.copyOf()
                            stagedPubkey = base58OrFallback(outcome.pubkey)
                            // Round-trip clear the temp KeyImporter
                            // result bytes.
                            java.util.Arrays.fill(outcome.expanded64, 0.toByte())
                            testState = ActionResult.Success("Will sign as ${truncatePubkey(stagedPubkey!!)}")
                        }
                        is KeyImporter.Result.Err -> {
                            testState = ActionResult.Error(humanizeError(outcome.code))
                        }
                    }
                }
            },
        )

        Spacer(Modifier.height(Spacing.md))

        PrimaryButton(
            onClick = {
                if (busy) return@PrimaryButton
                val expanded = stagedExpanded ?: return@PrimaryButton
                val pk = stagedPubkey ?: return@PrimaryButton
                onBusyChange(true)
                scope.launch {
                    // BAT-1735: import = ledger `importing` (new generation) → verified key
                    // store → `active`, under the vault lock, in an application-scoped job.
                    // import() zeroes the copy it is given; the local copy is zeroed in
                    // `finally`, so leaving the screen mid-import still clears it.
                    val copy = expanded.copyOf()
                    try {
                        val result = BurnerWalletLifecycle.runDetached { lifecycle.import(copy, pk) }.await()
                        if (result == BurnerWalletLifecycle.Result.Ok) {
                            Toast.makeText(context, "Burner saved", Toast.LENGTH_SHORT).show()
                            keyInput = ""
                            testState = ActionResult.Idle
                        } else {
                            testState = ActionResult.Error(lifecycleMessage(result, ""))
                        }
                        onSaved()
                    } finally {
                        java.util.Arrays.fill(expanded, 0.toByte())
                        stagedExpanded = null
                        stagedPubkey = null
                        onBusyChange(false)
                    }
                }
            },
            label = "Save burner",
            modifier = Modifier.fillMaxWidth(),
            enabled = stagedExpanded != null && !busy,
        )
    }
}

@Composable
private fun ClipboardAdvisoryRow(onClear: () -> Unit) {
    val shape = RoundedCornerShape(SeekerClawColors.CornerRadius)
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(SeekerClawColors.Warning.copy(alpha = 0.10f), shape)
            .padding(Spacing.md),
        verticalArrangement = Arrangement.spacedBy(Spacing.sm),
    ) {
        Text(
            text = "Your clipboard may still contain the key you pasted. Clear it before continuing.",
            fontFamily = RethinkSans,
            fontSize = 12.sp,
            color = SeekerClawColors.TextPrimary,
            lineHeight = 17.sp,
        )
        SecondaryButton(
            onClick = onClear,
            label = "Clear clipboard",
            modifier = Modifier.fillMaxWidth(),
        )
    }
}

/* -------------------------------------------------------------------- */
/* Configured state                                                     */
/* -------------------------------------------------------------------- */

@Composable
private fun ConfiguredStateSection(
    pubkey: String,
    status: CapEnforcer.CapStatus?,
    balances: SolanaBalanceFetcher.Balances?,
    balancesLoading: Boolean,
    onRefreshBalances: () -> Unit,
    onCapsChanged: (BurnerCaps) -> Unit,
    onWipe: () -> Unit,
    wipeEnabled: Boolean = true,
) {
    // Balances render as decimal strings when fetched, "balance unavailable"
    // when null (fetch never ran OR fetch failed). Loading state is hoisted
    // to the WalletStatusCard's refresh affordance — we don't replace the
    // values here so the previously-fetched balance remains visible during
    // refresh (avoids a UI flicker that reads as "balance went to zero").
    val balanceSol = balances
        ?.let { WalletAmountFormat.formatLamportsToSol(it.solLamports.toString()) }
        ?: "balance unavailable"
    val balanceUsdc = balances
        ?.let { WalletAmountFormat.formatMicroUnitsToUsdc(it.usdcMicrounits.toString()) }
        ?: "balance unavailable"

    val s = status
    val spentSol = s?.let { WalletAmountFormat.formatLamportsToSol(it.spentTodaySol) } ?: "0.00"
    val spentUsdc = s?.let { WalletAmountFormat.formatMicroUnitsToUsdc(it.spentTodayUsdc) } ?: "0.00"

    val remainingSol = s?.let { remaining(it.capDailySol, it.spentTodaySol, isSol = true) } ?: "0.00"
    val remainingUsdc = s?.let { remaining(it.capDailyUsdc, it.spentTodayUsdc, isSol = false) } ?: "0.00"

    WalletStatusCard(
        role = "Burner wallet",
        fullAddress = pubkey,
        balanceSol = balanceSol,
        balanceUsdc = balanceUsdc,
        spentTodaySol = spentSol,
        spentTodayUsdc = spentUsdc,
        remainingDailySol = remainingSol,
        remainingDailyUsdc = remainingUsdc,
        onRefresh = onRefreshBalances,
        isRefreshing = balancesLoading,
    )

    // BAT-936: Funding card placed BEFORE caps. A user who just pasted a
    // burner key needs to know HOW TO FUND it before they think about
    // caps; pre-936 the funding address was buried below the caps editor,
    // which was wrong sequencing for the first-time path.
    val fundingContext = LocalContext.current
    val fundingHaptic = LocalHapticFeedback.current
    CardSurface {
        // BAT-1247 M4: label INSIDE a card is InCardLabel, not the
        // page-level section header.
        InCardLabel("Funding")
        Spacer(Modifier.height(Spacing.sm))
        Text(
            text = "Send SOL or USDC from your main wallet to the address below. Tap to copy.",
            fontFamily = RethinkSans,
            fontSize = 12.sp,
            color = SeekerClawColors.TextDim,
            lineHeight = 17.sp,
        )
        Spacer(Modifier.height(Spacing.sm))
        // Full pubkey, tap-to-copy. Reuses the WalletStatusCard helper so
        // the Toast wording + clipboard label are consistent across both
        // copy surfaces (truncated form in the status card header, full
        // form here in the funding card).
        Text(
            text = pubkey,
            fontFamily = FontFamily.Monospace,
            fontSize = 12.sp,
            color = SeekerClawColors.TextPrimary,
            modifier = Modifier
                .fillMaxWidth()
                .clickable {
                    copyToClipboard(fundingContext, pubkey, "Burner wallet")
                    fundingHaptic.performHapticFeedback(HapticFeedbackType.LongPress)
                },
        )
        // TODO(BAT-582-followup): render a QR code for [pubkey] once a
        //   QR generator is wired in via build.gradle.kts. zxing-core is
        //   declared in libs.versions.toml but not yet an active app
        //   dependency, and Phase 3 ships under a no-new-deps rule.
    }

    val initialCaps = remember(s) {
        BurnerCaps(
            perTxSol = s?.let { WalletAmountFormat.formatLamportsToSol(it.capPerTxSol) }?.takeIf { it != "0.00" } ?: "",
            dailySol = s?.let { WalletAmountFormat.formatLamportsToSol(it.capDailySol) }?.takeIf { it != "0.00" } ?: "",
            perTxUsdc = s?.let { WalletAmountFormat.formatMicroUnitsToUsdc(it.capPerTxUsdc) }?.takeIf { it != "0.00" } ?: "",
            dailyUsdc = s?.let { WalletAmountFormat.formatMicroUnitsToUsdc(it.capDailyUsdc) }?.takeIf { it != "0.00" } ?: "",
        )
    }

    CardSurface {
        CapsConfigSection(
            initial = initialCaps,
            onSave = onCapsChanged,
        )
    }

    CardSurface {
        DangerZoneSection(
            burnerAddress = pubkey,
            onWipeClick = onWipe,
            enabled = wipeEnabled,
        )
    }
}

/* -------------------------------------------------------------------- */
/* Helpers                                                              */
/* -------------------------------------------------------------------- */

private fun remaining(capAtomic: String, spentAtomic: String, isSol: Boolean): String {
    val cap = parseBigIntOrNull(capAtomic) ?: return "0.00"
    val spent = parseBigIntOrNull(spentAtomic) ?: BigInteger.ZERO
    val raw = cap - spent
    val rem = if (raw < BigInteger.ZERO) BigInteger.ZERO else raw
    return if (isSol) WalletAmountFormat.formatLamportsToSol(rem)
    else WalletAmountFormat.formatMicroUnitsToUsdc(rem)
}

private fun parseBigIntOrNull(s: String?): BigInteger? {
    if (s.isNullOrBlank()) return null
    return try { BigInteger(s) } catch (_: Exception) { null }
}

private fun base58OrFallback(pubkey: ByteArray): String {
    return try {
        org.sol4k.Base58.encode(pubkey)
    } catch (_: Exception) {
        pubkey.joinToString("") { "%02x".format(it) }
    }
}

private fun truncatePubkey(pubkey: String): String {
    if (pubkey.length <= 12) return pubkey
    return "${pubkey.take(4)}…${pubkey.takeLast(4)}"
}

private fun humanizeError(code: String): String = when (code) {
    "invalid_key_length" -> "Wrong key length (need 32 or 64 bytes)"
    "invalid_key_format" -> "Couldn't parse — paste base58 or [1,2,3,…] JSON"
    "invalid_keypair_pubkey_mismatch" -> "Key/pubkey mismatch (corrupt export?)"
    else -> "Test failed ($code)"
}

/**
 * Persist new caps via [CapEnforcer.setCaps]. Decimal user input is
 * converted to atomic units here (the boundary). Parse failures surface
 * via Toast — caller still bumps the refresh key so the UI re-reads
 * whatever did persist.
 */
private suspend fun saveCaps(
    context: Context,
    capEnforcer: CapEnforcer,
    caps: BurnerCaps,
) {
    val perTxSolAtomic = parseOrToast(context, caps.perTxSol, "per-tx SOL", isSol = true) ?: return
    val dailySolAtomic = parseOrToast(context, caps.dailySol, "daily SOL", isSol = true) ?: return
    val perTxUsdcAtomic = parseOrToast(context, caps.perTxUsdc, "per-tx USDC", isSol = false) ?: return
    val dailyUsdcAtomic = parseOrToast(context, caps.dailyUsdc, "daily USDC", isSol = false) ?: return

    val ok = withContext(Dispatchers.IO) {
        capEnforcer.setCaps(
            capPerTxSol = perTxSolAtomic.toString(),
            capPerTxUsdc = perTxUsdcAtomic.toString(),
            capDailySol = dailySolAtomic.toString(),
            capDailyUsdc = dailyUsdcAtomic.toString(),
        )
    }
    val msg = when (ok) {
        CapEnforcer.CapsResult.Saved -> "Caps saved"
        is CapEnforcer.CapsResult.Refused -> when (ok.reason) {
            CapEnforcer.Reasons.LIFECYCLE_INCOMPLETE -> "Caps not saved: finish the wipe or import first"
            CapEnforcer.Reasons.LEDGER_UNREADABLE -> "Caps not saved: the spending record is unreadable"
            else -> "Caps not saved (${ok.reason})"
        }
        is CapEnforcer.CapsResult.Failed ->
            if (ok.code == CapEnforcer.Reasons.LEDGER_BUSY) "Caps not saved: busy, try again" else "Caps could not be saved"
        else -> "Caps could not be saved"
    }
    Toast.makeText(context, msg, Toast.LENGTH_SHORT).show()
}

private fun parseOrToast(
    context: Context,
    decimal: String,
    label: String,
    isSol: Boolean,
): BigInteger? {
    if (decimal.isBlank()) return BigInteger.ZERO
    val atomic = if (isSol) WalletAmountFormat.parseSolToLamports(decimal)
    else WalletAmountFormat.parseUsdcToMicroUnits(decimal)
    if (atomic == null) {
        Toast.makeText(
            context,
            "Invalid $label: $decimal — use a decimal like 0.05 (no commas, no scientific notation)",
            Toast.LENGTH_LONG,
        ).show()
        return null
    }
    return atomic
}

/* -------------------------------------------------------------------- */
/* BAT-1735: lifecycle modes and recovery                               */
/* -------------------------------------------------------------------- */

private enum class ScreenMode {
    EMPTY, CONFIGURED, WIPE_INCOMPLETE, IMPORT_INCOMPLETE, RECORD_MISSING, UNREADABLE, RETIRED, UNAVAILABLE,
}

/**
 * The screen mode from the spending record's state first, the key second. Today's v2.4.0 code
 * chose on `pubkey` alone, which mid-wipe showed the empty "Set up burner" screen.
 */
private fun screenMode(pubkey: String?, status: CapEnforcer.CapStatus?): ScreenMode {
    val s = status ?: return ScreenMode.UNAVAILABLE
    return when (s.ledger) {
        CapEnforcer.LedgerStatus.UNREADABLE -> ScreenMode.UNREADABLE
        CapEnforcer.LedgerStatus.RECORD_MISSING -> ScreenMode.RECORD_MISSING
        CapEnforcer.LedgerStatus.RETIRED -> ScreenMode.RETIRED
        CapEnforcer.LedgerStatus.UNAVAILABLE -> ScreenMode.UNAVAILABLE
        CapEnforcer.LedgerStatus.LIFECYCLE_INCOMPLETE ->
            if (s.lifecycle == BurnerCapsState.Lifecycle.WIPING) ScreenMode.WIPE_INCOMPLETE else ScreenMode.IMPORT_INCOMPLETE
        else -> if (pubkey != null) ScreenMode.CONFIGURED else ScreenMode.EMPTY
    }
}

/** User-facing text for a lifecycle outcome. */
private fun lifecycleMessage(r: BurnerWalletLifecycle.Result, okMsg: String): String = when (r) {
    BurnerWalletLifecycle.Result.Ok -> okMsg
    BurnerWalletLifecycle.Result.Busy -> "Another burner operation is running. Try again."
    is BurnerWalletLifecycle.Result.Refused -> when (r.reason) {
        BurnerWalletLifecycle.Reasons.WIPE_INCOMPLETE -> "Finish the wipe before importing a key"
        BurnerWalletLifecycle.Reasons.RETIRED_KEY -> "This key was retired and can't be imported again. Use a different key."
        BurnerWalletLifecycle.Reasons.STALE -> "The burner changed since this screen loaded. Check it and try again."
        BurnerWalletLifecycle.Reasons.KEY_UNREADABLE ->
            "The burner key can't be read, so a new spending record can't be tied to it. Wipe the burner instead."
        BurnerWalletLifecycle.Reasons.RETIRED_KEY_UNKNOWN ->
            "The retired key couldn't be identified, so no key can be imported until it is removed. Tap Finish wipe."
        BurnerWalletLifecycle.Reasons.RECORD_MISSING -> "The spending record is missing: start a new record or wipe first"
        BurnerWalletLifecycle.Reasons.LEDGER_UNREADABLE -> "The spending record is unreadable: reset it or wipe first"
        else -> "Not done (${r.reason}). Try again."
    }
    is BurnerWalletLifecycle.Result.Failed -> when {
        r.code == "wipe_unconfirmed" ->
            "Wipe incomplete: the key could not be confirmed removed. Nothing will sign. Tap Finish wipe."
        r.stage == "key" -> "Saving the key failed. Nothing will sign until you import it again or wipe."
        else -> "Not finished: the change could not be confirmed on storage. Try again."
    }
}

@Composable
private fun RecoveryCard(
    title: String,
    body: String,
    enabled: Boolean,
    actions: List<Pair<String, () -> Unit>>,
) {
    CardSurface {
        InCardLabel(title)
        Spacer(Modifier.height(Spacing.sm))
        Text(
            text = body,
            fontFamily = RethinkSans,
            fontSize = 12.sp,
            color = SeekerClawColors.TextDim,
            lineHeight = 17.sp,
        )
        actions.forEachIndexed { i, (label, onClick) ->
            Spacer(Modifier.height(Spacing.md))
            if (i == 0) {
                PrimaryButton(onClick = onClick, label = label, modifier = Modifier.fillMaxWidth(), enabled = enabled)
            } else {
                SecondaryButton(onClick = onClick, label = label, modifier = Modifier.fillMaxWidth(), enabled = enabled)
            }
        }
    }
}

/** The Wipe action in a recovery mode, behind the usual confirmation. */
@Composable
private fun RecoveryWipe(pubkey: String?, enabled: Boolean, onWipe: () -> Unit) {
    CardSurface {
        DangerZoneSection(
            burnerAddress = pubkey ?: "(key unreadable)",
            onWipeClick = onWipe,
            enabled = enabled,
        )
    }
}

/** "Spending enabled at 00:00 UTC", shown after a spending-record reset (C3). */
@Composable
private fun RecoveryHoldBanner(untilMs: Long) {
    val shape = RoundedCornerShape(SeekerClawColors.CornerRadius)
    val time = java.time.format.DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm 'UTC'")
        .withZone(java.time.ZoneOffset.UTC)
        .format(java.time.Instant.ofEpochMilli(untilMs))
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(SeekerClawColors.Warning.copy(alpha = 0.10f), shape)
            .padding(Spacing.md),
    ) {
        Text(
            text = "Burner spending is enabled at $time. Caps you save now apply from then.",
            fontFamily = RethinkSans,
            fontSize = 12.sp,
            color = SeekerClawColors.TextPrimary,
            lineHeight = 17.sp,
        )
    }
}

@Composable
private fun RecordResetDialog(
    title: String,
    pubkey: String?,
    onConfirm: () -> Unit,
    onDismiss: () -> Unit,
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = {
            Text(
                text = title,
                fontFamily = RethinkSans,
                fontWeight = FontWeight.Bold,
                fontSize = 16.sp,
                color = SeekerClawColors.TextPrimary,
            )
        },
        text = {
            Column {
                Text(
                    text = "Caps go to 0 and burner spending stays off until 00:00 UTC, so a lost record " +
                        "never hands out a second full day's budget. The key is kept. To remove the key " +
                        "instead, cancel and use Wipe.",
                    fontFamily = RethinkSans,
                    fontSize = 13.sp,
                    color = SeekerClawColors.TextSecondary,
                    lineHeight = 20.sp,
                )
                Spacer(Modifier.height(Spacing.md))
                Text(
                    text = "Burner address",
                    fontFamily = RethinkSans,
                    fontSize = 11.sp,
                    color = SeekerClawColors.TextDim,
                )
                Text(
                    text = pubkey ?: "(key unreadable)",
                    fontFamily = FontFamily.Monospace,
                    fontSize = 12.sp,
                    color = SeekerClawColors.TextPrimary,
                )
            }
        },
        confirmButton = {
            TextButton(onClick = onConfirm) {
                Text("Reset", fontFamily = RethinkSans, fontWeight = FontWeight.Bold, color = SeekerClawColors.Error)
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) {
                Text("Cancel", fontFamily = RethinkSans, color = SeekerClawColors.TextSecondary)
            }
        },
        containerColor = SeekerClawColors.Surface,
        shape = RoundedCornerShape(SeekerClawColors.CornerRadius),
    )
}
