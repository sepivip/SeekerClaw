package com.seekerclaw.app.data.wallet

import android.content.Context
import android.content.ContextWrapper
import com.seekerclaw.app.data.caps.BurnerCapsState
import com.seekerclaw.app.data.caps.BurnerCapsState.Lifecycle
import com.seekerclaw.app.data.caps.CapEnforcer
import com.seekerclaw.app.data.caps.CapEnforcer.LedgerStatus
import com.seekerclaw.app.data.caps.ReservationLedger
import com.seekerclaw.app.data.wallet.BurnerWalletLifecycle.Reasons
import com.seekerclaw.app.data.wallet.BurnerWalletLifecycle.Result
import com.seekerclaw.app.testing.BurnerRig
import com.seekerclaw.app.testing.BurnerRig.Companion.key
import com.seekerclaw.app.testing.BurnerRig.Companion.pub
import com.seekerclaw.app.util.SidecarFileLock
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/**
 * BAT-1735 Part 1 — the burner wallet lifecycle (wipe / import / retire / new record) as one fenced
 * operation (Codex G2), its crash recovery, and the review-round fixes. Real ledger + lifecycle
 * over a temp dir; only the Keystore vault is faked ([BurnerRig.FakeVault]), except the two
 * "real vault" cases which drive [EncryptedPrefsKeyVault.wipe] over a [ContextWrapper].
 *
 * Kill points are simulated by making one step fail: [ReservationLedger.beforeWriteForTest] throwing
 * (the write never happens → NotApplied), the checked directory fsync throwing (the rename happened
 * but is not durable → Unconfirmed), or the vault's store/wipe throwing. After each, the invariant
 * is: status is a stop value (never `ok` with a spendable budget), and a retry completes.
 */
class BurnerLifecycleFenceTest {

    private lateinit var dir: File
    private lateinit var rig: BurnerRig

    @Before
    fun setUp() {
        BurnerRig.resetSeams()
        dir = BurnerRig.newTempDir("bat1735-lifecycle")
        rig = BurnerRig(dir)
    }

    @After
    fun tearDown() {
        BurnerRig.resetSeams()
        dir.deleteRecursively()
    }

    private val ledgerDir get() = dir.toPath().toAbsolutePath().normalize()

    /** Throw from the ledger write seam when [pred] matches the state about to be written (null = delete). */
    private fun failLedgerWriteWhen(pred: (BurnerCapsState?) -> Boolean) {
        ReservationLedger.beforeWriteForTest = { s -> if (pred(s)) throw IllegalStateException("test: kill before write") }
    }

    // ------------------------------------------------------------------ crash recovery: wipe

    @Test
    fun `wipe - a failed wiping write changes nothing and the burner stays whole, retry completes`() {
        val before = rig.activeBurner()
        failLedgerWriteWhen { it?.lifecycle == Lifecycle.WIPING }

        assertEquals(Result.Failed("record", "storage_failure"), rig.lifecycle.wipe())
        assertEquals("the record is untouched", before, rig.record())
        assertTrue("the key is untouched", rig.keyFile.exists())

        BurnerRig.resetSeams()
        assertEquals(Result.Ok, rig.lifecycle.wipe())
        assertFalse(rig.keyFile.exists())
        assertFalse(rig.capsFile.exists())
    }

    @Test
    fun `wipe - an unconfirmed wiping write is a stop, the key is untouched, retry completes`() {
        rig.activeBurner()
        BurnerRig.failDirSync { it.toAbsolutePath().normalize() == ledgerDir }

        assertEquals(Result.Failed("record", "storage_failure"), rig.lifecycle.wipe())
        rig.assertStopped("unconfirmed wiping write")
        assertEquals(Lifecycle.WIPING, rig.record()!!.lifecycle)
        assertTrue("the key must not be touched after an unconfirmed fence", rig.keyFile.exists())

        BurnerRig.resetSeams()
        assertEquals(Result.Ok, rig.lifecycle.wipe())
        assertFalse(rig.keyFile.exists())
        assertFalse(rig.capsFile.exists())
        assertEquals(LedgerStatus.OK, rig.enforcer.status().ledger)
    }

