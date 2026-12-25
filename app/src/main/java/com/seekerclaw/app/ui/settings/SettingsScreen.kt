package com.seekerclaw.app.ui.settings

import android.Manifest
import android.app.Activity
import android.app.NotificationManager
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.PowerManager
import android.provider.Settings
import android.widget.Toast
import androidx.activity.compose.ManagedActivityResultLauncher
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.expandVertically
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.RadioButton
import androidx.compose.material3.RadioButtonDefaults
import com.seekerclaw.app.config.BuildProvenance
import com.seekerclaw.app.config.MainPrefs
import com.seekerclaw.app.ui.components.SeekerClawSwitch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.font.FontFamily
import com.seekerclaw.app.ui.theme.RethinkSans
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Edit
import androidx.compose.material.icons.filled.ExpandLess
import androidx.compose.material.icons.filled.ExpandMore
import androidx.compose.material.icons.filled.QrCodeScanner
import androidx.compose.material.icons.filled.Warning
import androidx.compose.material.icons.outlined.Info
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import com.seekerclaw.app.config.ConfigClaimImport
import com.seekerclaw.app.config.ConfigClaimImporter
import com.seekerclaw.app.config.ConfigManager
import com.seekerclaw.app.config.ModelRegistry
import com.seekerclaw.app.config.availableModels
import com.seekerclaw.app.config.providerById
import com.seekerclaw.app.config.searchProviderById
import com.seekerclaw.app.qr.QrScannerActivity
import com.seekerclaw.app.service.SeekerClawService
import com.seekerclaw.app.solana.SolanaAuthActivity
import com.seekerclaw.app.solana.SolanaWalletManager
import com.seekerclaw.app.ui.theme.SeekerClawColors
import com.seekerclaw.app.util.Analytics
import com.seekerclaw.app.util.LogCollector
import com.seekerclaw.app.util.LogLevel
import com.seekerclaw.app.BuildConfig
import com.seekerclaw.app.SeekerClawApplication
import com.seekerclaw.app.bridge.burner.BurnerBridgeEndpoints
import com.seekerclaw.app.data.wallet.EncryptedPrefsKeyVault
import com.seekerclaw.app.data.wallet.KeyFileState
import com.seekerclaw.app.ui.components.CardSurface
import com.seekerclaw.app.ui.components.DangerButton
import com.seekerclaw.app.ui.components.DangerOutlineButton
import com.seekerclaw.app.ui.components.PrimaryButton
import com.seekerclaw.app.ui.components.SecondaryButton
import com.seekerclaw.app.ui.components.SectionLabel
import com.seekerclaw.app.ui.components.ConfigField
import com.seekerclaw.app.ui.components.InfoDialog
import com.seekerclaw.app.ui.components.InfoRow
import com.seekerclaw.app.ui.components.PageSectionHeader
import com.seekerclaw.app.ui.components.cornerGlowBorder
import com.seekerclaw.app.ui.settings.wallet.offersBurnerSetUp
import com.seekerclaw.app.ui.theme.Sizing
import com.seekerclaw.app.ui.theme.Spacing
import com.seekerclaw.app.ui.theme.TypeScale
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.File
import java.util.Date

