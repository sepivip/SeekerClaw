package com.seekerclaw.app.data.caps

import com.seekerclaw.app.data.caps.CapEnforcer.CapsResult
import com.seekerclaw.app.data.caps.CapEnforcer.CommitResult
import com.seekerclaw.app.data.caps.CapEnforcer.Reasons
import com.seekerclaw.app.data.caps.ReservationLedger.Change
import com.seekerclaw.app.data.caps.ReservationLedger.Step
import com.seekerclaw.app.data.caps.ReservationLedger.TxResult
import com.seekerclaw.app.data.wallet.BurnerWalletLifecycle
import com.seekerclaw.app.testing.BurnerRig
import com.seekerclaw.app.testing.BurnerRig.Companion.DAY
import com.seekerclaw.app.testing.BurnerRig.Companion.DAY0
import com.seekerclaw.app.testing.BurnerRig.Companion.HOUR
import com.seekerclaw.app.util.SidecarFileLock
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.math.BigInteger
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/**
 * BAT-1735 Part 1 — the ledger transaction itself: `Change.Write(confirm)`, the disposed-id ring
 * (how an id left: committed / released / swept), the forward-only UTC spend window, and the
 * sidecar lock failing closed. Real [ReservationLedger] + [CapEnforcer] over a temp dir.
 */
class LedgerTransactionTest {

    private lateinit var dir: File
    private lateinit var rig: BurnerRig

    @Before
    fun setUp() {
        BurnerRig.resetSeams()
        dir = BurnerRig.newTempDir("bat1735-ledger")
        rig = BurnerRig(dir)
    }

    @After
    fun tearDown() {
        BurnerRig.resetSeams()
        dir.deleteRecursively()
    }

    private fun countWrites(): AtomicInteger {
        val n = AtomicInteger()
        ReservationLedger.beforeWriteForTest = { n.incrementAndGet() }
        return n
    }

    private val ledgerDir get() = dir.toPath().toAbsolutePath().normalize()

    // ------------------------------------------------------------------ Change.Write(confirm)

    @Test
    fun `an equal Write is skipped, an equal Write with confirm is re-written and verified`() {
        val s = rig.activeBurner()
        val writes = countWrites()

        assertEquals(TxResult.Done(1), rig.ledger.transaction({ rig.clock.get() }) { _, _ -> Step(Change.Write(s), 1) })
        assertEquals("equal state, no confirm: nothing written", 0, writes.get())

        assertEquals(TxResult.Done(2), rig.ledger.transaction({ rig.clock.get() }) { _, _ -> Step(Change.Write(s, confirm = true), 2) })
        assertEquals("confirm re-writes the equal state", 1, writes.get())

        // ...and a confirm write whose directory sync fails is Unconfirmed, not Done.
        BurnerRig.failDirSync { it.toAbsolutePath().normalize() == ledgerDir }
        assertEquals(TxResult.Unconfirmed(3), rig.ledger.transaction({ rig.clock.get() }) { _, _ -> Step(Change.Write(s, confirm = true), 3) })
    }

    @Test
    fun `a sweep with nothing to remove writes nothing`() {
        rig.activeBurner()
        rig.reserve()
        val writes = countWrites()
        repeat(3) { assertEquals(CapEnforcer.SweepResult.Swept(0), runBlocking { rig.enforcer.sweepStale() }) }
        assertEquals(0, writes.get())
    }

    @Test
    fun `an identical caps save is re-written each time`() {
        rig.activeBurner()
        val writes = countWrites()
        repeat(2) {
            assertEquals(CapsResult.Saved, runBlocking { rig.enforcer.setCaps("10", "10", "100", "100") })
        }
        assertEquals(2, writes.get())
        assertEquals(CapsResult.Saved, runBlocking { rig.enforcer.setCaps("10", "10", "100", "100") })
        assertEquals(3, writes.get())
    }

