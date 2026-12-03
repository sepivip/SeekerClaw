package com.seekerclaw.app.testing

import com.seekerclaw.app.bridge.burner.BurnerBridgeEndpoints
import com.seekerclaw.app.bridge.burner.JupiterOwnershipEndpoint
import com.seekerclaw.app.bridge.burner.JupiterOwnershipState
import com.seekerclaw.app.data.caps.BurnerCapsState
import com.seekerclaw.app.data.caps.CapEnforcer
import com.seekerclaw.app.data.caps.ReservationLedger
import com.seekerclaw.app.data.wallet.BurnerWalletLifecycle
import com.seekerclaw.app.data.wallet.EncryptedPrefsKeyVault
import com.seekerclaw.app.data.wallet.KeyFileState
import com.seekerclaw.app.data.wallet.KeyVault
import com.seekerclaw.app.data.wallet.SigningException
import com.seekerclaw.app.util.CrossProcessStore
import com.seekerclaw.app.util.SafeFs
import com.seekerclaw.app.util.SidecarFileLock
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import java.io.File
import java.io.IOException
import java.math.BigInteger
import java.nio.file.Path
import java.util.concurrent.atomic.AtomicLong

/**
 * BAT-1735 Part 1 test rig: the REAL ledger, CapEnforcer, BurnerWalletLifecycle and bridge
 * endpoints over one temp `filesDir`, with only the Keystore-backed vault faked ([FakeVault], which
 * keeps the key at the same path `EncryptedPrefsKeyVault` uses, so the production lstat helper
 * [EncryptedPrefsKeyVault.keyFileStateAt] sees it).
 *
 * Key convention: [key] (tag) is 64 bytes of `tag`; its pubkey is `"Pub-<tag>"`. A key file that is
 * not exactly 64 bytes "does not decrypt" (getPubkey → null).
 *
 * Static seams ([ReservationLedger.beforeWriteForTest], [BurnerWalletLifecycle.beforeKeyMutationForTest],
 * [SafeFs.dirSyncChecked]) are process-wide: every test class using the rig calls [resetSeams] in
 * `@After`.
 */