    @Test
    fun `wipe - an unconfirmed key removal is a stop, retry completes`() {
        rig.activeBurner()
        rig.vault.wipeMode = BurnerRig.WipeMode.FAIL_KEEP

        assertEquals(Result.Failed("key", "wipe_unconfirmed"), rig.lifecycle.wipe())
        rig.assertStopped("unconfirmed key removal")

        rig.vault.wipeMode = BurnerRig.WipeMode.OK
        assertEquals(Result.Ok, rig.lifecycle.wipe())
        assertFalse(rig.capsFile.exists())
    }

    @Test
    fun `wipe - a failed record delete after the key is gone stays wiping, retry completes`() {
        rig.activeBurner()
        failLedgerWriteWhen { it == null }

        assertEquals(Result.Failed("delete", "storage_failure"), rig.lifecycle.wipe())
        assertFalse("the key was removed", rig.keyFile.exists())
        rig.assertStopped("record delete failed")
        assertEquals(Lifecycle.WIPING, rig.record()!!.lifecycle)

        BurnerRig.resetSeams()
        assertEquals(Result.Ok, rig.lifecycle.wipe())
        assertFalse(rig.capsFile.exists())
    }

    @Test
    fun `wipe - an unconfirmed record delete leaves no record and no key, nothing can spend, retry completes`() {
        rig.activeBurner()
        // Only the final delete's directory sync fails: arm it at the key mutation (after step 1).
        BurnerWalletLifecycle.beforeKeyMutationForTest = {
            BurnerRig.failDirSync { p -> p.toAbsolutePath().normalize() == ledgerDir }
        }

        assertEquals(Result.Failed("delete", "storage_failure"), rig.lifecycle.wipe())
        assertFalse(rig.keyFile.exists())
        assertFalse(rig.capsFile.exists())
        val s = rig.enforcer.status()
        // No record, no key: the genuine no-burner state; nothing to spend with.
        assertEquals(LedgerStatus.OK, s.ledger)
        assertFalse(s.recordPresent)
        assertEquals(CapEnforcer.ReserveResult.Rejected(CapEnforcer.Reasons.BURNER_NOT_CONFIGURED), rig.reserveResult())

        BurnerRig.resetSeams()
        assertEquals("a retry re-runs the checked delete", Result.Ok, rig.lifecycle.wipe())
        assertFalse(rig.capsFile.exists())
    }

    // ------------------------------------------------------------------ crash recovery: import

    @Test
    fun `import - a failed importing write changes nothing, retry completes`() {
        val before = rig.activeBurner(1)
        failLedgerWriteWhen { it?.lifecycle == Lifecycle.IMPORTING }

        assertEquals(Result.Failed("record", "storage_failure"), rig.lifecycle.import(key(2), pub(2)))
        assertEquals(before, rig.record())
        assertEquals(pub(1), kotlinx.coroutines.runBlocking { rig.vault.getPubkey("burner") })

        BurnerRig.resetSeams()
        assertEquals(Result.Ok, rig.lifecycle.import(key(2), pub(2)))
        assertEquals(pub(2), kotlinx.coroutines.runBlocking { rig.vault.getPubkey("burner") })
        assertNotEquals(before.generation, rig.record()!!.generation)
    }

    @Test
    fun `import - an unconfirmed importing write is a stop and the old key is untouched, retry completes`() {
        val before = rig.activeBurner(1)
        BurnerRig.failDirSync { it.toAbsolutePath().normalize() == ledgerDir }

        assertEquals(Result.Failed("record", "storage_failure"), rig.lifecycle.import(key(2), pub(2)))
        rig.assertStopped("unconfirmed importing write")
        assertEquals(pub(1), kotlinx.coroutines.runBlocking { rig.vault.getPubkey("burner") })

        BurnerRig.resetSeams()
        assertEquals(Result.Ok, rig.lifecycle.import(key(2), pub(2)))
        val after = rig.record()!!
        assertEquals(Lifecycle.ACTIVE, after.lifecycle)
        assertNotEquals(before.generation, after.generation)
        assertEquals("a replacement keeps the caps", before.capDailySol, after.capDailySol)
        assertEquals(LedgerStatus.OK, rig.enforcer.status().ledger)
    }

    @Test
    fun `import - an unverified key store is a stop, retry completes`() {
        rig.activeBurner(1)
        rig.vault.failStore = true

        assertEquals(Result.Failed("key", "storage_failure"), rig.lifecycle.import(key(2), pub(2)))
        rig.assertStopped("key store failed")
        assertEquals(Lifecycle.IMPORTING, rig.record()!!.lifecycle)

        rig.vault.failStore = false
        assertEquals(Result.Ok, rig.lifecycle.import(key(2), pub(2)))
        assertEquals(LedgerStatus.OK, rig.enforcer.status().ledger)
    }

