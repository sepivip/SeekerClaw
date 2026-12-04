package com.seekerclaw.app.data.caps

import com.seekerclaw.app.bridge.burner.BurnerBridgeEndpoints
import com.seekerclaw.app.bridge.burner.BurnerBridgeEndpoints.ErrorCodes
import com.seekerclaw.app.data.caps.BurnerCapsState.Lifecycle
import com.seekerclaw.app.data.caps.CapEnforcer.CommitResult
import com.seekerclaw.app.data.caps.CapEnforcer.Reasons
import com.seekerclaw.app.data.caps.CapEnforcer.ReleaseResult
import com.seekerclaw.app.data.caps.CapEnforcer.ReserveResult
import com.seekerclaw.app.data.caps.CapEnforcer.SweepResult
import com.seekerclaw.app.data.caps.ReservationLedger.Change
import com.seekerclaw.app.data.caps.ReservationLedger.Step
import com.seekerclaw.app.data.caps.ReservationLedger.TxResult
import com.seekerclaw.app.data.wallet.SigningException
import com.seekerclaw.app.testing.BurnerRig
import com.seekerclaw.app.testing.BurnerRig.Companion.DAY
import com.seekerclaw.app.testing.BurnerRig.Companion.DAY0
import com.seekerclaw.app.testing.BurnerRig.Companion.HOUR
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.math.BigInteger

/**
 * BAT-1735 Part 2 — every SIGNED burner reservation counts against the daily cap, whatever
 * happens after the signature (contract v2 §2.2–2.5, v2.1 §C/§E/§F, v2.2 §4; Codex G1).
 *
 * Driven through the real [CapEnforcer], [ReservationLedger] and [BurnerBridgeEndpoints] over a
 * temp dir (fake vault only). "Reload" = a second [BurnerRig] on the same directory: a new store,
 * ledger and enforcer with an empty in-memory ring, the way the next `:node` process starts.
 *
 * Signing enters through [BurnerBridgeEndpoints.handleSignTransactionDecoded] (android.util.Base64
 * is stubbed in JVM tests, so a handed-off response carries `signedTxBase64 = null`).
 */
class SignedHoldCountingTest {

    private lateinit var dir: File
    private lateinit var rig: BurnerRig
    private lateinit var ep: BurnerBridgeEndpoints

    @Before
    fun setUp() {
        BurnerRig.resetSeams()
        dir = BurnerRig.newTempDir("bat1735-count")
        rig = BurnerRig(dir)
        ep = rig.endpoints()
    }

    @After
    fun tearDown() {
        BurnerRig.resetSeams()
        dir.deleteRecursively()
    }

    private fun sign(id: String) = ep.handleSignTransactionDecoded(id, ByteArray(16) { 1 })

    private fun signedHold(amount: Long, ttlMs: Long = 60_000L): String {
        val id = rig.reserve(amount = amount, ttlMs = ttlMs)
        val r = sign(id)
        assertEquals("handed off: $r", 200, r.httpStatus)
        assertFalse(r.body.containsKey("error"))
        assertEquals(true, rig.record()!!.pending.single { it.id == id }.signed)
        return id
    }

    private fun spentSol(r: BurnerRig = rig) = BigInteger(r.enforcer.status().spentTodaySol)
    private fun committedSol(r: BurnerRig = rig) = BigInteger(r.record()!!.spentSol)
    private fun scrubbed(res: BurnerBridgeEndpoints.EndpointResult) = ep.scrubResponse(res.body)

    /** The next `:node` process: same directory, same time, empty ring. */
    private fun reload(): BurnerRig = BurnerRig(dir, startMs = rig.clock.get())

    // ------------------------------------------------------------------ G1: the combined path