@Composable
fun SettingsScreen(
    onRunSetupAgain: () -> Unit = {},
    onNavigateToAiConfig: () -> Unit = {},
    onNavigateToChannelConfig: () -> Unit = {},
    onNavigateToSearchConfig: () -> Unit = {},
    onNavigateToMcpConfig: () -> Unit = {},
    onNavigateToEnvVars: () -> Unit = {},
    onNavigateToBurnerWallet: () -> Unit = {},
) {
    val context = LocalContext.current
    // Observe configVersion so UI refreshes when bridge saves owner ID (auto-detect)
    val configVer by ConfigManager.configVersion
    var config by remember(configVer) { mutableStateOf(ConfigManager.loadConfig(context)) }
    // BAT-681: track whether the burner wallet is configured so the
    // Settings → Solana Wallet section can show "Set Up Burner Wallet"
    // (unconfigured) vs "Manage Burner Wallet" (configured), parallel
    // to the state-aware iOS Settings pattern.
    //
    // R-pr374-r1-1 (Copilot review): drive the state from a successful
    // `getPubkey()` probe, NOT `isConfigured()`. The latter only checks
    // file existence — a key file could exist but be undecryptable
    // (Keystore wipe, restore-from-backup, etc.) which would make
    // Settings show "Manage" while BurnerWalletScreen renders empty.
    // The pubkey probe matches what BurnerWalletScreen itself gates on,
    // so the two surfaces stay in agreement.
    //
    // BAT-1790: BurnerWalletScreen no longer renders empty for a key that
    // is there but can't be read, or whose file can't be checked (it says so
    // and offers Wipe). "Set Up" therefore needs a confirmed missing key
    // file (`offersBurnerSetUp`); every other case reads "Manage" here too.
    //
    // R-pr374-r1-2: remember a single keyVault instance; reused for the
    // initial probe AND the ON_RESUME refresh below, no reallocation
    // on each lifecycle event.
    // R-pr374-r5-1: use short names via imports (added at the top of
    // the file) for EncryptedPrefsKeyVault, BurnerBridgeEndpoints, and
    // CancellationException. Matches the rest of SettingsScreen.kt
    // which relies on imports rather than fully-qualified inline refs.
    val burnerKeyVault = remember { EncryptedPrefsKeyVault(context.applicationContext) }
    // Probe result: pubkey when burner is configured AND decryptable;
    // null otherwise. Drives both the button state (`burnerConfigured`
    // derived below) AND the optional Address row that mirrors the
    // Main Wallet's.
    var burnerPubkey by remember { mutableStateOf<String?>(null) }
    var burnerKeyFile by remember { mutableStateOf(KeyFileState.UNKNOWN) }
    val burnerConfigured: Boolean = !offersBurnerSetUp(burnerPubkey, burnerKeyFile)
    // Bumped from ON_RESUME below to re-probe after the user returns
    // from BurnerWalletScreen (import / wipe flow). R-pr374-r2-2:
    // primitive IntState matches `mcpServerCount` and other counters
    // in this file — avoids the boxed-Int allocation `mutableStateOf(0)`
    // would create.
    var burnerProbeKey by remember { mutableIntStateOf(0) }
    LaunchedEffect(burnerProbeKey) {
        // Before the slower decrypt, so a phone with no burner gets "Set Up" right away.
        burnerKeyFile = withContext(Dispatchers.IO) {
            EncryptedPrefsKeyVault.keyFileStateAt(
                context.applicationContext.filesDir,
                BurnerBridgeEndpoints.BURNER_ID,
            )
        }
        val pk = withContext(Dispatchers.IO) {
            try {
                burnerKeyVault.getPubkey(BurnerBridgeEndpoints.BURNER_ID)
            } catch (ce: CancellationException) {
                // R-pr374-r2-1: CancellationException is how Kotlin
                // coroutines signal cooperative cancellation. Catching
                // it under the generic `Exception` branch below would
                // swallow the cancel and let this LaunchedEffect's
                // coroutine survive past the composable's disposal
                // (and delay any structured-concurrency parent that's
                // waiting on this to finish). Re-throw so cancellation
                // propagates normally.
                throw ce
            } catch (_: Exception) {
                null
            }
        }
        burnerPubkey = pk
    }

    var autoStartOnBoot by remember {
        mutableStateOf(ConfigManager.getAutoStartOnBoot(context))
    }
    var analyticsEnabled by remember {
        mutableStateOf(Analytics.isEnabled(context))
    }
    var keepScreenOn by remember {
        mutableStateOf(ConfigManager.getKeepScreenOn(context))
    }

    // Battery optimization state — refresh when returning from system settings
    val powerManager = context.getSystemService(Context.POWER_SERVICE) as PowerManager
    var batteryOptimizationDisabled by remember {
        mutableStateOf(powerManager.isIgnoringBatteryOptimizations(context.packageName))
    }

    // Permission states
    var hasLocationPermission by remember {
        mutableStateOf(ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED)
    }
    var hasCameraPermission by remember {
        mutableStateOf(ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED)
    }
    var hasContactsPermission by remember {
        mutableStateOf(ContextCompat.checkSelfPermission(context, Manifest.permission.READ_CONTACTS) == PackageManager.PERMISSION_GRANTED)
    }
    // BAT-1409 P1-H: the agent's SMS and calls are notification drafts, so notifications replace
    // the old SMS / Phone Calls permission rows.
    var draftNotificationsOn by remember { mutableStateOf(draftNotificationsReady(context)) }

    val locationLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { hasLocationPermission = it }
    val cameraLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { hasCameraPermission = it }
    val contactsLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { hasContactsPermission = it }
    val notificationLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) {
        draftNotificationsOn = draftNotificationsReady(context)
    }

    val lifecycleOwner = LocalLifecycleOwner.current
    DisposableEffect(lifecycleOwner) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) {
                // Reload config (cross-process: bridge may have saved owner ID)
                config = ConfigManager.loadConfig(context)
                batteryOptimizationDisabled = powerManager.isIgnoringBatteryOptimizations(context.packageName)
                hasLocationPermission = ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
                hasCameraPermission = ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED
                hasContactsPermission = ContextCompat.checkSelfPermission(context, Manifest.permission.READ_CONTACTS) == PackageManager.PERMISSION_GRANTED
                draftNotificationsOn = draftNotificationsReady(context)
                // BAT-681: re-probe the burner pubkey on resume so the
                // Set Up / Manage label flips immediately after the user
                // imports a key or wipes it in the BurnerWalletScreen
                // sub-flow. Bumping the key drives the LaunchedEffect
                // above; the IO-thread probe runs off the main thread.
                burnerProbeKey++
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }
    var showRunSetupDialog by remember { mutableStateOf(false) }
    var showResetDialog by remember { mutableStateOf(false) }
    // BAT-1157: the reset runs in ResetRunner (process scope) so it survives leaving this screen;
    // its outcome comes back here. A reset that did not finish is shown with a Retry.
    var resetProblem by remember { mutableStateOf<String?>(null) }
    val resetResult by ResetRunner.result.collectAsState()
    LaunchedEffect(resetResult) {
        when (val r = resetResult) {
            null -> Unit
            ConfigManager.ResetResult.Done -> {
                ResetRunner.consume()
                onRunSetupAgain()
            }
            is ConfigManager.ResetResult.Partial -> {
                ResetRunner.consume()
                resetProblem = describeResetProblem(r)
            }
            is ConfigManager.ResetResult.Failed -> {
                ResetRunner.consume()
                resetProblem = "Reset didn't run, so nothing was changed. Try again."
            }
        }
    }
    var showClearMemoryDialog by remember { mutableStateOf(false) }
    var showImportDialog by remember { mutableStateOf(false) }
    var showApplyConfigDialog by remember { mutableStateOf(false) }
    var showRestartDialog by remember { mutableStateOf(false) }
    var isConfigImporting by remember { mutableStateOf(false) }
    var configImportError by remember { mutableStateOf<String?>(null) }
    var pendingConfigImport by remember { mutableStateOf<ConfigClaimImport?>(null) }

    var editField by remember { mutableStateOf<String?>(null) }
    var editLabel by remember { mutableStateOf("") }
    var editValue by remember { mutableStateOf("") }

    // MCP server count (for ConfigField display) — load off main thread to avoid jank
    var mcpServerCount by remember { mutableIntStateOf(0) }
    LaunchedEffect(configVer) {
        mcpServerCount = withContext(Dispatchers.IO) {
            ConfigManager.loadMcpServers(context).size
        }
    }

    // Env var count (for ConfigField display) — load off main thread to avoid jank
    var envVarCount by remember { mutableIntStateOf(0) }
    LaunchedEffect(configVer) {
        envVarCount = withContext(Dispatchers.IO) {
            ConfigManager.loadEnvVars(context).size
        }
    }

    // Wallet connect state
    var walletAddress by remember { mutableStateOf(ConfigManager.getWalletAddress(context)) }
    var isConnecting by remember { mutableStateOf(false) }
    var walletError by remember { mutableStateOf<String?>(null) }
    var walletRequestId by remember { mutableStateOf<String?>(null) }

    val walletLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { _ ->
        isConnecting = false
        // SolanaAuthActivity saves address to ConfigManager on success — just re-read
        val newAddress = ConfigManager.getWalletAddress(context)
        if (newAddress != null) {
            walletAddress = newAddress
            walletError = null
        } else {
            // Read result file for specific error
            val reqId = walletRequestId
            if (reqId != null) {
                try {
                    val resultFile = File(context.filesDir, "${SolanaAuthActivity.RESULTS_DIR}/$reqId.json")
                    if (resultFile.exists()) {
                        val result = JSONObject(resultFile.readText())
                        val error = result.optString("error", "")
                        walletError = if (error.isNotBlank()) error else "Connection cancelled"
                        resultFile.delete()
                    } else {
                        walletError = "Connection cancelled"
                    }
                } catch (_: Exception) {
                    walletError = "Connection failed"
                }
            } else {
                walletError = "Connection cancelled"
            }
        }
        walletRequestId = null
    }

    val exportLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.CreateDocument("application/zip")
    ) { uri ->
        if (uri != null) {
            val success = ConfigManager.exportMemory(context, uri)
            Toast.makeText(
                context,
                if (success) "Memory exported successfully" else "Export failed",
                Toast.LENGTH_SHORT
            ).show()
        }
    }

    val importLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.OpenDocument()
    ) { uri ->
        if (uri != null) {
            val success = ConfigManager.importMemory(context, uri)
            Toast.makeText(
                context,
                if (success) "Memory imported. Restart agent to apply."
                else "Import failed. Ensure the file is a valid SeekerClaw backup.",
                Toast.LENGTH_LONG
            ).show()
        }
    }

    val scope = rememberCoroutineScope()

    val skillsExportLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.CreateDocument("application/zip")
    ) { uri ->
        if (uri != null) {
            scope.launch {
                val success = withContext(Dispatchers.IO) { ConfigManager.exportUserSkills(context, uri) }
                Analytics.featureUsed("skills_bulk_exported")
                Toast.makeText(
                    context,
                    if (success) "Skills exported" else "No added skills to export",
                    Toast.LENGTH_SHORT,
                ).show()
            }
        }
    }

    val skillsImportLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.OpenDocument()
    ) { uri ->
        if (uri != null) {
            scope.launch {
                val count = withContext(Dispatchers.IO) { ConfigManager.importUserSkills(context, uri) }
                Analytics.featureUsed("skills_imported")
                if (count > 0) {
                    Toast.makeText(
                        context,
                        "Imported $count skill${if (count > 1) "s" else ""}",
                        Toast.LENGTH_SHORT,
                    ).show()
                } else {
                    Toast.makeText(
                        context,
                        if (count == 0) "No skills found in file" else "Import failed",
                        Toast.LENGTH_SHORT,
                    ).show()
                }
            }
        }
    }

    val qrConfigLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val qrError = result.data?.getStringExtra(QrScannerActivity.EXTRA_ERROR)
        if (!qrError.isNullOrBlank()) {
            configImportError = qrError
            Toast.makeText(context, qrError, Toast.LENGTH_SHORT).show()
            return@rememberLauncherForActivityResult
        }
        if (result.resultCode != Activity.RESULT_OK) return@rememberLauncherForActivityResult

        val qrText = result.data?.getStringExtra(QrScannerActivity.EXTRA_QR_TEXT)
        if (qrText.isNullOrBlank()) {
            configImportError = "No QR data received"
            Toast.makeText(context, "No QR data received", Toast.LENGTH_SHORT).show()
            return@rememberLauncherForActivityResult
        }

        isConfigImporting = true
        configImportError = null
        scope.launch {
            val importResult = ConfigClaimImporter.fetchFromQr(qrText)
            isConfigImporting = false
            importResult.onSuccess { imported ->
                pendingConfigImport = imported
                showApplyConfigDialog = true
            }.onFailure { err ->
                configImportError = err.message ?: "Config import failed"
                Toast.makeText(context, configImportError, Toast.LENGTH_LONG).show()
            }
        }
    }

    // Fields the `:node` process re-reads live without a service restart.
    // Two routes feed this set:
    //   1. agent_settings.json overlay — main.js (heartbeat) and ai.js
    //      (maxStepsPerTurn) read these per-turn from the workspace
    //      overlay file written by ConfigManager.writeAgentSettingsJson.
    //   2. agent_preferences.json (BAT-515) — agent-preferences.js
    //      `getAgentName()` / `getSearchProvider()` read this per-call
    //      from the CrossProcessStore-backed file. saveConfig dual-writes
    //      to AgentPreferencesStore, the Settings UI provider switch
    //      writes to it directly via the BAT-549 R14/R17/R24 optimistic
    //      pattern.
    // R3 Copilot: header comment kept in sync with both routes so a
    // future field addition to either store doesn't accidentally
    // get classified by the obsolete "agent_settings.json" wording.
    val liveUpdateFields = setOf(
        "maxStepsPerTurn",            // → agent_settings.json overlay
        "heartbeatIntervalMinutes",   // → agent_settings.json overlay
        "agentName",                  // → agent_preferences.json (BAT-515)
        "searchProvider",             // → agent_preferences.json (BAT-515)
    )

    fun saveField(field: String, value: String) {
        val saved = ConfigManager.updateConfigField(context, field, value)
        config = ConfigManager.loadConfig(context)
        if (!saved) {
            // BAT-1661 (CodeRabbit on 444ba220): a save can now be refused with nothing written
            // (the model-selection lock was busy). Say so; no restart prompt for a save that
            // did not happen.
            android.widget.Toast.makeText(
                context,
                SettingsHelpTexts.SAVE_FAILED_TOAST,
                android.widget.Toast.LENGTH_LONG,
            ).show()
            return
        }
        if (field !in liveUpdateFields) {
            showRestartDialog = true
        }
    }

    val authTypeLabel = if (config?.authType == "setup_token") "Pro/Max Setup Token" else "API Key"
    val maskedApiKey = config?.anthropicApiKey?.let { key ->
        if (key.isBlank()) "Not set"
        else if (key.length > 12) "${key.take(8)}${"*".repeat(8)}${key.takeLast(4)}" else "*".repeat(key.length)
    } ?: "Not set"
    val maskedSetupToken = config?.setupToken?.let { token ->
        if (token.isBlank()) "Not set"
        else if (token.length > 12) "${token.take(8)}${"*".repeat(8)}${token.takeLast(4)}" else "*".repeat(token.length)
    } ?: "Not set"
    val maskedBotToken = config?.telegramBotToken?.let { token ->
        if (token.isBlank()) "Not set"
        else if (token.length > 10) "${token.take(6)}${"*".repeat(8)}${token.takeLast(4)}"
        else "*".repeat(token.length)
    } ?: "Not set"

    val shape = RoundedCornerShape(SeekerClawColors.CornerRadius)

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(SeekerClawColors.Background)
            .padding(20.dp)
            .verticalScroll(rememberScrollState()),
    ) {
        Text(
            text = "Settings",
            fontFamily = RethinkSans,
            fontSize = 24.sp,
            fontWeight = FontWeight.Bold,
            color = SeekerClawColors.TextPrimary,
        )

        Spacer(modifier = Modifier.height(28.dp))

        // Configuration
        CollapsibleSection("Configuration", initiallyExpanded = true) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(SeekerClawColors.Surface, shape)
                    .cornerGlowBorder(),
            ) {
                // BAT-1247: show the live provider/model/auth summary instead of
                // the static "Provider, Model, Keys" placeholder. Composed from
                // config state this screen already loads — display names only,
                // never key material. Falls back to the old string when config
                // is absent (fresh install / pre-setup).
                ConfigField(
                    label = "AI Configuration",
                    value = config?.let { cfg ->
                        val providerName = providerById(cfg.provider).displayName
                        val modelName = ModelRegistry.modelDisplayName(cfg.displayModel)
                        val aiAuthLabel = when (cfg.provider) {
                            "claude" -> if (cfg.authType == "setup_token") "Setup token" else "API key"
                            "openai", "xai" -> if (cfg.authType == "oauth") "OAuth" else "API key"
                            else -> "API key"
                        }
                        "$providerName · $modelName · $aiAuthLabel"
                    } ?: "Provider, Model, Keys",
                    onClick = onNavigateToAiConfig,
                    info = "Select AI provider, configure model and API credentials.",
                )
                ConfigField(
                    label = "Channel",
                    value = if (config?.channel == "discord") "Discord" else "Telegram",
                    onClick = onNavigateToChannelConfig,
                    info = "Select messaging channel and configure bot credentials.",
                )
                ConfigField(
                    label = "Agent Name",
                    value = config?.agentName?.ifBlank { "SeekerClaw" } ?: "SeekerClaw",
                    onClick = {
                        editField = "agentName"
                        editLabel = "Agent Name"
                        editValue = config?.agentName ?: ""
                    },
                    info = SettingsHelpTexts.AGENT_NAME,
                )
                ConfigField(
                    label = "Heartbeat Interval",
                    value = "Every ${config?.heartbeatIntervalMinutes ?: 30} minutes",
                    onClick = {
                        editField = "heartbeatIntervalMinutes"
                        // BAT-1247: dialog title becomes "Edit Heartbeat Interval";
                        // the field itself is labeled "Minutes" with "5–120" as
                        // supporting text (see the edit dialog below) so title and
                        // field label no longer repeat word-for-word.
                        editLabel = "Heartbeat Interval"
                        editValue = (config?.heartbeatIntervalMinutes ?: 30).toString()
                    },
                    info = SettingsHelpTexts.HEARTBEAT_INTERVAL,
                )
                ConfigField(
                    label = "Max Agent Steps Per Turn",
                    value = "${config?.maxStepsPerTurn ?: 35} steps",
                    onClick = {
                        editField = "maxStepsPerTurn"
                        editLabel = "Max Agent Steps Per Turn (10–100)"
                        editValue = (config?.maxStepsPerTurn ?: 35).toString()
                    },
                    info = SettingsHelpTexts.MAX_STEPS_PER_TURN,
                )
                // BAT-1247: a not-configured provider renders its value in
                // Warning amber instead of masquerading as configured.
                val searchConfigured = (config?.activeSearchApiKey ?: "").isNotBlank()
                ConfigField(
                    label = "Search Provider",
                    value = searchProviderById(config?.searchProvider ?: "brave").displayName +
                        if (!searchConfigured) " (not configured)" else "",
                    onClick = onNavigateToSearchConfig,
                    info = SettingsHelpTexts.SEARCH_PROVIDER,
                    showDivider = true,
                    valueColor = if (searchConfigured) SeekerClawColors.TextPrimary else SeekerClawColors.Warning,
                )
                ConfigField(
                    label = "MCP Servers",
                    value = "$mcpServerCount server${if (mcpServerCount != 1) "s" else ""} configured",
                    onClick = onNavigateToMcpConfig,
                    info = SettingsHelpTexts.MCP_SERVERS,
                    showDivider = true,
                )
                // BAT-1247: standard info dialog like the sibling rows. The info
                // icon also equalizes the label-row height with the MCP row above
                // (the IconButton's touch target set the two rows' label-to-value
                // spacing apart when only one row had it).
                ConfigField(
                    label = "Env Vars",
                    value = "$envVarCount var${if (envVarCount != 1) "s" else ""} set",
                    onClick = onNavigateToEnvVars,
                    info = "Environment variables are injected into the agent's Node.js process at startup — API keys for skills, etc.",
                    showDivider = false,
                )
            }
        }

        Spacer(modifier = Modifier.height(28.dp))

        // Preferences & Permissions
        CollapsibleSection("Preferences & Permissions", initiallyExpanded = true) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(SeekerClawColors.Surface, shape)
                    .cornerGlowBorder()
                    .padding(horizontal = 16.dp),
            ) {
                SettingRow(
                    label = "Auto-start on boot",
                    checked = autoStartOnBoot,
                    onCheckedChange = {
                        autoStartOnBoot = it
                        ConfigManager.setAutoStartOnBoot(context, it)
                    },
                    info = SettingsHelpTexts.AUTO_START,
                )
                SettingRow(
                    label = "Usage analytics",
                    checked = analyticsEnabled,
                    onCheckedChange = {
                        analyticsEnabled = it
                        Analytics.setEnabled(context, it)
                    },
                    info = SettingsHelpTexts.ANALYTICS,
                )
                PermissionRow(
                    label = "Battery unrestricted",
                    granted = batteryOptimizationDisabled,
                    onRequest = {
                        val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
                            data = Uri.parse("package:${context.packageName}")
                        }
                        context.startActivity(intent)
                    },
                    onOpenSettings = { openAppSettings(context) },
                    info = SettingsHelpTexts.BATTERY_UNRESTRICTED,
                )
                SettingRow(
                    label = "Server mode (keep screen awake)",
                    checked = keepScreenOn,
                    onCheckedChange = {
                        keepScreenOn = it
                        ConfigManager.setKeepScreenOn(context, it)
                        showRestartDialog = true
                    },
                    info = SettingsHelpTexts.SERVER_MODE,
                )
                val allPermissionsOff = !hasCameraPermission && !hasLocationPermission &&
                    !hasContactsPermission && !draftNotificationsOn
                if (allPermissionsOff) {
                    Text(
                        text = "Enable permissions to unlock device features (camera, GPS, contacts, message and call drafts)",
                        fontFamily = RethinkSans,
                        fontSize = 12.sp,
                        color = SeekerClawColors.TextSecondary,
                        lineHeight = 18.sp,
                        modifier = Modifier.padding(top = 12.dp, bottom = 4.dp),
                    )
                }
                PermissionRow(
                    label = "Camera",
                    granted = hasCameraPermission,
                    onRequest = {
                        requestPermissionOrOpenSettings(context, Manifest.permission.CAMERA, cameraLauncher)
                    },
                    onOpenSettings = { openAppSettings(context) },
                    info = SettingsHelpTexts.CAMERA,
                )
                PermissionRow(
                    label = "GPS Location",
                    granted = hasLocationPermission,
                    onRequest = {
                        requestPermissionOrOpenSettings(context, Manifest.permission.ACCESS_FINE_LOCATION, locationLauncher)
                    },
                    onOpenSettings = { openAppSettings(context) },
                    info = SettingsHelpTexts.GPS_LOCATION,
                )
                PermissionRow(
                    label = "Contacts",
                    granted = hasContactsPermission,
                    onRequest = {
                        requestPermissionOrOpenSettings(context, Manifest.permission.READ_CONTACTS, contactsLauncher)
                    },
                    onOpenSettings = { openAppSettings(context) },
                    info = SettingsHelpTexts.CONTACTS,
                )
                PermissionRow(
                    label = "Notifications",
                    granted = draftNotificationsOn,
                    onRequest = { requestDraftNotifications(context, notificationLauncher) },
                    onOpenSettings = { openNotificationSettings(context) },
                    info = SettingsHelpTexts.NOTIFICATIONS,
                    settingsPath = "Notifications",
                )
            }
        }

        Spacer(modifier = Modifier.height(28.dp))

        // Solana Wallet (collapsible with three subsections —
        // Main Wallet, Burner Wallet, API keys — separated by
        // HorizontalDividers + SectionLabel headers per BAT-681 so
        // Main and Burner read as distinct wallets rather than two
        // variants of the same one).
        CollapsibleSection("Solana Wallet", initiallyExpanded = false) {
            CardSurface {
                // ── Main Wallet ───────────────────────────────────────────
                SectionLabel("Main Wallet")
                Spacer(modifier = Modifier.height(12.dp))
                if (walletAddress != null) {
                    // Connected state — address with copy button
                    val address = walletAddress!!
                    WalletAddressRow(address = address, clipboardLabel = "wallet address")

                    val label = ConfigManager.getWalletLabel(context)
                    if (label.isNotBlank()) {
                        Spacer(modifier = Modifier.height(4.dp))
                        InfoRow("Wallet", label, isLast = true)
                    }

                    Spacer(modifier = Modifier.height(12.dp))
                    // BAT-1247 (audit: soft-destructive actions use the red-outline
                    // variant): Disconnect is reversible-destructive — DangerOutlineButton.
                    DangerOutlineButton(
                        onClick = {
                            // BAT-1021: clear the process-local MWA auth-token cache in
                            // lockstep with the persisted wallet address so the next
                            // connect attempt reliably triggers a fresh consent popup
                            // (instead of silently reusing a stale token against a
                            // wallet the user just disconnected from).
                            SolanaWalletManager.clearAuthToken()
                            ConfigManager.clearWalletAddress(context)
                            walletAddress = null
                            walletError = null
                            Analytics.featureUsed("wallet_disconnected")
                        },
                        label = "Disconnect Wallet",
                    )
                } else {
                    // Not connected — show Connect button
                    if (walletError != null) {
                        Text(
                            text = walletError!!,
                            fontFamily = RethinkSans,
                            fontSize = 12.sp,
                            color = SeekerClawColors.Error,
                            modifier = Modifier
                                .fillMaxWidth()
                                .background(SeekerClawColors.Error.copy(alpha = 0.1f), shape)
                                .padding(12.dp),
                        )
                        Spacer(modifier = Modifier.height(12.dp))
                    }

                    Button(
                        onClick = {
                            isConnecting = true
                            walletError = null
                            Analytics.featureUsed("wallet_connected")
                            val requestId = "settings_${System.currentTimeMillis()}"
                            walletRequestId = requestId
                            val intent = Intent(context, SolanaAuthActivity::class.java).apply {
                                putExtra("action", "authorize")
                                putExtra("requestId", requestId)
                            }
                            walletLauncher.launch(intent)
                        },
                        enabled = !isConnecting,
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(48.dp)
                            .cornerGlowBorder(),
                        shape = shape,
                        colors = ButtonDefaults.buttonColors(
                            containerColor = SeekerClawColors.ActionPrimary,
                            contentColor = androidx.compose.ui.graphics.Color.White,
                            disabledContainerColor = SeekerClawColors.ActionPrimary.copy(alpha = 0.4f),
                            disabledContentColor = androidx.compose.ui.graphics.Color.White.copy(alpha = 0.6f),
                        ),
                    ) {
                        if (isConnecting) {
                            CircularProgressIndicator(
                                modifier = Modifier.size(18.dp),
                                color = androidx.compose.ui.graphics.Color.White,
                                strokeWidth = 2.dp,
                            )
                            Spacer(modifier = Modifier.padding(start = 8.dp))
                            Text("Connecting\u2026", fontFamily = RethinkSans, fontSize = 14.sp)
                        } else {
                            Text("Connect Wallet", fontFamily = RethinkSans, fontSize = 14.sp, fontWeight = FontWeight.Bold)
                        }
                    }

                    Spacer(modifier = Modifier.height(8.dp))
                    Text(
                        text = "Opens Phantom, Solflare, or Seeker Vault",
                        fontFamily = RethinkSans,
                        fontSize = 11.sp,
                        color = SeekerClawColors.TextDim,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }

                // ── Burner Wallet (BAT-582 / BAT-681) ─────────────────────────
                // Divider + SectionLabel mirror the Main Wallet header above so
                // Main and Burner read as two distinct wallets sharing the same
                // collapsible (not two variants of the same wallet). Address
                // row only renders when KeyVault has a pubkey for the burner.
                Spacer(modifier = Modifier.height(20.dp))
                HorizontalDivider(thickness = 1.dp, color = SeekerClawColors.BorderSubtle)
                Spacer(modifier = Modifier.height(20.dp))
                SectionLabel("Burner Wallet")
                Spacer(modifier = Modifier.height(12.dp))
                burnerPubkey?.let { pk ->
                    WalletAddressRow(address = pk, clipboardLabel = "burner wallet address")
                    Spacer(modifier = Modifier.height(12.dp))
                }
                // Promoted above the API-key fields per BAT-681: this is a
                // primary capability surface (agent-controlled signer), so it
                // gets a full-width button parallel to "Connect/Disconnect
                // Wallet" rather than a small Edit row. State-aware label
                // matches the iOS Settings two-state pattern:
                //   - no key file (confirmed) → "Set Up Burner Wallet" (filled, primary CTA)
                //   - anything else           → "Manage Burner Wallet" (outlined, neutral)
                if (burnerConfigured) {
                    OutlinedButton(
                        onClick = onNavigateToBurnerWallet,
                        modifier = Modifier.fillMaxWidth(),
                        shape = shape,
                        border = BorderStroke(1.dp, SeekerClawColors.BorderSubtle),
                        colors = ButtonDefaults.outlinedButtonColors(
                            contentColor = SeekerClawColors.TextPrimary,
                        ),
                    ) {
                        Text(
                            "Manage Burner Wallet",
                            fontFamily = RethinkSans,
                            fontSize = 14.sp,
                        )
                    }
                } else {
                    Button(
                        onClick = onNavigateToBurnerWallet,
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(48.dp)
                            // R-pr374-r4-2: match the "Connect Wallet" CTA's
                            // visual treatment — same glow modifier on the
                            // primary onboarding button — since the PR
                            // description claims visual analogy and the user's
                            // design-system requirement is "consistency."
                            .cornerGlowBorder(),
                        shape = shape,
                        colors = ButtonDefaults.buttonColors(
                            containerColor = SeekerClawColors.ActionPrimary,
                            contentColor = androidx.compose.ui.graphics.Color.White,
                        ),
                    ) {
                        Text(
                            "Set Up Burner Wallet",
                            fontFamily = RethinkSans,
                            fontSize = 14.sp,
                            fontWeight = FontWeight.Bold,
                        )
                    }
                }
                // R-pr374-r6-1: spacer + caption hoisted out of the
                // if/else (post-R4 both branches had identical copy +
                // layout). Single source of truth — no copy/layout drift
                // if future changes only update one branch by mistake.
                // R-pr374-r4-1 framing ("Agent-controlled signer
                // (experimental)") preserved verbatim from the pre-PR
                // ConfigField value text.
                Spacer(modifier = Modifier.height(8.dp))
                Text(
                    text = "Agent-controlled signer (experimental)",
                    fontFamily = RethinkSans,
                    fontSize = 11.sp,
                    color = SeekerClawColors.TextDim,
                    modifier = Modifier.fillMaxWidth(),
                )

                // ── API keys ─────────────────────────────────────────────────
                // Divider separates wallet UIs (Main + Burner) from the
                // chain-data API keys below.
                Spacer(modifier = Modifier.height(20.dp))
                HorizontalDivider(thickness = 1.dp, color = SeekerClawColors.BorderSubtle)
                Spacer(modifier = Modifier.height(20.dp))
                ConfigField(
                    label = "Jupiter API Key",
                    value = config?.jupiterApiKey?.let { key ->
                        if (key.isBlank()) "Not set — swaps disabled"
                        else if (key.length > 12) "${key.take(8)}${"*".repeat(8)}${key.takeLast(4)}"
                        else "*".repeat(key.length)
                    } ?: "Not set — swaps disabled",
                    onClick = {
                        editField = "jupiterApiKey"
                        editLabel = "Jupiter API Key"
                        editValue = config?.jupiterApiKey ?: ""
                    },
                    showDivider = true,
                    info = SettingsHelpTexts.JUPITER_API_KEY,
                    // BAT-1247: inside CardSurface (16dp) — align with siblings.
                    horizontalPadding = 0.dp,
                )

                // ── Helius API Key (Solana RPC + NFT holdings — BAT-1000) ─────
                // BAT-1000: re-framed as RPC-first. Key drives both the
                // general Solana RPC URL (balances, swaps, jupiter, agent_pay,
                // etc.) AND NFT holdings. "Not set" hint warns about public-
                // RPC unreliability since that's the actual failure mode
                // users see (timeouts → empty balance reads).
                Spacer(modifier = Modifier.height(20.dp))
                ConfigField(
                    label = "Helius API Key",
                    value = config?.heliusApiKey?.let { key ->
                        if (key.isBlank()) "Not set — using public Solana RPC (slow, rate-limited). NFT holdings disabled."
                        else if (key.length > 12) "${key.take(8)}${"*".repeat(8)}${key.takeLast(4)} — Solana RPC + NFT holdings"
                        else "${"*".repeat(key.length)} — Solana RPC + NFT holdings"
                    } ?: "Not set — using public Solana RPC (slow, rate-limited). NFT holdings disabled.",
                    onClick = {
                        editField = "heliusApiKey"
                        editLabel = "Helius API Key"
                        editValue = config?.heliusApiKey ?: ""
                    },
                    showDivider = false,
                    info = SettingsHelpTexts.HELIUS_API_KEY,
                    // BAT-1247: inside CardSurface (16dp) — align with siblings.
                    horizontalPadding = 0.dp,
                )
            }
        }

        Spacer(modifier = Modifier.height(28.dp))

        // Data backup
        CollapsibleSection("Data", initiallyExpanded = false) {
            Column {
                OutlinedButton(
                    onClick = {
                        Analytics.featureUsed("memory_exported")
                        val timestamp = android.text.format.DateFormat.format("yyyyMMdd_HHmm", Date())
                        exportLauncher.launch("seekerclaw_backup_$timestamp.zip")
                    },
                    modifier = Modifier.fillMaxWidth(),
                    shape = shape,
                    border = androidx.compose.foundation.BorderStroke(1.dp, SeekerClawColors.BorderSubtle),
                    colors = ButtonDefaults.outlinedButtonColors(
                        contentColor = SeekerClawColors.TextPrimary,
                    ),
                ) {
                    Text(
                        "Export Memory",
                        fontFamily = RethinkSans,
                        fontSize = 14.sp,
                    )
                }

                Spacer(modifier = Modifier.height(8.dp))

                OutlinedButton(
                    onClick = {
                        Analytics.featureUsed("memory_imported")
                        showImportDialog = true
                    },
                    modifier = Modifier.fillMaxWidth(),
                    shape = shape,
                    border = androidx.compose.foundation.BorderStroke(1.dp, SeekerClawColors.BorderSubtle),
                    colors = ButtonDefaults.outlinedButtonColors(
                        contentColor = SeekerClawColors.TextPrimary,
                    ),
                ) {
                    Text(
                        "Import Memory",
                        fontFamily = RethinkSans,
                        fontSize = 14.sp,
                    )
                }

                Spacer(modifier = Modifier.height(8.dp))

                OutlinedButton(
                    onClick = {
                        val timestamp = android.text.format.DateFormat.format("yyyyMMdd", java.util.Date())
                        skillsExportLauncher.launch("seekerclaw_skills_$timestamp.zip")
                    },
                    modifier = Modifier.fillMaxWidth(),
                    shape = shape,
                    border = androidx.compose.foundation.BorderStroke(1.dp, SeekerClawColors.BorderSubtle),
                    colors = ButtonDefaults.outlinedButtonColors(
                        contentColor = SeekerClawColors.TextPrimary,
                    ),
                ) {
                    Text(
                        "Export Skills",
                        fontFamily = RethinkSans,
                        fontSize = 14.sp,
                    )
                }

                Spacer(modifier = Modifier.height(8.dp))

                OutlinedButton(
                    onClick = {
                        skillsImportLauncher.launch(arrayOf("application/zip", "text/markdown", "text/plain"))
                    },
                    modifier = Modifier.fillMaxWidth(),
                    shape = shape,
                    border = androidx.compose.foundation.BorderStroke(1.dp, SeekerClawColors.BorderSubtle),
                    colors = ButtonDefaults.outlinedButtonColors(
                        contentColor = SeekerClawColors.TextPrimary,
                    ),
                ) {
                    Text(
                        "Import Skills",
                        fontFamily = RethinkSans,
                        fontSize = 14.sp,
                    )
                }
            }
        }

        Spacer(modifier = Modifier.height(28.dp))

        // Setup — combines Scan QR (primary) + Run Setup Again (secondary)
        CollapsibleSection("Setup", initiallyExpanded = true) {
            // Primary: Scan Config QR
            PrimaryButton(
                modifier = Modifier.fillMaxWidth(),
                onClick = {
                    if (!isConfigImporting) {
                        Analytics.featureUsed("qr_scan")
                        qrConfigLauncher.launch(Intent(context, QrScannerActivity::class.java))
                    }
                },
                label = "Scan Config QR",
                isLoading = isConfigImporting,
                loadingLabel = "Importing Config\u2026",
                leadingIcon = {
                    Icon(
                        Icons.Default.QrCodeScanner,
                        contentDescription = null,
                        modifier = Modifier.size(18.dp),
                    )
                },
            )

            Spacer(modifier = Modifier.height(8.dp))

            // Secondary: Run Setup Again
            SecondaryButton(
                modifier = Modifier.fillMaxWidth(),
                onClick = { showRunSetupDialog = true },
                label = "Run Setup Again",
            )

            Spacer(modifier = Modifier.height(10.dp))

            Text(
                text = "Generate a config QR at seekerclaw.xyz to set up your agent in seconds.",
                fontFamily = RethinkSans,
                fontSize = 12.sp,
                color = SeekerClawColors.TextDim,
            )

            if (configImportError != null) {
                Spacer(modifier = Modifier.height(8.dp))
                Text(
                    text = configImportError ?: "",
                    fontFamily = RethinkSans,
                    fontSize = 12.sp,
                    color = SeekerClawColors.Error,
                )
            }
        }

        Spacer(modifier = Modifier.height(32.dp))

        // System info
        SectionLabel("System")

        Spacer(modifier = Modifier.height(10.dp))

        CardSurface {
            // BAT-1247: value formats kept IDENTICAL to the System screen's
            // Status card (same buildString incl. the debug-only git SHA) so
            // the two surfaces never show diverging version strings. InfoRow
            // renders values monospace by default — matching System.
            InfoRow("Version", buildString {
                append(BuildProvenance.installed(context).display)
                val prov = BuildProvenance.get(context)
                if (BuildConfig.DEBUG) append(" · ${prov.commitShort ?: "unknown"}")
                append(prov.marker)
            })
            InfoRow("Claw Engine", BuildProvenance.get(context).openclawVersion ?: "unknown")
            InfoRow("Node.js", BuildProvenance.get(context).nodejsVersion ?: "unknown", isLast = true)
        }

        Spacer(modifier = Modifier.height(32.dp))

        // Danger zone
        CollapsibleSection("Danger Zone", initiallyExpanded = false) {
            Column {
                DangerOutlineButton(
                    onClick = { showResetDialog = true },
                    label = "Reset Config",
                )

                // BAT-1247: one-line consequence caption under each destructive
                // action so users can tell each action's blast radius before
                // tapping. Buttons and dialogs unchanged.
                Spacer(modifier = Modifier.height(Spacing.xs))
                Text(
                    text = "Clears settings — agent memory is kept.",
                    fontFamily = RethinkSans,
                    fontSize = TypeScale.bodySmall,
                    color = SeekerClawColors.TextSecondary,
                )

                Spacer(modifier = Modifier.height(Spacing.md))

                DangerButton(
                    onClick = { showClearMemoryDialog = true },
                    label = "Wipe Memory",
                )

                Spacer(modifier = Modifier.height(Spacing.xs))
                Text(
                    text = "Permanently erases the agent's memory and personality.",
                    fontFamily = RethinkSans,
                    fontSize = TypeScale.bodySmall,
                    color = SeekerClawColors.TextSecondary,
                )
            }
        }

        Spacer(modifier = Modifier.height(24.dp))
    }

    // ==================== Edit Field Dialog ====================
    if (editField != null) {
        AlertDialog(
            onDismissRequest = { editField = null },
            title = {
                Text(
                    "Edit $editLabel",
                    fontFamily = RethinkSans,
                    fontWeight = FontWeight.Bold,
                    color = SeekerClawColors.TextPrimary,
                )
            },
            text = {
                Column {
                    if (editField == "jupiterApiKey" || editField == "heliusApiKey") {
                        Text(
                            "Changing this requires an agent restart.",
                            fontFamily = RethinkSans,
                            fontSize = 12.sp,
                            color = SeekerClawColors.Warning,
                            modifier = Modifier.padding(bottom = 12.dp),
                        )
                    }
                    // BAT-1247: heartbeat gets a distinct field label ("Minutes")
                    // plus M3 supportingText for the valid range, instead of
                    // repeating the dialog title verbatim. Validation unchanged.
                    val isHeartbeatField = editField == "heartbeatIntervalMinutes"
                    OutlinedTextField(
                        value = editValue,
                        onValueChange = { editValue = it },
                        label = {
                            Text(
                                if (isHeartbeatField) "Minutes" else editLabel,
                                fontFamily = RethinkSans,
                                fontSize = 12.sp,
                            )
                        },
                        supportingText = if (isHeartbeatField) {
                            {
                                Text(
                                    "5–120",
                                    fontFamily = RethinkSans,
                                    fontSize = TypeScale.labelSmall,
                                    color = SeekerClawColors.TextDim,
                                )
                            }
                        } else null,
                        modifier = Modifier.fillMaxWidth(),
                        singleLine = true,
                        textStyle = androidx.compose.ui.text.TextStyle(
                            fontFamily = FontFamily.Monospace,
                            fontSize = 14.sp,
                            color = SeekerClawColors.TextPrimary,
                        ),
                        colors = OutlinedTextFieldDefaults.colors(
                            focusedBorderColor = SeekerClawColors.Primary,
                            unfocusedBorderColor = SeekerClawColors.TextDim.copy(alpha = 0.3f),
                            cursorColor = SeekerClawColors.Primary,
                        ),
                    )
                }
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        val field = editField ?: return@TextButton
                        val trimmed = editValue.trim()
                        if (field == "jupiterApiKey" || field == "heliusApiKey") {
                            // Allow empty to disable swaps/NFT holdings
                            saveField(field, trimmed)
                        } else if (trimmed.isNotEmpty()) {
                            saveField(field, trimmed)
                        }
                        editField = null
                    },
                ) {
                    Text(
                        "Save",
                        fontFamily = RethinkSans,
                        fontWeight = FontWeight.Bold,
                        color = SeekerClawColors.ActionPrimary,
                    )
                }
            },
            dismissButton = {
                TextButton(onClick = { editField = null }) {
                    Text(
                        "Cancel",
                        fontFamily = RethinkSans,
                        color = SeekerClawColors.TextDim,
                    )
                }
            },
            containerColor = SeekerClawColors.Surface,
            shape = shape,
        )
    }

    // ==================== Restart Prompt ====================
    if (showRestartDialog) {
        RestartDialog(
            context = context,
            onDismiss = { showRestartDialog = false },
        )
    }

    // BAT-1157: a reset that did not finish says what was and wasn't cleared, and offers Retry.
    resetProblem?.let { problem ->
        AlertDialog(
            onDismissRequest = { resetProblem = null },
            title = {
                Text(
                    "Reset not finished",
                    fontFamily = RethinkSans,
                    fontWeight = FontWeight.Bold,
                    color = SeekerClawColors.Error,
                )
            },
            text = {
                Text(
                    problem,
                    fontFamily = RethinkSans,
                    fontSize = 13.sp,
                    color = SeekerClawColors.TextSecondary,
                    lineHeight = 20.sp,
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    resetProblem = null
                    showResetDialog = true
                }) {
                    Text("Retry", fontFamily = RethinkSans, fontWeight = FontWeight.Bold, color = SeekerClawColors.Error)
                }
            },
            dismissButton = {
                TextButton(onClick = { resetProblem = null }) {
                    Text("Close", fontFamily = RethinkSans, color = SeekerClawColors.TextDim)
                }
            },
            containerColor = SeekerClawColors.Surface,
            shape = shape,
        )
    }

    // ==================== Reset Config Dialog ====================
    if (showResetDialog) {
        AlertDialog(
            onDismissRequest = { showResetDialog = false },
            title = {
                Text(
                    "Reset Config",
                    fontFamily = RethinkSans,
                    fontWeight = FontWeight.Bold,
                    color = SeekerClawColors.Error,
                )
            },
            text = {
                Text(
                    "This will stop the agent, clear all config, and return to setup. This cannot be undone.",
                    fontFamily = RethinkSans,
                    fontSize = 13.sp,
                    color = SeekerClawColors.TextSecondary,
                    lineHeight = 20.sp,
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    showResetDialog = false
                    if (!ResetRunner.isRunning.value) {
                        SeekerClawService.stop(context)
                        ResetRunner.start(context)
                    }
                }) {
                    Text(
                        "Confirm",
                        fontFamily = RethinkSans,
                        fontWeight = FontWeight.Bold,
                        color = SeekerClawColors.Error,
                    )
                }
            },
            dismissButton = {
                TextButton(onClick = { showResetDialog = false }) {
                    Text(
                        "Cancel",
                        fontFamily = RethinkSans,
                        color = SeekerClawColors.TextDim,
                    )
                }
            },
            containerColor = SeekerClawColors.Surface,
            shape = shape,
        )
    }

    // ==================== Import Dialog ====================
    if (showImportDialog) {
        AlertDialog(
            onDismissRequest = { showImportDialog = false },
            title = {
                Text(
                    "Import Memory",
                    fontFamily = RethinkSans,
                    fontWeight = FontWeight.Bold,
                    color = SeekerClawColors.Warning,
                )
            },
            text = {
                Text(
                    "This will overwrite personality, memory, and skills with the backup. A safety backup is created automatically before importing.",
                    fontFamily = RethinkSans,
                    fontSize = 13.sp,
                    color = SeekerClawColors.TextSecondary,
                    lineHeight = 20.sp,
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    showImportDialog = false
                    importLauncher.launch(arrayOf("application/zip", "application/octet-stream"))
                }) {
                    Text(
                        "Select File",
                        fontFamily = RethinkSans,
                        fontWeight = FontWeight.Bold,
                        color = SeekerClawColors.Warning,
                    )
                }
            },
            dismissButton = {
                TextButton(onClick = { showImportDialog = false }) {
                    Text(
                        "Cancel",
                        fontFamily = RethinkSans,
                        color = SeekerClawColors.TextDim,
                    )
                }
            },
            containerColor = SeekerClawColors.Surface,
            shape = shape,
        )
    }

    // ==================== Apply Config Import Dialog ====================
    if (showApplyConfigDialog && pendingConfigImport != null) {
        val imported = pendingConfigImport!!
        val importedConfig = imported.config
        val maskedCredential = maskSensitive(importedConfig.activeCredential)
        val maskedBot = maskSensitive(importedConfig.telegramBotToken)
        val source = Uri.parse(imported.sourceUrl).host ?: imported.sourceUrl
        val autoStartSummary = imported.autoStartOnBoot?.let { if (it) "Enabled" else "Disabled" } ?: "No change"
        val keepScreenSummary = imported.keepScreenOn?.let { if (it) "Enabled" else "Disabled" } ?: "No change"
        AlertDialog(
            onDismissRequest = {
                showApplyConfigDialog = false
                pendingConfigImport = null
            },
            title = {
                Text(
                    "Apply Imported Config",
                    fontFamily = RethinkSans,
                    fontWeight = FontWeight.Bold,
                    color = SeekerClawColors.Warning,
                )
            },
            text = {
                Text(
                    "Schema: v${imported.schemaVersion}\n" +
                        "Source: $source\n" +
                        "Auth: ${if (importedConfig.authType == "setup_token") "Pro/Max Setup Token" else "API Key"}\n" +
                        "Credential: $maskedCredential\n" +
                        "Bot Token: $maskedBot\n" +
                        "Owner ID: ${importedConfig.telegramOwnerId.ifBlank { "Auto-detect" }}\n" +
                        "Model: ${importedConfig.model}\n" +
                        "Agent: ${importedConfig.agentName}\n" +
                        "Auto-start on boot: $autoStartSummary\n" +
                        "Server mode: $keepScreenSummary\n\n" +
                        "Apply this configuration to your device?",
                    fontFamily = RethinkSans,
                    fontSize = 13.sp,
                    color = SeekerClawColors.TextSecondary,
                    lineHeight = 20.sp,
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    // Merge imported config with existing to preserve fields the QR
                    // payload doesn't carry (OAuth tokens, search keys, Solana keys,
                    // Discord config, custom provider, etc.). Only the fields present
                    // in the QR payload overwrite; everything else survives.
                    val existing = ConfigManager.loadConfig(context)
                    val merged = if (existing != null) importedConfig.copy(
                        openaiOAuthToken = existing.openaiOAuthToken,
                        openaiOAuthRefresh = existing.openaiOAuthRefresh,
                        openaiOAuthEmail = existing.openaiOAuthEmail,
                        openaiOAuthExpiresAt = existing.openaiOAuthExpiresAt,
                        braveApiKey = importedConfig.braveApiKey.ifBlank { existing.braveApiKey },
                        perplexityApiKey = importedConfig.perplexityApiKey.ifBlank { existing.perplexityApiKey },
                        exaApiKey = importedConfig.exaApiKey.ifBlank { existing.exaApiKey },
                        tavilyApiKey = importedConfig.tavilyApiKey.ifBlank { existing.tavilyApiKey },
                        firecrawlApiKey = importedConfig.firecrawlApiKey.ifBlank { existing.firecrawlApiKey },
                        jupiterApiKey = importedConfig.jupiterApiKey.ifBlank { existing.jupiterApiKey },
                        heliusApiKey = importedConfig.heliusApiKey.ifBlank { existing.heliusApiKey },
                        searchProvider = importedConfig.searchProvider.ifBlank { existing.searchProvider },
                        customApiKey = importedConfig.customApiKey.ifBlank { existing.customApiKey },
                        customBaseUrl = importedConfig.customBaseUrl.ifBlank { existing.customBaseUrl },
                        customHeaders = importedConfig.customHeaders.ifBlank { existing.customHeaders },
                        customFormat = importedConfig.customFormat.ifBlank { existing.customFormat },
                        discordBotToken = importedConfig.discordBotToken.ifBlank { existing.discordBotToken },
                        discordOwnerId = importedConfig.discordOwnerId.ifBlank { existing.discordOwnerId },
                        channel = importedConfig.channel.ifBlank { existing.channel },
                    ) else importedConfig
                    val savedOk = ConfigManager.saveConfig(context, merged)
                    if (!savedOk) {
                        // BAT-513: saveConfig returned false — could be prefs
                        // commit failure OR RuntimeStateStore.write failure
                        // OR an invalid (provider, authType) caught at the
                        // matrix gate. In every case, the cross-process
                        // file may diverge from what prefs hold for the
                        // runtime fields. Treat this as a HARD FAILURE of
                        // the import flow: surface an error, keep the
                        // dialog open so the user can retry, and don't
                        // proceed to the success steps (autoStart toggle,
                        // restart dialog, "Config imported" toast). Same
                        // pattern as ProviderConfigScreen.switchProvider's
                        // round-3 fix — UI must reflect what actually
                        // landed, not the optimistic merge.
                        LogCollector.append(
                            "[ConfigImport] saveConfig returned false — import treated as failed",
                            LogLevel.ERROR,
                        )
                        configImportError = "Couldn't apply config — try again or free up storage"
                        Toast.makeText(
                            context,
                            "Couldn't apply config. Try again or free up storage.",
                            Toast.LENGTH_LONG,
                        ).show()
                        return@TextButton
                    }
                    // Read prefs only after the save is confirmed — avoids
                    // an extra prefs read on the failure path AND avoids
                    // briefly observing a rolled-back intermediate state
                    // (rollback uses commit(), so the read here always
                    // reflects the post-success state).
                    val savedConfig = ConfigManager.loadConfig(context)
                    LogCollector.append(
                        "[ConfigImport] Saved snapshot: ${ConfigManager.redactedSnapshot(savedConfig)}"
                    )
                    val saveValidationError = ConfigManager.runtimeValidationError(savedConfig)
                    if (saveValidationError != null) {
                        LogCollector.append(
                            "[ConfigImport] Validation failed after save: $saveValidationError",
                            LogLevel.ERROR,
                        )
                        configImportError = "Config saved but invalid: $saveValidationError"
                        Toast.makeText(
                            context,
                            "Imported config could not be applied: $saveValidationError",
                            Toast.LENGTH_LONG
                        ).show()
                        showApplyConfigDialog = false
                        pendingConfigImport = null
                        return@TextButton
                    }
                    imported.autoStartOnBoot?.let {
                        ConfigManager.setAutoStartOnBoot(context, it)
                        autoStartOnBoot = it
                    }
                    imported.keepScreenOn?.let {
                        ConfigManager.setKeepScreenOn(context, it)
                        keepScreenOn = it
                    }
                    config = ConfigManager.loadConfig(context)
                    showApplyConfigDialog = false
                    pendingConfigImport = null
                    configImportError = null
                    showRestartDialog = true
                    Toast.makeText(context, "Config imported", Toast.LENGTH_SHORT).show()
                }) {
                    Text(
                        "Apply",
                        fontFamily = RethinkSans,
                        fontWeight = FontWeight.Bold,
                        color = SeekerClawColors.Warning,
                    )
                }
            },
            dismissButton = {
                TextButton(onClick = {
                    showApplyConfigDialog = false
                    pendingConfigImport = null
                }) {
                    Text(
                        "Cancel",
                        fontFamily = RethinkSans,
                        color = SeekerClawColors.TextDim,
                    )
                }
            },
            containerColor = SeekerClawColors.Surface,
            shape = shape,
        )
    }

    // ==================== Run Setup Again Dialog ====================
    if (showRunSetupDialog) {
        AlertDialog(
            onDismissRequest = { showRunSetupDialog = false },
            title = {
                Text(
                    "Run Setup Again",
                    fontFamily = RethinkSans,
                    fontWeight = FontWeight.Bold,
                    color = SeekerClawColors.TextPrimary,
                )
            },
            text = {
                Text(
                    "This will restart the setup flow. Your current config will be overwritten when you complete setup.",
                    fontFamily = RethinkSans,
                    fontSize = 13.sp,
                    color = SeekerClawColors.TextSecondary,
                    lineHeight = 20.sp,
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    showRunSetupDialog = false
                    SeekerClawService.stop(context)
                    Analytics.featureUsed("setup_rerun")
                    onRunSetupAgain()
                }) {
                    Text(
                        "Continue",
                        fontFamily = RethinkSans,
                        fontWeight = FontWeight.Bold,
                        color = SeekerClawColors.Primary,
                    )
                }
            },
            dismissButton = {
                TextButton(onClick = { showRunSetupDialog = false }) {
                    Text(
                        "Cancel",
                        fontFamily = RethinkSans,
                        color = SeekerClawColors.TextDim,
                    )
                }
            },
            containerColor = SeekerClawColors.Surface,
            shape = shape,
        )
    }

    // ==================== Clear Memory Dialog ====================
    if (showClearMemoryDialog) {
        var wipeConfirmText by remember { mutableStateOf("") }
        val wipeConfirmed = wipeConfirmText.equals("WIPE", ignoreCase = true)

        AlertDialog(
            onDismissRequest = {
                showClearMemoryDialog = false
                wipeConfirmText = ""
            },
            title = {
                Text(
                    "Wipe Memory",
                    fontFamily = RethinkSans,
                    fontWeight = FontWeight.Bold,
                    color = SeekerClawColors.Error,
                )
            },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    Text(
                        "This will delete all memory files. The agent will lose all accumulated knowledge. This cannot be undone.",
                        fontFamily = RethinkSans,
                        fontSize = 13.sp,
                        color = SeekerClawColors.TextSecondary,
                        lineHeight = 20.sp,
                    )
                    OutlinedTextField(
                        value = wipeConfirmText,
                        onValueChange = { wipeConfirmText = it },
                        label = {
                            Text(
                                "Type WIPE to confirm",
                                fontFamily = RethinkSans,
                                fontSize = 13.sp,
                            )
                        },
                        singleLine = true,
                        colors = OutlinedTextFieldDefaults.colors(
                            focusedBorderColor = SeekerClawColors.Error,
                            unfocusedBorderColor = SeekerClawColors.TextDim,
                            focusedLabelColor = SeekerClawColors.Error,
                            unfocusedLabelColor = SeekerClawColors.TextDim,
                            cursorColor = SeekerClawColors.Error,
                            focusedTextColor = SeekerClawColors.TextPrimary,
                            unfocusedTextColor = SeekerClawColors.TextPrimary,
                        ),
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        ConfigManager.clearMemory(context)
                        Analytics.featureUsed("memory_wiped")
                        showClearMemoryDialog = false
                        wipeConfirmText = ""
                    },
                    enabled = wipeConfirmed,
                ) {
                    Text(
                        "Confirm",
                        fontFamily = RethinkSans,
                        fontWeight = FontWeight.Bold,
                        color = if (wipeConfirmed) SeekerClawColors.Error else SeekerClawColors.TextDim,
                    )
                }
            },
            dismissButton = {
                TextButton(onClick = {
                    showClearMemoryDialog = false
                    wipeConfirmText = ""
                }) {
                    Text(
                        "Cancel",
                        fontFamily = RethinkSans,
                        color = SeekerClawColors.TextDim,
                    )
                }
            },
            containerColor = SeekerClawColors.Surface,
            shape = shape,
        )
    }

}