    @Test
    fun `an identical caps save after an unconfirmed one reports Saved only once a verified write succeeds`() {
        rig.activeBurner()
        BurnerRig.failDirSync { it.toAbsolutePath().normalize() == ledgerDir }
        assertEquals(CapsResult.Failed(Reasons.STORAGE_FAILURE), runBlocking { rig.enforcer.setCaps("10", "10", "100", "100") })
        assertEquals("the unconfirmed bytes are visible", "100", rig.record()!!.capDailySol)

        // The same save again: the state on disk is already equal, but durability is unknown.
        assertEquals(CapsResult.Failed(Reasons.STORAGE_FAILURE), runBlocking { rig.enforcer.setCaps("10", "10", "100", "100") })

        BurnerRig.resetSeams()
        val writes = countWrites()
        assertEquals(CapsResult.Saved, runBlocking { rig.enforcer.setCaps("10", "10", "100", "100") })
        assertEquals("Saved came from a real verified write", 1, writes.get())
    }

    // ------------------------------------------------------------------ disposal ring

    @Test
    fun `commit after the sweep dropped an UNSIGNED hold is Expired, not the idempotent AlreadyDisposed`() {
        rig.activeBurner()
        val id = rig.reserve(ttlMs = 1_000)
        rig.clock.addAndGet(5_000)
        assertEquals(CapEnforcer.SweepResult.Swept(1), runBlocking { rig.enforcer.sweepStale() })
        assertEquals(CommitResult.Expired, runBlocking { rig.enforcer.commit(id) })
        assertEquals("never debited", "0", rig.enforcer.status().spentTodaySol)
    }

    @Test
    fun `commit of a released UNSIGNED id is NotFound, not the idempotent AlreadyDisposed`() {
        rig.activeBurner()
        val id = rig.reserve(amount = 9)
        assertEquals(CapEnforcer.ReleaseResult.Released(counted = false), runBlocking { rig.enforcer.release(id, "test") })
        assertEquals(CommitResult.NotFound, runBlocking { rig.enforcer.commit(id) })
        assertEquals("never debited", "0", rig.enforcer.status().spentTodaySol)
    }

    @Test
    fun `replay of a confirmed commit is AlreadyDisposed, writes nothing and debits once`() {
        rig.activeBurner()
        val id = rig.reserve(amount = 9)
        assertEquals(CommitResult.Committed, runBlocking { rig.enforcer.commit(id) })
        val writes = countWrites()
        assertEquals(CommitResult.AlreadyDisposed, runBlocking { rig.enforcer.commit(id) })
        assertEquals(0, writes.get())
        assertEquals("9", rig.enforcer.status().spentTodaySol)
    }

    @Test
    fun `an unconfirmed commit is Failed and its replay is not an idempotent success`() {
        rig.activeBurner()
        val id = rig.reserve(amount = 9)
        BurnerRig.failDirSync { it.toAbsolutePath().normalize() == ledgerDir }
        assertEquals(CommitResult.Failed(Reasons.STORAGE_FAILURE), runBlocking { rig.enforcer.commit(id) })
        BurnerRig.resetSeams()
        // The unconfirmed commit's bytes are visible (entry gone, debited); the id was not
        // remembered as COMMITTED, so the replay is NotFound — never a silent success.
        assertEquals(CommitResult.NotFound, runBlocking { rig.enforcer.commit(id) })
    }

    // ------------------------------------------------------------------ forward-only window

    @Test
    fun `rolloverIfNeeded is pure and forward-only`() {
        val today = BurnerCapsState(windowStartMs = DAY0, spentSol = "100", spentUsdc = "5")
        assertEquals("same day", today, rig.ledger.rolloverIfNeeded(today, DAY0 + 23 * HOUR))
        assertEquals("clock set back one day keeps today", today, rig.ledger.rolloverIfNeeded(today, DAY0 - DAY + HOUR))
        assertEquals(
            today.copy(windowStartMs = DAY0 + DAY, spentSol = "0", spentUsdc = "0"),
            rig.ledger.rolloverIfNeeded(today, DAY0 + DAY + HOUR),
        )
    }