    @Test
    fun `import - a failed activate write after the key is stored is a stop, retry completes`() {
        rig.activeBurner(1)
        failLedgerWriteWhen { it?.lifecycle == Lifecycle.ACTIVE }

        assertEquals(Result.Failed("activate", "storage_failure"), rig.lifecycle.import(key(2), pub(2)))
        rig.assertStopped("activate failed")
        assertEquals("the new key is stored", pub(2), kotlinx.coroutines.runBlocking { rig.vault.getPubkey("burner") })

        BurnerRig.resetSeams()
        assertEquals(Result.Ok, rig.lifecycle.import(key(2), pub(2)))
        assertEquals(LedgerStatus.OK, rig.enforcer.status().ledger)
    }

    @Test
    fun `first import - a failed key store leaves an importing zero-cap record, never spendable, retry completes`() {
        rig.vault.failStore = true
        assertEquals(Result.Failed("key", "storage_failure"), rig.lifecycle.import(key(1), pub(1)))
        rig.assertStopped("first import key store failed")
        assertEquals("0", rig.record()!!.capDailySol)

        rig.vault.failStore = false
        assertEquals(Result.Ok, rig.lifecycle.import(key(1), pub(1)))
        assertEquals(Lifecycle.ACTIVE, rig.record()!!.lifecycle)
    }

    @Test
    fun `new spending record over an unreadable ledger - a failed write keeps it unreadable, retry sets a hold to midnight`() {
        rig.activeBurner(1)
        rig.capsFile.writeText("{ not json")
        rig.assertStopped("unreadable", LedgerStatus.UNREADABLE)

        failLedgerWriteWhen { true }
        assertEquals(Result.Failed("record", "storage_failure"), rig.lifecycle.startNewRecord())
        assertEquals(LedgerStatus.UNREADABLE, rig.enforcer.status().ledger)

        BurnerRig.resetSeams()
        assertEquals(Result.Ok, rig.lifecycle.startNewRecord())
        val s = rig.enforcer.status()
        assertEquals(LedgerStatus.RECOVERY_HOLD, s.ledger)
        assertEquals(BurnerRig.DAY0 + BurnerRig.DAY, s.spendBlockedUntilMs)
        assertEquals("0", s.capDailySol)
        // A caps save keeps the hold; a positive reserve is refused until midnight.
        kotlinx.coroutines.runBlocking { rig.enforcer.setCaps(BurnerRig.CAP_PER_TX, BurnerRig.CAP_PER_TX, BurnerRig.CAP_DAILY, BurnerRig.CAP_DAILY) }
        assertEquals(CapEnforcer.ReserveResult.Rejected(CapEnforcer.Reasons.RECOVERY_HOLD), rig.reserveResult())
        rig.clock.set(BurnerRig.DAY0 + BurnerRig.DAY)
        assertEquals(LedgerStatus.OK, rig.enforcer.status().ledger)
        assertTrue(rig.reserveResult() is CapEnforcer.ReserveResult.Ok)
        // Not recoverable over a valid record.
        assertEquals(Result.Refused(Reasons.NOT_RECOVERABLE), rig.lifecycle.startNewRecord())
    }

    // ------------------------------------------------------------------ round 1 (1): retired identity

    @Test
    fun `wipe records the retiredPubkey in the wiping record BEFORE the key mutation`() {
        rig.activeBurner(1)
        val seen = AtomicReference<BurnerCapsState?>()
        val keyPresent = AtomicReference<Boolean>()
        BurnerWalletLifecycle.beforeKeyMutationForTest = { op ->
            assertEquals("wipe", op)
            // A fresh store: what is on disk, not the writer's in-memory state.
            seen.set((rig.recordFromDisk() as com.seekerclaw.app.util.CrossProcessStore.ReadState.Present).value)
            keyPresent.set(rig.keyFile.exists())
        }
        assertEquals(Result.Ok, rig.lifecycle.wipe())
        assertEquals(Lifecycle.WIPING, seen.get()!!.lifecycle)
        assertEquals(pub(1), seen.get()!!.retiredPubkey)
        assertTrue("the record was written while the key was still there", keyPresent.get())
    }