@Composable
private fun CollapsibleSection(
    title: String,
    initiallyExpanded: Boolean = true,
    content: @Composable () -> Unit,
) {
    var expanded by rememberSaveable(key = "section_$title") { mutableStateOf(initiallyExpanded) }

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable { expanded = !expanded }
            .padding(vertical = 4.dp),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        // BAT-1247: hand-rolled header replaced with PageSectionHeader so
        // collapsible sections match the standalone "System" header (which
        // goes through SectionLabel → PageSectionHeader) — ONE page-level
        // section-header style everywhere.
        PageSectionHeader(title)
        Icon(
            imageVector = if (expanded) Icons.Default.ExpandLess else Icons.Default.ExpandMore,
            contentDescription = if (expanded) "Collapse $title" else "Expand $title",
            tint = SeekerClawColors.TextDim,
            modifier = Modifier.size(20.dp),
        )
    }

    AnimatedVisibility(
        visible = expanded,
        enter = expandVertically(),
        exit = shrinkVertically(),
    ) {
        Column {
            Spacer(modifier = Modifier.height(10.dp))
            content()
        }
    }
}

@Composable
private fun SettingRow(
    label: String,
    checked: Boolean,
    onCheckedChange: (Boolean) -> Unit,
    info: String? = null,
) {
    val haptic = LocalHapticFeedback.current
    var showInfo by remember { mutableStateOf(false) }

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(vertical = 8.dp),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                text = label,
                fontFamily = RethinkSans,
                fontSize = 14.sp,
                color = SeekerClawColors.TextPrimary,
            )
            if (info != null) {
                IconButton(onClick = { showInfo = true }) {
                    Icon(
                        Icons.Outlined.Info,
                        contentDescription = "More info about $label",
                        tint = SeekerClawColors.TextDim,
                        modifier = Modifier.size(14.dp),
                    )
                }
            }
        }
        SeekerClawSwitch(
            checked = checked,
            onCheckedChange = {
                haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                onCheckedChange(it)
            },
        )
    }

    if (showInfo && info != null) {
        InfoDialog(title = label, message = info, onDismiss = { showInfo = false })
    }
}

