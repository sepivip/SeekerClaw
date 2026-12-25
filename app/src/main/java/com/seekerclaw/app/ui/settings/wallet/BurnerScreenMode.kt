package com.seekerclaw.app.ui.settings.wallet

import com.seekerclaw.app.data.caps.BurnerCapsState
import com.seekerclaw.app.data.caps.CapEnforcer
import com.seekerclaw.app.data.wallet.KeyFileState

/** BAT-1735: what [BurnerWalletScreen] shows. */
internal enum class ScreenMode {
    EMPTY, CONFIGURED, WIPE_INCOMPLETE, IMPORT_INCOMPLETE, RECORD_MISSING, UNREADABLE, RETIRED, UNAVAILABLE,
}

/**
 * BAT-1790: whether the Settings row says "Set Up". Like [ScreenMode.EMPTY], only when the key file
 * is confirmed absent: until that is known, the row says "Manage", and the screen behind it explains.
 */
internal fun offersBurnerSetUp(pubkey: String?, keyFile: KeyFileState): Boolean =
    pubkey == null && keyFile == KeyFileState.ABSENT

/**
 * The screen mode from the spending record's state first, the key second. The v2.4.0 code chose on
 * `pubkey` alone, which mid-wipe showed the empty "Set up burner" screen.
 *
 * BAT-1790: "Set up burner" needs a key file that is confirmed absent. A key that is there but does
 * not decrypt, or can't be checked, is a burner with a problem ([KeyFileState.agreesWith]).
 */
internal fun screenMode(pubkey: String?, keyFile: KeyFileState, status: CapEnforcer.CapStatus?): ScreenMode {
    val s = status ?: return ScreenMode.UNAVAILABLE
    return when (s.ledger) {
        CapEnforcer.LedgerStatus.UNREADABLE -> ScreenMode.UNREADABLE
        CapEnforcer.LedgerStatus.RECORD_MISSING -> ScreenMode.RECORD_MISSING
        CapEnforcer.LedgerStatus.RETIRED -> ScreenMode.RETIRED
        CapEnforcer.LedgerStatus.UNAVAILABLE -> ScreenMode.UNAVAILABLE
        CapEnforcer.LedgerStatus.LIFECYCLE_INCOMPLETE ->
            if (s.lifecycle == BurnerCapsState.Lifecycle.WIPING) ScreenMode.WIPE_INCOMPLETE else ScreenMode.IMPORT_INCOMPLETE
        else -> when {
            !keyFile.agreesWith(pubkey) -> ScreenMode.UNAVAILABLE
            pubkey != null -> ScreenMode.CONFIGURED
            else -> ScreenMode.EMPTY
        }
    }
}