    /** An active burner whose wipe overwrote the key (no longer decrypts) but could not confirm the unlink, then Retire. */
    private fun retiredAfterGarbledWipe(tag: Int = 1): BurnerCapsState {
        rig.activeBurner(tag)
        rig.vault.wipeMode = BurnerRig.WipeMode.FAIL_GARBLE
        assertEquals(Result.Failed("key", "wipe_unconfirmed"), rig.lifecycle.wipe())
        assertNull("the key no longer decrypts", kotlinx.coroutines.runBlocking { rig.vault.getPubkey("burner") })
        assertTrue("but the file remains", rig.keyFile.exists())
        assertEquals(Result.Ok, rig.lifecycle.retire())
        return rig.record()!!
    }

    @Test
    fun `retire after the key stopped decrypting keeps the pubkey recorded at wipe start`() {
        val r = retiredAfterGarbledWipe(1)
        assertEquals(Lifecycle.RETIRED, r.lifecycle)
        assertEquals(pub(1), r.retiredPubkey)
        assertEquals(LedgerStatus.RETIRED, rig.enforcer.status().ledger)
        assertEquals(CapEnforcer.ReserveResult.Rejected(CapEnforcer.Reasons.BURNER_NOT_CONFIGURED), rig.reserveResult())
    }

    @Test
    fun `import of the retired pubkey is refused at RETIRED`() {
        val r = retiredAfterGarbledWipe(1)
        assertEquals(Result.Refused(Reasons.RETIRED_KEY), rig.lifecycle.import(key(1), pub(1)))
        assertEquals("nothing changed", r, rig.record())
    }

    @Test
    fun `import of the retired pubkey is refused at IMPORTING, and a different key's import clears it`() {
        retiredAfterGarbledWipe(1)
        // An interrupted import of ANOTHER key leaves `importing` with the retired pubkey kept.
        rig.vault.failStore = true
        assertEquals(Result.Failed("key", "storage_failure"), rig.lifecycle.import(key(2), pub(2)))
        val importing = rig.record()!!
        assertEquals(Lifecycle.IMPORTING, importing.lifecycle)
        assertEquals(pub(1), importing.retiredPubkey)

        rig.vault.failStore = false
        assertEquals(Result.Refused(Reasons.RETIRED_KEY), rig.lifecycle.import(key(1), pub(1)))
        assertEquals("nothing changed", importing, rig.record())

        assertEquals(Result.Ok, rig.lifecycle.import(key(2), pub(2)))
        assertEquals(Lifecycle.ACTIVE, rig.record()!!.lifecycle)
        assertNull("a different key's completed import clears the retired pubkey", rig.record()!!.retiredPubkey)
    }

    @Test
    fun `RETIRED with an unknown pubkey refuses every import until a wipe confirms removal`() {
        rig.activeBurner(1)
        rig.keyFile.writeBytes(ByteArray(7)) // the key no longer decrypts before the wipe even starts
        rig.vault.wipeMode = BurnerRig.WipeMode.FAIL_KEEP
        assertEquals(Result.Failed("key", "wipe_unconfirmed"), rig.lifecycle.wipe())
        assertNull(rig.record()!!.retiredPubkey)
        assertEquals(Result.Ok, rig.lifecycle.retire())
        assertEquals(Lifecycle.RETIRED, rig.record()!!.lifecycle)
        assertNull(rig.record()!!.retiredPubkey)

        for (t in listOf(1, 2, 3)) {
            assertEquals("tag $t", Result.Refused(Reasons.RETIRED_KEY_UNKNOWN), rig.lifecycle.import(key(t), pub(t)))
        }
        rig.vault.wipeMode = BurnerRig.WipeMode.OK
        assertEquals(Result.Ok, rig.lifecycle.wipe())
        assertEquals(Result.Ok, rig.lifecycle.import(key(2), pub(2)))
    }

    @Test
    fun `retire is refused unless a wipe is in progress`() {
        val r = rig.activeBurner(1)
        assertEquals(Result.Refused(Reasons.NOT_WIPING), rig.lifecycle.retire())
        assertEquals(r, rig.record())
    }

    // ------------------------------------------------------------------ round 1 (3): Finish-wipe fence re-write