    @Test
    fun `G1 - signed and handed off, no commit, then reload and expiry - the cap is still charged`() {
        rig.activeBurner()
        signedHold(7_000, ttlMs = 1_000)

        val next = reload()
        next.clock.addAndGet(5_000)
        val swept = runBlocking { next.enforcer.sweepStale() }
        assertTrue("$swept", swept is SweepResult.Swept && swept.counted.single().atomicAmount == "7000")
        assertEquals("counted into spent, not just held", BigInteger.valueOf(7_000), committedSol(next))
        assertTrue(next.record()!!.pending.isEmpty())
        assertEquals(BigInteger.valueOf(7_000), spentSol(next))
    }

    @Test
    fun `G1 - signed, then an ambiguous release (any reason) - counted, and still counted after a reload`() {
        rig.activeBurner()
        val id = signedHold(4_000)

        val res = ep.handleReleaseInternal(id, "broadcast_threw")
        assertEquals(mapOf("ok" to true, "counted" to true), scrubbed(res))
        assertEquals(BigInteger.valueOf(4_000), committedSol())

        val next = reload()
        assertEquals(BigInteger.valueOf(4_000), committedSol(next))
        assertEquals(BigInteger.valueOf(4_000), spentSol(next))
    }

    // ------------------------------------------------------------------ sweep

    @Test
    fun `sweep - counts expired signed holds, drops unsigned ones, and a late commit counts nothing more`() {
        rig.activeBurner()
        val signed = signedHold(3_000, ttlMs = 1_000)
        val unsigned = rig.reserve(amount = 9_000, ttlMs = 1_000)
        rig.clock.addAndGet(2_000)

        val swept = runBlocking { rig.enforcer.sweepStale() } as SweepResult.Swept
        assertEquals(2, swept.removed)
        assertEquals(listOf(signed), swept.counted.map { it.id })
        assertEquals("only the signed hold is counted", BigInteger.valueOf(3_000), committedSol())

        // The commit that arrives after the sweep (a slow Trigger V2 create): idempotent, no double count.
        assertEquals(CommitResult.AlreadyDisposed, runBlocking { rig.enforcer.commit(signed) })
        assertEquals(mapOf("ok" to true, "counted" to true), scrubbed(ep.handleCommitInternal(signed)))
        assertEquals(BigInteger.valueOf(3_000), committedSol())
        // A release of the same id answers from the ring: counted.
        assertEquals(ReleaseResult.Gone(counted = true), runBlocking { rig.enforcer.release(signed, "late") })
        // The dropped unsigned hold: a commit of it is refused, never the idempotent success.
        assertEquals(CommitResult.Expired, runBlocking { rig.enforcer.commit(unsigned) })
        assertEquals(BigInteger.valueOf(3_000), committedSol())
    }

    @Test
    fun `commit then sweep - counted once`() {
        rig.activeBurner()
        val id = signedHold(2_000, ttlMs = 1_000)
        assertEquals(CommitResult.Committed, runBlocking { rig.enforcer.commit(id) })
        rig.clock.addAndGet(5_000)
        assertEquals(SweepResult.Swept(0), runBlocking { rig.enforcer.sweepStale() })
        assertEquals(BigInteger.valueOf(2_000), committedSol())
    }

    // ------------------------------------------------------------------ commit

    @Test
    fun `commit of a hold past its TTL is counted (not refused), and its replay counts nothing more`() {
        rig.activeBurner()
        val id = signedHold(6_000, ttlMs = 1_000)
        rig.clock.addAndGet(65_000) // a Trigger V2 create: 60 s POST + 5 s recovery wait

        val r1 = ep.handleCommitInternal(id)
        assertEquals(mapOf("ok" to true, "counted" to true), scrubbed(r1))
        val r2 = ep.handleCommitInternal(id)
        assertEquals(mapOf("ok" to true, "counted" to true), scrubbed(r2))
        assertEquals(BigInteger.valueOf(6_000), committedSol())
    }

    @Test
    fun `commit of an id this process has no record of is unconfirmed, never a guessed outcome`() {
        rig.activeBurner()
        val res = ep.handleCommitInternal("never-seen")
        assertEquals(400, res.httpStatus)
        assertEquals(ErrorCodes.RESERVATION_NOT_FOUND, res.body["error"])
        val s = scrubbed(res)
        assertEquals("unconfirmed", s["accounting"])
        assertFalse("no counted flag on an unconfirmed answer", s.containsKey("counted"))
    }