@Composable
private fun PermissionRow(
    label: String,
    granted: Boolean,
    onRequest: () -> Unit,
    onOpenSettings: () -> Unit = {},
    info: String? = null,
    settingsPath: String = "Permissions",
) {
    val haptic = LocalHapticFeedback.current
    var showInfo by remember { mutableStateOf(false) }
    var showRevokeDialog by remember { mutableStateOf(false) }

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(vertical = 8.dp),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                text = label,
                fontFamily = RethinkSans,
                fontSize = 14.sp,
                color = SeekerClawColors.TextPrimary,
            )
            if (info != null) {
                IconButton(onClick = { showInfo = true }) {
                    Icon(
                        Icons.Outlined.Info,
                        contentDescription = "More info about $label",
                        tint = SeekerClawColors.TextDim,
                        modifier = Modifier.size(14.dp),
                    )
                }
            }
        }
        SeekerClawSwitch(
            checked = granted,
            onCheckedChange = {
                haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                if (granted) {
                    showRevokeDialog = true
                } else {
                    onRequest()
                }
            },
        )
    }

    if (showInfo && info != null) {
        InfoDialog(title = label, message = info, onDismiss = { showInfo = false })
    }

    if (showRevokeDialog) {
        RevokePermissionDialog(
            permissionLabel = label,
            settingsPath = settingsPath,
            onOpenSettings = { showRevokeDialog = false; onOpenSettings() },
            onDismiss = { showRevokeDialog = false },
        )
    }
}