    @Test
    fun `Finish wipe re-writes the existing wiping record with the SAME generation (confirm)`() {
        rig.activeBurner(1)
        rig.vault.wipeMode = BurnerRig.WipeMode.FAIL_KEEP
        assertEquals(Result.Failed("key", "wipe_unconfirmed"), rig.lifecycle.wipe())
        val wiping = rig.record()!!
        assertEquals(Lifecycle.WIPING, wiping.lifecycle)

        val writes = Collections.synchronizedList(mutableListOf<BurnerCapsState?>())
        ReservationLedger.beforeWriteForTest = { writes += it }
        rig.vault.wipeMode = BurnerRig.WipeMode.OK
        assertEquals(Result.Ok, rig.lifecycle.wipe())

        assertEquals("one fence re-write, then the delete", 2, writes.size)
        assertEquals("the fence is re-written unchanged (equal state, confirm = true)", wiping, writes[0])
        assertEquals(wiping.generation, writes[0]!!.generation)
        assertNull("then the record delete", writes[1])
    }

    // ------------------------------------------------------------------ round 2: stale wipe

    @Test
    fun `a wipe carrying a stale generation is refused and touches nothing, the current one proceeds`() {
        val g1 = retiredAfterGarbledWipe(1).generation
        assertNotNull(g1)
        // The screen showed RETIRED G1; an import completes before it refreshes.
        assertEquals(Result.Ok, rig.lifecycle.import(key(2), pub(2)))
        val active = rig.record()!!
        val g2 = active.generation
        assertNotEquals(g1, g2)
        rig.vault.wipeMode = BurnerRig.WipeMode.OK

        assertEquals(Result.Refused(Reasons.STALE), rig.lifecycle.wipe(BurnerWalletLifecycle.SeenRecord(g1, Lifecycle.RETIRED)))
        assertTrue("the new key is still present", rig.keyFile.exists())
        assertEquals(pub(2), kotlinx.coroutines.runBlocking { rig.vault.getPubkey("burner") })
        assertEquals("the record is untouched", active, rig.record())
        // A screen that saw no readable record is stale too while one exists.
        assertEquals(Result.Refused(Reasons.STALE), rig.lifecycle.wipe(BurnerWalletLifecycle.SeenRecord(null, null)))
        assertTrue(rig.keyFile.exists())
        assertEquals(active, rig.record())

        assertEquals(Result.Ok, rig.lifecycle.wipe(BurnerWalletLifecycle.SeenRecord(g2, Lifecycle.ACTIVE)))
        assertFalse(rig.keyFile.exists())
        assertFalse(rig.capsFile.exists())
    }

    /** One import keeps ONE generation while it moves importing → active: the lifecycle must match too. */
    @Test
    fun `a wipe that saw the record mid-import (same generation, importing) is refused once it is active`() {
        rig.activeBurner(1)
        val shown = AtomicReference<BurnerCapsState>()
        // The screen refreshes while the replacement import is between its record and key steps.
        BurnerWalletLifecycle.beforeKeyMutationForTest = { shown.set(rig.record()) }
        assertEquals(Result.Ok, rig.lifecycle.import(key(2), pub(2)))
        BurnerWalletLifecycle.beforeKeyMutationForTest = null
        val seen = shown.get()!!
        assertEquals(Lifecycle.IMPORTING, seen.lifecycle)
        val now = rig.record()!!
        assertEquals("precondition: same generation", seen.generation, now.generation)
        assertEquals("precondition: now active", Lifecycle.ACTIVE, now.lifecycle)

        assertEquals(
            Result.Refused(Reasons.STALE),
            rig.lifecycle.wipe(BurnerWalletLifecycle.SeenRecord(seen.generation, seen.lifecycle)),
        )
        assertTrue("the new key is still present", rig.keyFile.exists())
        assertEquals(pub(2), kotlinx.coroutines.runBlocking { rig.vault.getPubkey("burner") })
        assertEquals("the record is untouched", now, rig.record())

        assertEquals(Result.Ok, rig.lifecycle.wipe(BurnerWalletLifecycle.SeenRecord(now.generation, now.lifecycle)))
        assertFalse(rig.keyFile.exists())
    }

    @Test
    fun `a wipe that saw no record proceeds when there is still none`() {
        // A key with no record (record_missing): the screen saw no readable record.
        File(dir, "burner_keys").mkdirs()
        rig.keyFile.writeBytes(key(1))
        assertEquals(Result.Ok, rig.lifecycle.wipe(BurnerWalletLifecycle.SeenRecord(null, null)))
        assertFalse(rig.keyFile.exists())
    }