class BurnerRig(
    val dir: File,
    startMs: Long = DAY0 + 12 * HOUR,
) {
    val clock = AtomicLong(startMs)
    val keyFile: File get() = File(File(dir, "burner_keys"), "burner")
    val capsFile: File get() = File(dir, BurnerCapsState.FILE_NAME)

    val store: CrossProcessStore<BurnerCapsState> = newStore()
    val ledger = ReservationLedger(store)
    val keyState: () -> KeyFileState = { EncryptedPrefsKeyVault.keyFileStateAt(dir, "burner") }
    val vault = FakeVault()
    val enforcer = CapEnforcer(ledger = ledger, clock = { clock.get() }, keyFileState = keyState)
    val lifecycle: BurnerWalletLifecycle = newLifecycle()

    fun newStore(): CrossProcessStore<BurnerCapsState> = CrossProcessStore(
        filesDir = dir,
        fileName = BurnerCapsState.FILE_NAME,
        serializer = BurnerCapsState.serializer(),
        initial = BurnerCapsState(),
    )

    /**
     * A lifecycle over the same ledger. [vaultLockTimeoutMs] bounds its vault-lock wait; a fresh
     * [SidecarFileLock] instance stands in for the OTHER process (its own in-JVM lock, same file).
     */
    fun newLifecycle(
        keyVault: KeyVault = vault,
        vaultLock: SidecarFileLock = SidecarFileLock({ dir }, BurnerWalletLifecycle.VAULT_LOCK_NAME, BurnerWalletLifecycle.VAULT_LOCK_BUDGET_MS),
    ): BurnerWalletLifecycle = BurnerWalletLifecycle(
        ledger = ledger,
        keyVault = keyVault,
        vaultLock = vaultLock,
        keyFileState = keyState,
        clock = { clock.get() },
    )

    fun endpoints(keyVault: KeyVault = vault): BurnerBridgeEndpoints {
        val ownDir = File(dir, "own").apply { mkdirs() }
        val ownStore = CrossProcessStore(
            filesDir = ownDir,
            fileName = JupiterOwnershipState.FILE_NAME,
            serializer = JupiterOwnershipState.serializer(),
            initial = JupiterOwnershipState(),
        )
        return BurnerBridgeEndpoints(keyVault = keyVault, capEnforcer = enforcer, jupiterOwnership = JupiterOwnershipEndpoint(ownStore))
    }

    /** The validated record on disk, or null when absent/unreadable. */
    fun record(): BurnerCapsState? = (ledger.readValidated() as? ReservationLedger.Read.Present)?.state

    /** The record as a FRESH store reads it from disk (no in-memory state of [store]). */
    fun recordFromDisk(): CrossProcessStore.ReadState<BurnerCapsState> = newStore().readState()

    /** Imports key [tag] and sets non-zero caps: an active burner with spendable budget. */
    fun activeBurner(tag: Int = 1): BurnerCapsState {
        assertEquals(BurnerWalletLifecycle.Result.Ok, lifecycle.import(key(tag), pub(tag)))
        assertEquals(CapEnforcer.CapsResult.Saved, runBlocking { enforcer.setCaps(CAP_PER_TX, CAP_PER_TX, CAP_DAILY, CAP_DAILY) })
        val r = record()!!
        assertEquals(BurnerCapsState.Lifecycle.ACTIVE, r.lifecycle)
        return r
    }

    fun reserve(amount: Long = 1_000L, ttlMs: Long = 60_000L): String =
        when (val r = runBlocking { enforcer.reserve("burner.daily.sol", BigInteger.valueOf(amount), ttlMs) }) {
            is CapEnforcer.ReserveResult.Ok -> r.reservationId
            is CapEnforcer.ReserveResult.Rejected -> throw AssertionError("reserve rejected: ${r.reason}")
        }

    fun reserveResult(amount: Long = 1_000L): CapEnforcer.ReserveResult =
        runBlocking { enforcer.reserve("burner.daily.sol", BigInteger.valueOf(amount)) }

    /**
     * The fail-closed invariant after an interrupted lifecycle step: status is a STOP value and a
     * positive reserve is refused. Never `ok` with a spendable budget.
     */
    fun assertStopped(msg: String, vararg allowed: String = arrayOf(CapEnforcer.LedgerStatus.LIFECYCLE_INCOMPLETE)) {
        val s = enforcer.status()
        assertTrue("$msg: ledger ${s.ledger} not in ${allowed.toList()}", s.ledger in allowed)
        val r = reserveResult()
        assertTrue("$msg: a positive reserve must be refused, got $r", r is CapEnforcer.ReserveResult.Rejected)
    }

    /**
     * A file-backed KeyVault. [wipeMode] simulates an unconfirmed removal; [failStore] an
     * unverified store; [afterGetPubkey] runs ONCE after getPubkey read the key (status races);
     * [onSign] runs inside signTransaction (the moment the key is loaded).
     */
    inner class FakeVault : KeyVault {
        @Volatile var failStore = false
        @Volatile var wipeMode = WipeMode.OK
        @Volatile var decrypts = true
        @Volatile var afterGetPubkey: (() -> Unit)? = null
        @Volatile var onSign: (() -> Unit)? = null
        @Volatile var signFailure: Exception? = null
        @Volatile var signCount = 0
        /** Every array signTransaction returned, so a test can check it was zeroed. */
        val returned = java.util.Collections.synchronizedList(mutableListOf<ByteArray>())

        override suspend fun store(id: String, expanded64: ByteArray) {
            try {
                if (failStore) throw SigningException("storage_failure", "test: store not verified")
                File(dir, "burner_keys").mkdirs()
                keyFile.writeBytes(expanded64.copyOf())
            } finally {
                java.util.Arrays.fill(expanded64, 0)
            }
        }

        override suspend fun signTransaction(id: String, txBytes: ByteArray, allowPartiallySigned: Boolean): ByteArray {
            signCount++
            onSign?.invoke()
            signFailure?.let { throw it }
            val out = ByteArray(64) { 0x5A }
            returned += out
            return out
        }

        override suspend fun getPubkey(id: String): String? {
            val pk = if (!decrypts || !keyFile.isFile) null else keyFile.readBytes().let { b -> if (b.size == 64) "Pub-${b[32]}" else null }
            afterGetPubkey?.let { hook ->
                afterGetPubkey = null
                hook()
            }
            return pk
        }

        override suspend fun wipe(id: String) {
            when (wipeMode) {
                WipeMode.OK -> {
                    keyFile.delete()
                    if (keyFile.exists()) throw SigningException("wipe_unconfirmed", "test: still present")
                }
                WipeMode.FAIL_KEEP -> throw SigningException("wipe_unconfirmed", "test: removal not confirmed")
                // The overwrite landed (the key no longer decrypts) but the unlink is unconfirmed.
                WipeMode.FAIL_GARBLE -> {
                    keyFile.writeBytes(ByteArray(7))
                    throw SigningException("wipe_unconfirmed", "test: overwritten, unlink not confirmed")
                }
            }
        }
    }

    enum class WipeMode { OK, FAIL_KEEP, FAIL_GARBLE }

    companion object {
        const val HOUR = 3_600_000L
        const val DAY = 86_400_000L

        /** A UTC midnight. */
        const val DAY0 = 1_699_920_000_000L
        const val CAP_PER_TX = "1000000"
        const val CAP_DAILY = "5000000"

        fun key(tag: Int) = ByteArray(64) { tag.toByte() }
        fun pub(tag: Int) = "Pub-$tag"

        val ORIGINAL_DIR_SYNC_CHECKED: (Path) -> Unit = SafeFs.dirSyncChecked

        /** Makes the checked directory fsync throw for directories matching [fails]. */
        fun failDirSync(fails: (Path) -> Boolean) {
            SafeFs.dirSyncChecked = { p ->
                if (fails(p)) throw IOException("test: directory fsync failed for $p")
                ORIGINAL_DIR_SYNC_CHECKED(p)
            }
        }

        fun resetSeams() {
            ReservationLedger.beforeWriteForTest = null
            BurnerWalletLifecycle.beforeKeyMutationForTest = null
            SafeFs.dirSyncChecked = ORIGINAL_DIR_SYNC_CHECKED
        }

        fun newTempDir(prefix: String): File = File.createTempFile(prefix, "").apply {
            delete()
            mkdirs()
        }
    }
}