private fun requestPermissionOrOpenSettings(
    context: Context,
    permission: String,
    launcher: ManagedActivityResultLauncher<String, Boolean>,
) {
    val activity = context as? Activity ?: return
    if (ActivityCompat.shouldShowRequestPermissionRationale(activity, permission)) {
        launcher.launch(permission)
    } else {
        val askedKey = "permission_asked_$permission"
        if (MainPrefs.read(context).getBoolean(askedKey, false)) {
            val intent = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
                data = Uri.parse("package:${context.packageName}")
            }
            context.startActivity(intent)
        } else {
            MainPrefs.forWrite(context, "Settings.permissionAsked")?.edit()?.putBoolean(askedKey, true)?.apply()
            launcher.launch(permission)
        }
    }
}

/**
 * BAT-1409 P1-H: true when a message or call draft can be shown — the app's notifications are on,
 * the app is not paused, and the drafts channel is not blocked. Mirrors the notification checks
 * `DraftNotifier.post` makes.
 */
private fun draftNotificationsReady(context: Context): Boolean {
    val nm = context.getSystemService(NotificationManager::class.java) ?: return false
    if (!nm.areNotificationsEnabled() || nm.areNotificationsPaused()) return false
    val channel = nm.getNotificationChannel(SeekerClawApplication.DRAFTS_CHANNEL_ID)
    return channel != null && channel.importance != NotificationManager.IMPORTANCE_NONE
}