    // ------------------------------------------------------------------ G2: the vault lock spans the operation

    /** Runs [op] on a thread that pauses at the key mutation; returns (paused latch, release latch, result ref, thread). */
    private class Paused(val reached: CountDownLatch, val release: CountDownLatch, val result: AtomicReference<Result>, val thread: Thread)

    private fun startPaused(op: () -> Result): Paused {
        val reached = CountDownLatch(1)
        val release = CountDownLatch(1)
        val first = java.util.concurrent.atomic.AtomicBoolean(true)
        BurnerWalletLifecycle.beforeKeyMutationForTest = {
            if (first.compareAndSet(true, false)) {
                reached.countDown()
                assertTrue("test hung", release.await(15, TimeUnit.SECONDS))
            }
        }
        val result = AtomicReference<Result>()
        val t = Thread { result.set(op()) }.apply { start() }
        assertTrue("op never reached the key mutation", reached.await(10, TimeUnit.SECONDS))
        return Paused(reached, release, result, t)
    }

    @Test
    fun `a second lifecycle op from the other process is Busy within its budget while the first is paused before its key mutation`() {
        rig.activeBurner(1)
        val p = startPaused { rig.lifecycle.import(key(2), pub(2)) }
        val pausedState = rig.record()!!
        assertEquals(Lifecycle.IMPORTING, pausedState.lifecycle)

        // The other process: its own SidecarFileLock instance on the same burner_key.lock.
        val other = rig.newLifecycle(vaultLock = SidecarFileLock({ dir }, BurnerWalletLifecycle.VAULT_LOCK_NAME, 400L))
        val t0 = System.nanoTime()
        val r = other.wipe()
        val elapsedMs = (System.nanoTime() - t0) / 1_000_000
        assertEquals(Result.Busy, r)
        assertTrue("waited the budget ($elapsedMs ms)", elapsedMs >= 350)
        assertTrue("bounded by the budget ($elapsedMs ms)", elapsedMs < 4_000)
        assertEquals("the Busy op changed nothing", pausedState, rig.record())
        assertTrue(rig.keyFile.exists())

        p.release.countDown()
        p.thread.join(10_000)
        assertEquals(Result.Ok, p.result.get())
        assertEquals(Lifecycle.ACTIVE, rig.record()!!.lifecycle)
        assertEquals(pub(2), kotlinx.coroutines.runBlocking { rig.vault.getPubkey("burner") })
    }

    @Test
    fun `a second lifecycle op in this process is Busy too (same lock instance, another thread)`() {
        rig.activeBurner(1)
        val sameInstance = rig.newLifecycle(vaultLock = SidecarFileLock({ dir }, BurnerWalletLifecycle.VAULT_LOCK_NAME, 400L))
        val p = startPaused { sameInstance.wipe() }
        val r = AtomicReference<Result>()
        val t = Thread { r.set(sameInstance.import(key(2), pub(2))) }.apply { start() }
        t.join(10_000)
        assertEquals(Result.Busy, r.get())
        assertEquals(Lifecycle.WIPING, rig.record()!!.lifecycle)
        p.release.countDown()
        p.thread.join(10_000)
        assertEquals(Result.Ok, p.result.get())
    }

    @Test
    fun `a second lifecycle op released within its budget waits and runs strictly after the first`() {
        rig.activeBurner(1)
        val p = startPaused { rig.lifecycle.import(key(2), pub(2)) }
        val order = Collections.synchronizedList(mutableListOf<String>())
        ReservationLedger.beforeWriteForTest = { s -> order += (s?.lifecycle ?: "delete") }

        val other = rig.newLifecycle(vaultLock = SidecarFileLock({ dir }, BurnerWalletLifecycle.VAULT_LOCK_NAME, 8_000L))
        val r = AtomicReference<Result>()
        val t = Thread { r.set(other.wipe()) }.apply { start() }
        Thread.sleep(300)
        assertTrue("the second op must still be waiting", t.isAlive)
        assertTrue("no ledger write from the waiting op: $order", order.isEmpty())
        p.release.countDown()
        p.thread.join(10_000)
        t.join(10_000)
        assertEquals(Result.Ok, p.result.get())
        assertEquals(Result.Ok, r.get())
        assertEquals(listOf(Lifecycle.ACTIVE, Lifecycle.WIPING, "delete"), order)
        assertFalse(rig.keyFile.exists())
    }

