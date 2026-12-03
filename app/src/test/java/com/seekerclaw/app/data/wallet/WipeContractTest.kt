package com.seekerclaw.app.data.wallet

import com.seekerclaw.app.data.caps.BurnerCapsState
import com.seekerclaw.app.data.caps.CapEnforcer
import com.seekerclaw.app.data.caps.ReservationLedger
import com.seekerclaw.app.util.CrossProcessStore
import com.seekerclaw.app.util.SidecarFileLock
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File

/**
 * Pure JVM tests that pin the wipe contract for the burner wallet
 * (BAT-582 R1, PR #364 review; driven through the production sequence since BAT-1735).
 *
 * **Contract under test:** after [BurnerWalletLifecycle.wipe] the device state must be
 * indistinguishable from "burner never configured":
 *
 *   1. `burner_keys/burner` is absent.
 *   2. `burner_caps.json` is absent.
 *   3. The periodic-sweep gate ([EncryptedPrefsKeyVault.isConfigured]) returns false.
 *   4. A fresh store reads the [BurnerCapsState] defaults, not leftover pre-wipe state.
 *
 * BAT-1735 adds the order: the spending record is deleted only AFTER key removal is confirmed.
 * A wipe whose key removal can't be confirmed stays `wiping` (nothing signs) with the record
 * still present.
 *
 * The Android Keystore is not available in JVM tests: [FileKeyVault] stands in for
 * [EncryptedPrefsKeyVault] at the same path (`burner_keys/burner`), and the lifecycle reads the
 * key's presence with the production lstat helper ([EncryptedPrefsKeyVault.keyFileStateAt]).
 */
class WipeContractTest {

    private lateinit var workDir: File

    @Before
    fun setUp() {
        workDir = File.createTempFile("bat582-wipe", "").apply {
            delete()
            mkdirs()
        }
    }

    @After
    fun tearDown() {
        workDir.deleteRecursively()
    }

    private val keyFile: File get() = File(File(workDir, "burner_keys"), "burner")
    private val capsFile: File get() = File(workDir, BurnerCapsState.FILE_NAME)

    /** Plant a fake encrypted key file at the path `EncryptedPrefsKeyVault` would write. */
    private fun plantKeyFile(): File {
        File(workDir, "burner_keys").mkdirs()
        return keyFile.apply { writeBytes(ByteArray(80) { it.toByte() }) }
    }

    private fun makeCapsStore(): CrossProcessStore<BurnerCapsState> = CrossProcessStore(
        filesDir = workDir,
        fileName = BurnerCapsState.FILE_NAME,
        serializer = BurnerCapsState.serializer(),
        initial = BurnerCapsState(),
    )

    /** A KeyVault over the planted file. [failWipe] makes key removal unconfirmed. */
    private inner class FileKeyVault(var failWipe: Boolean = false) : KeyVault {
        override suspend fun store(id: String, expanded64: ByteArray) {
            File(workDir, "burner_keys").mkdirs()
            keyFile.writeBytes(expanded64.copyOf())
            java.util.Arrays.fill(expanded64, 0)
        }
        override suspend fun signTransaction(id: String, txBytes: ByteArray, allowPartiallySigned: Boolean): ByteArray =
            throw NotImplementedError()
        override suspend fun getPubkey(id: String): String? = if (keyFile.exists()) "FakePubkey" else null
        override suspend fun wipe(id: String) {
            if (failWipe) throw SigningException("wipe_unconfirmed", "test: removal not confirmed")
            keyFile.delete()
        }
    }

    private class Setup(val enforcer: CapEnforcer, val lifecycle: BurnerWalletLifecycle, val vault: KeyVault)

    /** An imported burner (active record) with non-default caps. */
    private fun configured(vault: FileKeyVault = FileKeyVault()): Setup = runBlocking {
        plantKeyFile()
        val store = makeCapsStore()
        store.writeVerified(BurnerCapsState(generation = "gen-test", lifecycle = BurnerCapsState.Lifecycle.ACTIVE))
        val ledger = ReservationLedger(store)
        val keyState = { EncryptedPrefsKeyVault.keyFileStateAt(workDir, "burner") }
        val enforcer = CapEnforcer(ledger = ledger, clock = { 1_700_000_000_000L }, keyFileState = keyState)
        assertEquals(CapEnforcer.CapsResult.Saved, enforcer.setCaps("100000000", "5000000", "500000000", "50000000"))
        val lifecycle = BurnerWalletLifecycle(
            ledger = ledger,
            keyVault = vault,
            vaultLock = SidecarFileLock({ workDir }, BurnerWalletLifecycle.VAULT_LOCK_NAME),
            keyFileState = keyState,
            clock = { 1_700_000_000_000L },
        )
        Setup(enforcer, lifecycle, vault)
    }