/**
 * Turns draft notifications on: asks for POST_NOTIFICATIONS when it was never granted, otherwise
 * opens the system page that controls what is off (the app's notifications or the drafts channel).
 */
private fun requestDraftNotifications(
    context: Context,
    launcher: ManagedActivityResultLauncher<String, Boolean>,
) {
    val nm = context.getSystemService(NotificationManager::class.java)
    val permissionGranted = ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) ==
        PackageManager.PERMISSION_GRANTED
    when {
        !permissionGranted -> requestPermissionOrOpenSettings(context, Manifest.permission.POST_NOTIFICATIONS, launcher)
        nm != null && !nm.areNotificationsEnabled() -> openNotificationSettings(context)
        else -> {
            val intent = Intent(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS).apply {
                putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
                putExtra(Settings.EXTRA_CHANNEL_ID, SeekerClawApplication.DRAFTS_CHANNEL_ID)
            }
            context.startActivity(intent)
        }
    }
}

private fun openNotificationSettings(context: Context) {
    val intent = Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
        putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
    }
    context.startActivity(intent)
}

private fun openAppSettings(context: Context) {
    val intent = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
        data = Uri.parse("package:${context.packageName}")
    }
    context.startActivity(intent)
}

@Composable
private fun RevokePermissionDialog(
    permissionLabel: String,
    settingsPath: String,
    onOpenSettings: () -> Unit,
    onDismiss: () -> Unit,
) {
    val shape = RoundedCornerShape(SeekerClawColors.CornerRadius)
    AlertDialog(
        onDismissRequest = onDismiss,
        title = {
            Text(
                text = "Disable $permissionLabel",
                fontFamily = RethinkSans,
                fontWeight = FontWeight.SemiBold,
                fontSize = 16.sp,
                color = SeekerClawColors.TextPrimary,
            )
        },
        text = {
            Text(
                text = "Android doesn't allow apps to revoke their own permissions.\n\nTo disable $permissionLabel, go to:\nSystem Settings \u2192 Apps \u2192 SeekerClaw \u2192 $settingsPath",
                fontFamily = RethinkSans,
                fontSize = 14.sp,
                color = SeekerClawColors.TextSecondary,
                lineHeight = 20.sp,
            )
        },
        confirmButton = {
            Button(
                onClick = onOpenSettings,
                colors = ButtonDefaults.buttonColors(containerColor = SeekerClawColors.ActionPrimary),
                shape = shape,
            ) {
                Text("Open Settings", fontFamily = RethinkSans, fontWeight = FontWeight.Medium)
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) {
                Text("Cancel", fontFamily = RethinkSans, color = SeekerClawColors.TextSecondary)
            }
        },
        containerColor = SeekerClawColors.Surface,
        shape = shape,
    )
}