    // ------------------------------------------------------------------ round 1 (2): real vault, checked wipe

    private fun realVault(): EncryptedPrefsKeyVault = EncryptedPrefsKeyVault(object : ContextWrapper(null) {
        override fun getApplicationContext(): Context = this
        override fun getFilesDir(): File = dir
    })

    private fun isKeyDir(p: java.nio.file.Path) = p.toAbsolutePath().normalize() == File(dir, "burner_keys").toPath().toAbsolutePath().normalize()

    @Test
    fun `real vault - Finish wipe with the key already absent but the directory sync failing stays wiping`() {
        val lc = rig.newLifecycle(keyVault = realVault())
        File(dir, "burner_keys").mkdirs() // the earlier attempt unlinked the key; the dir remains
        val wiping = BurnerCapsState(generation = "gen-w", lifecycle = Lifecycle.WIPING, retiredPubkey = pub(1))
        rig.store.writeVerified(wiping)
        BurnerRig.failDirSync(::isKeyDir)

        assertEquals(Result.Failed("key", "wipe_unconfirmed"), lc.wipe())
        assertEquals("the record stays wiping, same generation", wiping, rig.record())
        rig.assertStopped("absence not durable")

        BurnerRig.resetSeams()
        assertEquals(Result.Ok, lc.wipe())
        assertFalse(rig.capsFile.exists())
    }

    @Test
    fun `real vault - a key unlink whose directory sync fails is wipe_unconfirmed, Finish wipe completes`() {
        val lc = rig.newLifecycle(keyVault = realVault())
        File(dir, "burner_keys").mkdirs()
        rig.keyFile.writeBytes(ByteArray(80) { it.toByte() }) // ciphertext stand-in (does not decrypt in a JVM)
        // Caps admit the 1,000 reserve, so the refusal below can only come from the lifecycle.
        rig.store.writeVerified(
            BurnerCapsState(generation = "gen-a", lifecycle = Lifecycle.ACTIVE, capDailySol = "1000000", capPerTxSol = "1000000"),
        )
        BurnerRig.failDirSync(::isKeyDir)

        assertEquals(Result.Failed("key", "wipe_unconfirmed"), lc.wipe())
        assertEquals(Lifecycle.WIPING, rig.record()!!.lifecycle)
        assertFalse("the first wipe already unlinked the key; only its directory sync failed", rig.keyFile.exists())
        rig.assertStopped("unlink not durable")
        assertEquals(
            CapEnforcer.ReserveResult.Rejected(CapEnforcer.Reasons.LIFECYCLE_INCOMPLETE),
            rig.reserveResult(),
        )

        BurnerRig.resetSeams()
        assertEquals(Result.Ok, lc.wipe())
        assertFalse(rig.keyFile.exists())
        assertFalse(rig.capsFile.exists())
    }

    // ------------------------------------------------------------------ round 3

    private fun isCapsDir(p: java.nio.file.Path) = p.toAbsolutePath().normalize() == dir.toPath().toAbsolutePath().normalize()

    /** CodeRabbit R3: the `active` rename can land while its directory sync fails. */
    @Test
    fun `an activation whose directory sync fails once is re-confirmed, and the import reports Ok`() {
        val failNext = java.util.concurrent.atomic.AtomicBoolean(false)
        val armed = java.util.concurrent.atomic.AtomicBoolean(false)
        ReservationLedger.beforeWriteForTest = { st ->
            if (st?.lifecycle == Lifecycle.ACTIVE && armed.compareAndSet(false, true)) failNext.set(true)
        }
        BurnerRig.failDirSync { p -> isCapsDir(p) && failNext.getAndSet(false) }

        assertEquals(Result.Ok, rig.lifecycle.import(key(1), pub(1)))
        assertTrue("the activation's first sync really failed", armed.get())
        assertEquals(Lifecycle.ACTIVE, rig.record()!!.lifecycle)
    }

    /** CodeRabbit R3: same generation and stage, but the key the screen showed is not the key on disk. */
    @Test
    fun `a wipe whose shown address differs from the key on disk is refused, the matching one proceeds`() {
        val r = rig.activeBurner(1)
        rig.vault.wipeMode = BurnerRig.WipeMode.OK

        val wrongKey = BurnerWalletLifecycle.SeenRecord(r.generation, Lifecycle.ACTIVE, pub(9))
        assertEquals(Result.Refused(Reasons.STALE), rig.lifecycle.wipe(wrongKey))
        assertTrue("the key is untouched", rig.keyFile.exists())
        assertEquals(r, rig.record())

        val shown = BurnerWalletLifecycle.SeenRecord(r.generation, Lifecycle.ACTIVE, pub(1))
        assertEquals(Result.Ok, rig.lifecycle.wipe(shown))
        assertFalse(rig.keyFile.exists())
    }