    // ------------------------------------------------------------------ release

    @Test
    fun `release - a signed hold counts, an unsigned one is dropped, whatever the reason`() {
        rig.activeBurner()
        val signed = signedHold(1_500)
        val unsigned = rig.reserve(amount = 2_500)

        assertEquals(mapOf("ok" to true, "counted" to true), scrubbed(ep.handleReleaseInternal(signed, "policy_reject")))
        assertEquals(mapOf("ok" to true, "counted" to false), scrubbed(ep.handleReleaseInternal(unsigned, "settle_failed")))
        assertEquals(BigInteger.valueOf(1_500), committedSol())
        assertTrue(rig.record()!!.pending.isEmpty())
    }

    @Test
    fun `release of a signed ZERO-amount hold (a cancel) is dropped, not counted`() {
        rig.activeBurner()
        val id = signedHold(0)
        assertEquals(mapOf("ok" to true, "counted" to false), scrubbed(ep.handleReleaseInternal(id, "cancel_complete")))
        assertEquals(BigInteger.ZERO, committedSol())
    }

    @Test
    fun `a v2_4_0 hold (signed == null) counts on release and on the sweep`() {
        rig.activeBurner()
        val gen = rig.record()!!.generation
        val now = rig.clock.get()
        val legacy = listOf(
            PendingReservation("legacy-a", "burner.daily.sol", "1100", now, now + 60_000, signed = null, generation = gen),
            PendingReservation("legacy-b", "burner.daily.sol", "2200", now, now + 1_000, signed = null, generation = gen),
        )
        rig.store.writeVerified(rig.record()!!.copy(pending = legacy))

        assertEquals(ReleaseResult.Released(counted = true), runBlocking { rig.enforcer.release("legacy-a", "x") })
        rig.clock.addAndGet(2_000)
        val swept = runBlocking { rig.enforcer.sweepStale() } as SweepResult.Swept
        assertEquals(listOf("legacy-b"), swept.counted.map { it.id })
        assertEquals(BigInteger.valueOf(3_300), committedSol())
    }

    @Test
    fun `release of a missing id - unconfirmed without a record, the recorded outcome with one`() {
        rig.activeBurner()
        val unknown = ep.handleReleaseInternal("never-seen")
        assertEquals(200, unknown.httpStatus)
        assertEquals(mapOf("ok" to true, "accounting" to "unconfirmed"), scrubbed(unknown))

        val id = signedHold(800, ttlMs = 1_000)
        rig.clock.addAndGet(2_000)
        runBlocking { rig.enforcer.sweepStale() }
        assertEquals(mapOf("ok" to true, "counted" to true), scrubbed(ep.handleReleaseInternal(id)))
        assertEquals("the ring answer does not count it twice", BigInteger.valueOf(800), committedSol())

        // After a restart the ring is empty: the same id is unconfirmed, never "not counted".
        val nextEp = reload().endpoints()
        assertEquals(mapOf("ok" to true, "accounting" to "unconfirmed"), nextEp.scrubResponse(nextEp.handleReleaseInternal(id).body))
    }

    // ------------------------------------------------------------------ write failures

    @Test
    fun `a release whose write is not confirmed answers unconfirmed, and the amount still counts after a reload`() {
        rig.activeBurner()
        val id = signedHold(5_000)
        BurnerRig.failDirSync { p -> p.toFile().canonicalFile == dir.canonicalFile }

        val res = ep.handleReleaseInternal(id, "broadcast_failed")
        assertEquals(500, res.httpStatus)
        assertEquals(ErrorCodes.STORAGE_FAILURE, res.body["error"])
        assertEquals("unconfirmed", scrubbed(res)["accounting"])

        BurnerRig.resetSeams()
        assertEquals("held or counted, never lost", BigInteger.valueOf(5_000), spentSol(reload()))
    }