    // --- The tests ---

    @Test
    fun `post-wipe both key file AND caps file are absent`() {
        val s = configured()
        assertTrue("setup: key file should exist", keyFile.exists())
        assertTrue("setup: caps file should exist", capsFile.exists())

        assertEquals(BurnerWalletLifecycle.Result.Ok, s.lifecycle.wipe())

        assertFalse("post-wipe: key file must be deleted", keyFile.exists())
        assertFalse("post-wipe: caps file must be deleted", capsFile.exists())
    }

    @Test
    fun `post-wipe a fresh CapEnforcer reads BurnerCapsState defaults`() {
        val s = configured()
        assertEquals(BurnerWalletLifecycle.Result.Ok, s.lifecycle.wipe())

        // A NEW store (service restart or the other process) sees fresh defaults — not the
        // pre-wipe caps. "Wipe = full reset, not configured-but-disabled."
        val freshState = makeCapsStore().read()
        assertEquals(BurnerCapsState(), freshState)
        // And the status is the genuine "no burner" state.
        assertEquals(CapEnforcer.LedgerStatus.OK, s.enforcer.status().ledger)
    }

    @Test
    fun `EncryptedPrefsKeyVault isConfigured returns false post-wipe`() {
        // The sweep gate's correctness predicate: true after wipe would run the sweep forever.
        val s = configured()
        assertTrue("setup: gate true", EncryptedPrefsKeyVault.isConfiguredAt(workDir, "burner"))

        assertEquals(BurnerWalletLifecycle.Result.Ok, s.lifecycle.wipe())

        assertFalse("post-wipe: sweep gate must be false", EncryptedPrefsKeyVault.isConfiguredAt(workDir, "burner"))
    }

    @Test
    fun `wipe is idempotent — running twice produces same end state`() {
        val s = configured()
        assertEquals(BurnerWalletLifecycle.Result.Ok, s.lifecycle.wipe())
        // A second wipe must not throw and must not resurrect any file.
        assertEquals(BurnerWalletLifecycle.Result.Ok, s.lifecycle.wipe())
        assertFalse(keyFile.exists())
        assertFalse(capsFile.exists())
    }

    /**
     * The R1 bug was a caps file surviving the wipe. BAT-1735 keeps the record on purpose when
     * key removal can't be confirmed: the record is the fence (`wiping`, nothing signs), and it
     * is deleted only after a later "Finish wipe" confirms the key is gone.
     */
    @Test
    fun `an unconfirmed key removal keeps the record in wiping until Finish wipe`() {
        val vault = FileKeyVault(failWipe = true)
        val s = configured(vault)

        val r = s.lifecycle.wipe()
        assertEquals(BurnerWalletLifecycle.Result.Failed("key", "wipe_unconfirmed"), r)
        assertTrue("the record stays while the key may remain", capsFile.exists())
        assertEquals(CapEnforcer.LedgerStatus.LIFECYCLE_INCOMPLETE, s.enforcer.status().ledger)
        assertEquals(BurnerCapsState.Lifecycle.WIPING, s.enforcer.status().lifecycle)

        vault.failWipe = false
        assertEquals("Finish wipe", BurnerWalletLifecycle.Result.Ok, s.lifecycle.wipe())
        assertFalse(keyFile.exists())
        assertFalse(capsFile.exists())
    }

    @Test
    fun `pre-wipe with non-default caps proves wipe actually clears them`() {
        // Sanity: the fixture is really configured, so the assertions above are not passing on a
        // never-configured setup.
        val s = configured()
        assertEquals("100000000", makeCapsStore().read().capPerTxSol)

        assertEquals(BurnerWalletLifecycle.Result.Ok, s.lifecycle.wipe())

        assertEquals(BurnerCapsState(), makeCapsStore().read())
    }
}