    @Test
    fun `a clock set back one day keeps today's spend, a later day resets totals but keeps pending`() {
        rig.activeBurner()
        assertEquals(CapsResult.Saved, runBlocking { rig.enforcer.setCaps("5000000", "5000000", "5000000", "5000000") })
        val committed = rig.reserve(amount = 3_000_000)
        assertEquals(CommitResult.Committed, runBlocking { rig.enforcer.commit(committed) })
        rig.reserve(amount = 1_000_000, ttlMs = 120_000) // pending across the boundaries below
        assertEquals("4000000", rig.enforcer.status().spentTodaySol)

        // Clock set back one day: today's spend still counts and still bounds the cap.
        rig.clock.set(DAY0 - DAY + 12 * HOUR)
        assertEquals("4000000", rig.enforcer.status().spentTodaySol)
        assertEquals(
            CapEnforcer.ReserveResult.Rejected(Reasons.OVER_DAILY_CAP),
            runBlocking { rig.enforcer.reserve("burner.daily.sol", BigInteger.valueOf(1_000_001)) },
        )
        // A write at the earlier clock keeps the window.
        assertTrue(runBlocking { rig.enforcer.reserve("burner.daily.sol", BigInteger.ZERO) } is CapEnforcer.ReserveResult.Ok)
        assertEquals(DAY0, rig.record()!!.windowStartMs)
        assertEquals("3000000", rig.record()!!.spentSol)

        // A later day: committed totals reset, the pending hold still counts.
        rig.clock.set(DAY0 + DAY + 1)
        assertEquals("1000000", rig.enforcer.status().spentTodaySol)
        assertTrue(runBlocking { rig.enforcer.reserve("burner.daily.sol", BigInteger.ZERO) } is CapEnforcer.ReserveResult.Ok)
        val r = rig.record()!!
        assertEquals(DAY0 + DAY, r.windowStartMs)
        assertEquals("0", r.spentSol)
        assertTrue("pending kept", r.pending.any { it.atomicAmount == "1000000" })
    }

    // ------------------------------------------------------------------ the sidecar lock fails closed

    @Test
    fun `a ledger lock that cannot be opened is NotAcquired - reserve is ledger_busy, the lifecycle is Busy, nothing throws`() {
        rig.activeBurner()
        // A directory at the lock path: the open fails with an IOException.
        val lockDir = File(dir, "blocked")
        File(lockDir, ReservationLedger.LOCK_NAME).mkdirs()
        val blocked = ReservationLedger(rig.store, SidecarFileLock({ lockDir }, ReservationLedger.LOCK_NAME, 200))
        val tx = blocked.transaction({ rig.clock.get() }) { _, _ -> Step(Change.None, 1) }
        assertTrue("$tx", tx is TxResult.NotAcquired)

        val enforcer = CapEnforcer(blocked, { rig.clock.get() }, rig.keyState)
        assertEquals(
            CapEnforcer.ReserveResult.Rejected(Reasons.LEDGER_BUSY),
            runBlocking { enforcer.reserve("burner.daily.sol", BigInteger.ONE) },
        )
        val lc = BurnerWalletLifecycle(blocked, rig.vault, SidecarFileLock({ dir }, BurnerWalletLifecycle.VAULT_LOCK_NAME), rig.keyState, { rig.clock.get() })
        assertEquals(BurnerWalletLifecycle.Result.Busy, lc.wipe())
        assertTrue("nothing changed", rig.keyFile.exists())
    }

    @Test
    fun `a nested acquisition and a missing directory are NotAcquired, not a stall or a throw`() {
        val lock = SidecarFileLock({ dir }, "t.lock", 2_000)
        val t0 = System.nanoTime()
        val inner = lock.withLock { lock.withLock { 1 } }
        assertTrue("$inner", (inner as SidecarFileLock.Outcome.Ran).value is SidecarFileLock.Outcome.NotAcquired)
        assertTrue("fails fast", (System.nanoTime() - t0) / 1_000_000 < 1_000)
        assertTrue(SidecarFileLock({ null }, "t.lock").withLock { 1 } is SidecarFileLock.Outcome.NotAcquired)
    }

    @Test
    fun `the other process holding the ledger lock makes a transaction NotAcquired within its budget`() {
        rig.activeBurner()
        val held = CountDownLatch(1)
        val release = CountDownLatch(1)
        val other = SidecarFileLock({ dir }, ReservationLedger.LOCK_NAME, 5_000)
        val t = Thread { other.withLock { held.countDown(); release.await(10, TimeUnit.SECONDS) } }.apply { start() }
        assertTrue(held.await(5, TimeUnit.SECONDS))
        val t0 = System.nanoTime()
        val r = rig.ledger.transaction({ rig.clock.get() }, budgetMs = 300) { _, _ -> Step(Change.None, 1) }
        val ms = (System.nanoTime() - t0) / 1_000_000
        release.countDown()
        t.join(5_000)
        assertTrue("$r", r is TxResult.NotAcquired)
        assertTrue("bounded ($ms ms)", ms in 250..3_000)
    }
}