private fun maskSensitive(value: String): String {
    if (value.isBlank()) return "Not set"
    if (value.length <= 8) return "*".repeat(value.length)
    return "${value.take(6)}${"*".repeat(8)}${value.takeLast(4)}"
}

/**
 * BAT-681: shared "Address" row with a truncated base58 + Copy button,
 * used by both the Main Wallet and Burner Wallet subsections of the
 * Settings → Solana Wallet collapsible.
 *
 * The two subsections need to look symmetric (parallel hierarchy
 * helps users see they're two distinct wallets, not two names for the
 * same one), and the row markup was identical at both sites — extract
 * once, call twice. Copy haptic + toast match the original Main Wallet
 * row behavior; `clipboardLabel` lets callers distinguish "wallet
 * address" vs "burner wallet address" in the system clipboard
 * description (visible in clipboard-history UIs).
 */
@Composable
private fun WalletAddressRow(address: String, clipboardLabel: String) {
    val context = LocalContext.current
    val haptic = LocalHapticFeedback.current
    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            text = "Address",
            fontFamily = RethinkSans,
            fontSize = 13.sp,
            color = SeekerClawColors.TextDim,
        )
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                text = "${address.take(6)}…${address.takeLast(4)}",
                fontFamily = RethinkSans,
                fontSize = 13.sp,
                color = SeekerClawColors.TextSecondary,
            )
            TextButton(
                onClick = {
                    val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                    clipboard.setPrimaryClip(ClipData.newPlainText(clipboardLabel, address))
                    haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                    Toast.makeText(context, "Address copied", Toast.LENGTH_SHORT).show()
                },
                contentPadding = PaddingValues(horizontal = 8.dp, vertical = 0.dp),
            ) {
                Text(
                    text = "Copy",
                    fontFamily = RethinkSans,
                    fontSize = 12.sp,
                    color = SeekerClawColors.TextInteractive,
                )
            }
        }
    }
}

/** BAT-1157: what a partial reset did and didn't clear, in words a user can act on. */
private fun describeResetProblem(r: ConfigManager.ResetResult.Partial): String {
    fun line(name: String, o: com.seekerclaw.app.state.TombstoneOutcome) = when (o) {
        com.seekerclaw.app.state.TombstoneOutcome.CONFIRMED -> "$name sign-in removed."
        com.seekerclaw.app.state.TombstoneOutcome.UNCONFIRMED -> "$name sign-in removal couldn't be confirmed."
        com.seekerclaw.app.state.TombstoneOutcome.NOT_WRITTEN -> "$name sign-in not removed."
    }
    val rest = when {
        r.configCleared -> "Settings cleared."
        r.keyDeleted -> "Settings were not cleared."
        else -> "Your settings and keys were kept."
    }
    return listOf(line("OpenAI", r.openai), line("xAI", r.xai), rest, "Retry to finish the reset.").joinToString("\n")
}