    @Test
    fun `a commit or sweep whose write does not apply leaves the signed hold counting`() {
        rig.activeBurner()
        val a = signedHold(1_000, ttlMs = 1_000)
        val b = signedHold(2_000, ttlMs = 1_000)
        ReservationLedger.beforeWriteForTest = { throw IllegalStateException("test: write not applied") }

        val c = ep.handleCommitInternal(a)
        assertEquals(500, c.httpStatus)
        assertEquals("unconfirmed", scrubbed(c)["accounting"])
        rig.clock.addAndGet(2_000)
        assertTrue(runBlocking { rig.enforcer.sweepStale() } is SweepResult.Failed)

        BurnerRig.resetSeams()
        val next = reload()
        assertEquals(setOf(a, b), next.record()!!.pending.map { it.id }.toSet())
        assertEquals(BigInteger.valueOf(3_000), spentSol(next))
        // The next sweep that can write counts both.
        assertEquals(2, (runBlocking { next.enforcer.sweepStale() } as SweepResult.Swept).counted.size)
        assertEquals(BigInteger.valueOf(3_000), committedSol(next))
    }

    // ------------------------------------------------------------------ the sign step

    @Test
    fun `the KeyVault fails after the mark - unmarked, so the release drops it`() {
        rig.activeBurner()
        val id = rig.reserve(amount = 4_400)
        rig.vault.signFailure = SigningException("sign_failed", "test: keystore error")
        assertEquals(400, sign(id).httpStatus)
        assertEquals(false, rig.record()!!.pending.single { it.id == id }.signed)
        assertEquals(mapOf("ok" to true, "counted" to false), scrubbed(ep.handleReleaseInternal(id, "sign_failed")))
        assertEquals(BigInteger.ZERO, committedSol())
    }

    @Test
    fun `the handoff refuses after the KeyVault signed - the bytes are withheld and the release still counts`() {
        rig.activeBurner()
        val id = rig.reserve(amount = 3_300, ttlMs = 1_000)
        rig.vault.onSign = { rig.clock.addAndGet(5_000) } // expires between the vault sign and the handoff
        val res = sign(id)
        assertEquals(ErrorCodes.RESERVATION_EXPIRED, res.body["error"])
        assertFalse(res.body.containsKey("signedTxBase64"))
        assertTrue(rig.vault.returned.single().all { it == 0.toByte() })

        assertEquals(mapOf("ok" to true, "counted" to true), scrubbed(ep.handleReleaseInternal(id, ErrorCodes.RESERVATION_EXPIRED)))
        assertEquals(BigInteger.valueOf(3_300), committedSol())
    }

    // ------------------------------------------------------------------ the window

    @Test
    fun `a signed hold pending across 00_00 UTC counts in both days, then lands in the new day`() {
        val r = BurnerRig(dir, startMs = DAY0 + DAY - 30_000)
        r.activeBurner()
        val epr = r.endpoints()
        val id = r.reserve(amount = 9_000, ttlMs = 60_000)
        assertEquals(200, epr.handleSignTransactionDecoded(id, ByteArray(16) { 1 }).httpStatus)
        assertEquals("held in the old day", BigInteger.valueOf(9_000), spentSol(r))

        r.clock.set(DAY0 + DAY + 31_000)
        assertEquals("still held in the new day", BigInteger.valueOf(9_000), spentSol(r))
        runBlocking { r.enforcer.sweepStale() }
        val rec = r.record()!!
        assertEquals(DAY0 + DAY, rec.windowStartMs)
        assertEquals("counted into the new day", "9000", rec.spentSol)
    }

    // ------------------------------------------------------------------ cancel reservations (Codex decision 1)

    private fun reserveName(name: String, amount: Long = 0) =
        runBlocking { rig.enforcer.reserve(name, BigInteger.valueOf(amount)) }

