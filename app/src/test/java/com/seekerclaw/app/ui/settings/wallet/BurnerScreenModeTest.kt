package com.seekerclaw.app.ui.settings.wallet

import com.seekerclaw.app.data.caps.BurnerCapsState.Lifecycle
import com.seekerclaw.app.data.caps.CapEnforcer.CapStatus
import com.seekerclaw.app.data.caps.CapEnforcer.LedgerStatus
import com.seekerclaw.app.data.wallet.KeyFileState
import org.junit.Assert.assertEquals
import org.junit.Test

/** BAT-1735 / BAT-1790: which state Settings → Burner Wallet shows. */
class BurnerScreenModeTest {

    private fun status(ledger: String, lifecycle: String? = null) = CapStatus(
        capPerTxSol = "0", capPerTxUsdc = "0", capDailySol = "0", capDailyUsdc = "0",
        spentTodaySol = "0", spentTodayUsdc = "0", ledger = ledger, lifecycle = lifecycle,
    )

    @Test
    fun `set up needs a key that is confirmed absent, not only one that could not be read`() {
        val expected = mapOf(
            (null to KeyFileState.ABSENT) to ScreenMode.EMPTY,
            (null to KeyFileState.PRESENT) to ScreenMode.UNAVAILABLE,
            (null to KeyFileState.UNKNOWN) to ScreenMode.UNAVAILABLE,
            ("Pub" to KeyFileState.PRESENT) to ScreenMode.CONFIGURED,
            ("Pub" to KeyFileState.ABSENT) to ScreenMode.UNAVAILABLE,
            ("Pub" to KeyFileState.UNKNOWN) to ScreenMode.UNAVAILABLE,
        )
        for (ledger in listOf(LedgerStatus.OK, LedgerStatus.RECOVERY_HOLD)) {
            for ((case, mode) in expected) {
                assertEquals("$ledger $case", mode, screenMode(case.first, case.second, status(ledger)))
            }
        }
    }

    /** Codex on PR #492: the outer Settings row must not offer a setup the screen itself withholds. */
    @Test
    fun `the Settings row says Set Up exactly when the screen would`() {
        for (key in KeyFileState.values()) for (pubkey in listOf(null, "Pub")) {
            assertEquals("$pubkey $key", pubkey == null && key == KeyFileState.ABSENT, offersBurnerSetUp(pubkey, key))
            assertEquals("$pubkey $key", screenMode(pubkey, key, status(LedgerStatus.OK)) == ScreenMode.EMPTY, offersBurnerSetUp(pubkey, key))
        }
    }

    @Test
    fun `a stopped record decides the screen before the key does`() {
        for ((pubkey, key) in listOf(null to KeyFileState.ABSENT, "Pub" to KeyFileState.PRESENT)) {
            fun mode(ledger: String, lifecycle: String? = null) = screenMode(pubkey, key, status(ledger, lifecycle))
            assertEquals(ScreenMode.UNREADABLE, mode(LedgerStatus.UNREADABLE))
            assertEquals(ScreenMode.RECORD_MISSING, mode(LedgerStatus.RECORD_MISSING))
            assertEquals(ScreenMode.RETIRED, mode(LedgerStatus.RETIRED, Lifecycle.RETIRED))
            assertEquals(ScreenMode.UNAVAILABLE, mode(LedgerStatus.UNAVAILABLE))
            assertEquals(ScreenMode.WIPE_INCOMPLETE, mode(LedgerStatus.LIFECYCLE_INCOMPLETE, Lifecycle.WIPING))
            assertEquals(ScreenMode.IMPORT_INCOMPLETE, mode(LedgerStatus.LIFECYCLE_INCOMPLETE, Lifecycle.IMPORTING))
            assertEquals("no status", ScreenMode.UNAVAILABLE, screenMode(pubkey, key, null))
        }
    }
}