    // ------------------------------------------------------------------ Codex diff review (3f5f00bd)

    /** G3: only confirmed absence of BOTH record and key is "no burner". */
    @Test
    fun `an active record whose key file is gone reports unavailable, not no-burner`() {
        rig.activeBurner(1)
        assertEquals(LedgerStatus.OK, rig.enforcer.status().ledger)
        assertTrue(rig.keyFile.delete())
        assertEquals(LedgerStatus.UNAVAILABLE, rig.enforcer.status().ledger)
        // Both gone is the genuine no-burner state.
        assertTrue(rig.capsFile.delete())
        assertEquals(LedgerStatus.OK, rig.enforcer.status().ledger)
    }

    /** G2: a delayed Retire from a stale screen must not retire a newer wipe. */
    @Test
    fun `a stale Retire is refused against a newer wiping generation, the shown one retires`() {
        rig.activeBurner(1)
        rig.vault.wipeMode = BurnerRig.WipeMode.FAIL_KEEP
        assertEquals(Result.Failed("key", "wipe_unconfirmed"), rig.lifecycle.wipe())
        val shown = rig.record()!!
        assertEquals(Lifecycle.WIPING, shown.lifecycle)
        val seenOld = BurnerWalletLifecycle.SeenRecord(shown.generation, Lifecycle.WIPING, pub(1), true)
        // Meanwhile: the wipe finishes, a new key is imported, and its wipe also stalls.
        rig.vault.wipeMode = BurnerRig.WipeMode.OK
        assertEquals(Result.Ok, rig.lifecycle.wipe())
        rig.activeBurner(2)
        rig.vault.wipeMode = BurnerRig.WipeMode.FAIL_KEEP
        assertEquals(Result.Failed("key", "wipe_unconfirmed"), rig.lifecycle.wipe())
        val newer = rig.record()!!
        assertNotEquals(shown.generation, newer.generation)

        assertEquals(Result.Refused(Reasons.STALE), rig.lifecycle.retire(seenOld))
        assertEquals("the newer wipe is untouched", newer, rig.record())

        val seenNew = BurnerWalletLifecycle.SeenRecord(newer.generation, Lifecycle.WIPING, pub(2), true)
        assertEquals(Result.Ok, rig.lifecycle.retire(seenNew))
        assertEquals(Lifecycle.RETIRED, rig.record()!!.lifecycle)
    }

    /** G2: Reset / Start new record is tied to the key and record state the user saw. */
    @Test
    fun `a stale Reset is refused for a changed key or recovery state, the shown one proceeds`() {
        rig.activeBurner(1)
        assertTrue(rig.capsFile.delete()) // RECORD_MISSING: key present, no record
        val sawKey1 = BurnerWalletLifecycle.SeenRecord(null, null, pub(1), false)
        rig.keyFile.writeBytes(key(2)) // the key changed since the screen loaded

        assertEquals(Result.Refused(Reasons.STALE), rig.lifecycle.startNewRecord(sawKey1))
        assertFalse("nothing written", rig.capsFile.exists())
        // A screen that could not read the key can't tie a record to it.
        assertEquals(
            Result.Refused(Reasons.KEY_UNREADABLE),
            rig.lifecycle.startNewRecord(BurnerWalletLifecycle.SeenRecord(null, null, null, false)),
        )
        // A screen that saw an unreadable record, while there is now none, is stale.
        assertEquals(
            Result.Refused(Reasons.STALE),
            rig.lifecycle.startNewRecord(BurnerWalletLifecycle.SeenRecord(null, null, pub(2), true)),
        )
        assertFalse(rig.capsFile.exists())

        assertEquals(Result.Ok, rig.lifecycle.startNewRecord(BurnerWalletLifecycle.SeenRecord(null, null, pub(2), false)))
        val r = rig.record()!!
        assertEquals(Lifecycle.ACTIVE, r.lifecycle)
        assertTrue("spending held until the next UTC midnight", r.spendBlockedUntilMs > 0)
    }
}