    @Test
    fun `cancel reservation - allowed with every cap at 0, and only there with a zero amount`() {
        assertEquals(com.seekerclaw.app.data.wallet.BurnerWalletLifecycle.Result.Ok, rig.lifecycle.import(BurnerRig.key(1), BurnerRig.pub(1)))
        assertEquals("0", rig.record()!!.capPerTxSol)

        assertTrue(reserveName(CapEnforcer.Names.CANCEL_SOL) is ReserveResult.Ok)
        assertTrue(reserveName(CapEnforcer.Names.CANCEL_USDC) is ReserveResult.Ok)
        assertEquals(ReserveResult.Rejected(Reasons.INVALID_AMOUNT), reserveName(CapEnforcer.Names.CANCEL_SOL, 1))
        // An ordinary zero-amount reservation still needs a per-tx cap.
        assertEquals(ReserveResult.Rejected(Reasons.BURNER_NOT_CONFIGURED), reserveName("burner.pertx.sol"))
        // Only the two exact names: anything else is an ordinary cap name, and nothing is written.
        assertEquals(ReserveResult.Rejected(Reasons.BURNER_NOT_CONFIGURED), reserveName("burner.cancel.x"))
        assertEquals(ReserveResult.Rejected(Reasons.BURNER_NOT_CONFIGURED), reserveName("burner.cancel.foo.sol"))
        assertTrue("the record stays readable", rig.ledger.readValidated() is ReservationLedger.Read.Present)
    }

    @Test
    fun `cancel reservation - signs during a recovery hold, a spend does not`() {
        rig.activeBurner()
        rig.store.writeVerified(rig.record()!!.copy(spendBlockedUntilMs = rig.clock.get() + HOUR))
        assertEquals(ReserveResult.Rejected(Reasons.RECOVERY_HOLD), rig.reserveResult())

        val id = (reserveName(CapEnforcer.Names.CANCEL_SOL) as ReserveResult.Ok).reservationId
        assertEquals(200, sign(id).httpStatus)
        assertEquals(mapOf("ok" to true, "counted" to false), scrubbed(ep.handleReleaseInternal(id, "cancel_complete")))
        assertEquals(BigInteger.ZERO, committedSol())
    }

    @Test
    fun `cancel reservation - still refused for a wallet that is not active`() {
        rig.activeBurner()
        val base = rig.record()!!
        rig.store.writeVerified(base.copy(lifecycle = Lifecycle.WIPING))
        assertEquals(ReserveResult.Rejected(Reasons.LIFECYCLE_INCOMPLETE), reserveName(CapEnforcer.Names.CANCEL_SOL))
        rig.store.writeVerified(base.copy(lifecycle = Lifecycle.RETIRED))
        assertEquals(ReserveResult.Rejected(Reasons.BURNER_NOT_CONFIGURED), reserveName(CapEnforcer.Names.CANCEL_SOL))
    }

    @Test
    fun `cancel reservation - can't sign a partially-signed (cosigned) transaction`() {
        rig.activeBurner()
        val id = (reserveName(CapEnforcer.Names.CANCEL_SOL) as ReserveResult.Ok).reservationId
        val res = ep.signTransactionInner(id, ByteArray(16) { 1 }, allowPartiallySigned = true)
        assertEquals(400, res.httpStatus)
        assertEquals(ErrorCodes.INVALID_INPUT, res.body["error"])
        assertEquals("the vault never signed", 0, rig.vault.signCount)
        assertEquals("unmarked", false, rig.record()!!.pending.single { it.id == id }.signed)
    }

    // ------------------------------------------------------------------ the write guard

    @Test
    fun `the ledger refuses to write a record its next read would call unreadable`() {
        rig.activeBurner()
        val before = rig.capsFile.readBytes()
        val bad = rig.record()!!.copy(pending = listOf(PendingReservation("x", "burner.cancel.x", "0", 1, 2, signed = false)))
        val tx = rig.ledger.transaction({ rig.clock.get() }) { _, _ -> Step(Change.Write(bad), Unit) }
        assertTrue("$tx", tx is TxResult.NotApplied)
        assertTrue("file unchanged", before.contentEquals(rig.capsFile.readBytes()))
        assertNull(BurnerCapsState.invalidReason(rig.record()!!))
    }
}
