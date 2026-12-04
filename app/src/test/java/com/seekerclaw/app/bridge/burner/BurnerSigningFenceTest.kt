package com.seekerclaw.app.bridge.burner

import com.seekerclaw.app.bridge.burner.BurnerBridgeEndpoints.ErrorCodes
import com.seekerclaw.app.data.caps.BurnerCapsState
import com.seekerclaw.app.data.caps.BurnerCapsState.Lifecycle
import com.seekerclaw.app.data.caps.CapEnforcer
import com.seekerclaw.app.data.caps.CapEnforcer.LedgerStatus
import com.seekerclaw.app.data.wallet.BurnerWalletLifecycle
import com.seekerclaw.app.data.wallet.SigningException
import com.seekerclaw.app.testing.BurnerRig
import com.seekerclaw.app.testing.BurnerRig.Companion.key
import com.seekerclaw.app.testing.BurnerRig.Companion.pub
import com.seekerclaw.app.util.CrossProcessStore
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

/**
 * BAT-1735 Part 1 — the signing fences (mark → sign → handoff, Codex G2) and `/burner/status`
 * ledger reporting, driven through [BurnerBridgeEndpoints] with the real CapEnforcer, ledger and
 * BurnerWalletLifecycle over a temp dir (fake vault only).
 *
 * Signing enters through [BurnerBridgeEndpoints.handleSignTransactionDecoded]: android.util.Base64
 * is stubbed in JVM tests, so a successful handoff returns `signedTxBase64 = null` — success is
 * "the key is present and no `error`", refusal is "`error` set and the signed bytes zeroed".
 */
class BurnerSigningFenceTest {

    private lateinit var dir: File
    private lateinit var rig: BurnerRig
    private lateinit var ep: BurnerBridgeEndpoints

    @Before
    fun setUp() {
        BurnerRig.resetSeams()
        dir = BurnerRig.newTempDir("bat1735-sign")
        rig = BurnerRig(dir)
        ep = rig.endpoints()
    }

    @After
    fun tearDown() {
        BurnerRig.resetSeams()
        dir.deleteRecursively()
    }

    private fun sign(id: String) = ep.handleSignTransactionDecoded(id, ByteArray(16) { 1 })

    private fun entry(id: String) = rig.record()!!.pending.first { it.id == id }

    private fun assertHandedOff(res: BurnerBridgeEndpoints.EndpointResult) {
        assertEquals("handoff ok: $res", 200, res.httpStatus)
        assertTrue(res.body.containsKey("signedTxBase64"))
        assertFalse(res.body.containsKey("error"))
        assertFalse("handed-off bytes are not zeroed", rig.vault.returned.last().all { it == 0.toByte() })
    }

    /** A refusal AFTER the vault signed: the error, no bytes in the response, and the signed bytes zeroed. */
    private fun assertWithheld(res: BurnerBridgeEndpoints.EndpointResult, http: Int, code: String) {
        assertEquals("$res", http, res.httpStatus)
        assertEquals(code, res.body["error"])
        assertFalse("no signed bytes may leave Kotlin", res.body.containsKey("signedTxBase64"))
        assertEquals("the vault did sign", 1, rig.vault.returned.size)
        assertTrue("the signed bytes are zeroed", rig.vault.returned.single().all { it == 0.toByte() })
    }

    // ------------------------------------------------------------------ the mark

    @Test
    fun `the mark is durable on disk before the vault loads the key`() {
        rig.activeBurner()
        val id = rig.reserve()
        val atSign = AtomicReference<Boolean?>()
        rig.vault.onSign = {
            val disk = (rig.recordFromDisk() as CrossProcessStore.ReadState.Present).value
            atSign.set(disk.pending.first { it.id == id }.signed)
        }
        assertHandedOff(sign(id))
        assertEquals(true, atSign.get())
        assertEquals("the hold stays pending and signed", true, entry(id).signed)
    }

    @Test
    fun `a failed mark write (unconfirmed) never reaches the vault and takes the mark back`() {
        rig.activeBurner()
        val id = rig.reserve()
        BurnerRig.failDirSync { true }
        val res = sign(id)
        assertEquals(500, res.httpStatus)
        assertEquals(ErrorCodes.STORAGE_FAILURE, res.body["error"])
        assertEquals(0, rig.vault.signCount)
        BurnerRig.resetSeams()
        // The unmark retry under a failing sync could not be confirmed; once storage recovers the
        // hold either still reads signed (safe over-count) or unsigned — never handed off.
        val again = sign(id)
        if (entry(id).signed == true && again.body["error"] == ErrorCodes.RESERVATION_ALREADY_SIGNED) return
        assertHandedOff(again)
    }

    @Test
    fun `a vault failure takes the mark back and the reservation can sign once more`() {
        rig.activeBurner()
        val id = rig.reserve()
        rig.vault.signFailure = SigningException(ErrorCodes.UNSUPPORTED_TX_FORMAT, "test")
        val r1 = sign(id)
        assertEquals(400, r1.httpStatus)
        assertEquals(ErrorCodes.UNSUPPORTED_TX_FORMAT, r1.body["error"])
        assertEquals("unmarked", false, entry(id).signed)

        rig.vault.signFailure = IllegalStateException("test crash")
        val r2 = sign(id)
        assertEquals(500, r2.httpStatus)
        assertEquals(ErrorCodes.SIGN_FAILED, r2.body["error"])
        assertEquals("unmarked", false, entry(id).signed)

        rig.vault.signFailure = null
        assertHandedOff(sign(id))
        assertEquals(3, rig.vault.signCount)
    }

    @Test
    fun `a second sign of the same reservation is reservation_already_signed and never reaches the vault`() {
        rig.activeBurner()
        val id = rig.reserve()
        assertHandedOff(sign(id))
        val again = sign(id)
        assertEquals(400, again.httpStatus)
        assertEquals(ErrorCodes.RESERVATION_ALREADY_SIGNED, again.body["error"])
        assertEquals(1, rig.vault.signCount)
    }

    // ------------------------------------------------------------------ the handoff

    @Test
    fun `handoff refuses when the wallet left active between sign and handoff`() {
        rig.activeBurner()
        val id = rig.reserve()
        rig.vault.wipeMode = BurnerRig.WipeMode.FAIL_KEEP
        ep.beforeHandoffForTest = {
            assertEquals(BurnerWalletLifecycle.Result.Failed("key", "wipe_unconfirmed"), rig.lifecycle.wipe())
        }
        assertWithheld(sign(id), 500, ErrorCodes.WALLET_RESET)
        assertEquals("the signed hold is kept", true, entry(id).signed)
    }

    /** Codex G2: the generation check — the wallet is `active` again, but under a different key. */
    @Test
    fun `handoff refuses when an import completed between sign and handoff (generation changed)`() {
        val gen1 = rig.activeBurner(1).generation
        val id = rig.reserve()
        ep.beforeHandoffForTest = {
            assertEquals(BurnerWalletLifecycle.Result.Ok, rig.lifecycle.import(key(2), pub(2)))
        }
        val res = sign(id)
        val now = rig.record()!!
        assertEquals("precondition: active again", Lifecycle.ACTIVE, now.lifecycle)
        assertNotEquals("precondition: new generation", gen1, now.generation)
        assertWithheld(res, 500, ErrorCodes.WALLET_RESET)
        assertEquals("the replacement keeps the signed hold", true, entry(id).signed)
    }

    @Test
    fun `handoff refuses an entry that expired while the vault signed`() {
        rig.activeBurner()
        val id = rig.reserve(ttlMs = 60_000)
        ep.beforeHandoffForTest = { rig.clock.addAndGet(60_000) }
        assertWithheld(sign(id), 400, ErrorCodes.RESERVATION_EXPIRED)
    }

    @Test
    fun `handoff refuses an entry that is no longer marked signed`() {
        rig.activeBurner()
        val id = rig.reserve()
        ep.beforeHandoffForTest = { assertTrue(runBlocking { rig.enforcer.unmark(id) }) }
        assertWithheld(sign(id), 400, ErrorCodes.RESERVATION_EXPIRED)
    }

    @Test
    fun `handoff refuses an entry that is gone`() {
        rig.activeBurner()
        val id = rig.reserve()
        ep.beforeHandoffForTest = { runBlocking { rig.enforcer.release(id, "test") } }
        assertWithheld(sign(id), 400, ErrorCodes.RESERVATION_EXPIRED)
    }

    // ------------------------------------------------------------------ G2: a lifecycle op paused before its key mutation

    private class Pause {
        val reached = CountDownLatch(1)
        val release = CountDownLatch(1)
    }

    private fun pauseAtKeyMutation(): Pause {
        val p = Pause()
        val first = AtomicBoolean(true)
        BurnerWalletLifecycle.beforeKeyMutationForTest = {
            if (first.compareAndSet(true, false)) {
                p.reached.countDown()
                assertTrue("test hung", p.release.await(15, TimeUnit.SECONDS))
            }
        }
        return p
    }

    @Test
    fun `while a wipe is paused before its key mutation, an old-generation reservation cannot be marked`() {
        rig.activeBurner()
        val id = rig.reserve()
        val p = pauseAtKeyMutation()
        val result = AtomicReference<BurnerWalletLifecycle.Result>()
        val t = Thread { result.set(rig.lifecycle.wipe()) }.apply { start() }
        assertTrue(p.reached.await(10, TimeUnit.SECONDS))

        val res = sign(id)
        assertEquals(500, res.httpStatus)
        assertEquals(ErrorCodes.WALLET_RESET, res.body["error"])
        assertEquals("the key was never loaded", 0, rig.vault.signCount)

        p.release.countDown()
        t.join(10_000)
        assertEquals(BurnerWalletLifecycle.Result.Ok, result.get())
    }

    @Test
    fun `a handoff landing while an import is paused before the key store hands off nothing, old holds never sign again`() {
        rig.activeBurner(1)
        val signedHold = rig.reserve()
        val unsignedHold = rig.reserve()
        val p = pauseAtKeyMutation()
        val result = AtomicReference<BurnerWalletLifecycle.Result>()
        val t = AtomicReference<Thread>()
        ep.beforeHandoffForTest = {
            t.set(Thread { result.set(rig.lifecycle.import(key(2), pub(2))) }.apply { start() })
            assertTrue(p.reached.await(10, TimeUnit.SECONDS))
            assertEquals(Lifecycle.IMPORTING, rig.record()!!.lifecycle)
        }
        assertWithheld(sign(signedHold), 500, ErrorCodes.WALLET_RESET)
        ep.beforeHandoffForTest = null

        p.release.countDown()
        t.get().join(10_000)
        assertEquals(BurnerWalletLifecycle.Result.Ok, result.get())
        assertEquals(Lifecycle.ACTIVE, rig.record()!!.lifecycle)

        // After the import completed: neither hold reserved before it can sign.
        val again = sign(signedHold)
        assertEquals(ErrorCodes.RESERVATION_ALREADY_SIGNED, again.body["error"])
        val old = sign(unsignedHold)
        assertEquals(500, old.httpStatus)
        assertEquals(ErrorCodes.WALLET_RESET, old.body["error"])
        assertEquals("only the first sign reached the vault", 1, rig.vault.signCount)
        // Both holds still count toward today's cap.
        assertEquals("2000", rig.enforcer.status().spentTodaySol)
        // A reservation under the new generation signs normally.
        assertHandedOff(sign(rig.reserve()))
    }

    // ------------------------------------------------------------------ commit after a sweep / release (bridge)

    @Test
    fun `commit over the bridge - after an UNSIGNED sweep is expired, after an unsigned release is not found, a replay is counted once`() {
        rig.activeBurner()
        val swept = rig.reserve(ttlMs = 1_000)
        rig.clock.addAndGet(2_000)
        assertEquals(CapEnforcer.SweepResult.Swept(1), runBlocking { rig.enforcer.sweepStale() })
        val r1 = ep.handleCommitInternal(swept)
        assertEquals(400, r1.httpStatus)
        assertEquals(ErrorCodes.RESERVATION_EXPIRED, r1.body["error"])
        assertEquals("never a guessed counted:false", "unconfirmed", ep.scrubResponse(r1.body)["accounting"])

        val released = rig.reserve()
        assertEquals(mapOf("ok" to true, "counted" to false), ep.scrubResponse(ep.handleReleaseInternal(released).body))
        val r2 = ep.handleCommitInternal(released)
        assertEquals(400, r2.httpStatus)
        assertEquals(ErrorCodes.RESERVATION_NOT_FOUND, r2.body["error"])
        assertEquals("unconfirmed", ep.scrubResponse(r2.body)["accounting"])

        val committed = rig.reserve(amount = 7)
        assertEquals(mapOf("ok" to true, "counted" to true), ep.scrubResponse(ep.handleCommitInternal(committed).body))
        assertEquals(mapOf("ok" to true, "counted" to true), ep.scrubResponse(ep.handleCommitInternal(committed).body))
        assertEquals("debited once", "7", rig.enforcer.status().spentTodaySol)
    }

    // ------------------------------------------------------------------ /burner/status

    private fun status(): Map<String, Any?> {
        val r = ep.dispatch("/burner/status", JSONObject())!!
        assertEquals(200, r.httpStatus)
        return ep.scrubResponse(r.body)
    }

    @Test
    fun `status - genuine no burner (no record, no key) is ok and not configured`() {
        val s = status()
        assertEquals("ok", s["ledger"])
        assertEquals(false, s["configured"])
    }

    @Test
    fun `status - a key present that does not decrypt under an active record is unavailable, never ok + unconfigured`() {
        rig.activeBurner()
        rig.vault.decrypts = false
        val s = status()
        assertEquals("unavailable", s["ledger"])
        assertEquals(false, s["configured"])
        // Without the probe, CapEnforcer alone says ok: the downgrade is the endpoint's.
        assertEquals(LedgerStatus.OK, rig.enforcer.status().ledger)
    }

    @Test
    fun `status - a wipe step landing between the two record reads is unavailable`() {
        rig.activeBurner()
        rig.vault.wipeMode = BurnerRig.WipeMode.FAIL_KEEP
        rig.vault.afterGetPubkey = {
            assertEquals(BurnerWalletLifecycle.Result.Failed("key", "wipe_unconfirmed"), rig.lifecycle.wipe())
        }
        assertEquals("unavailable", status()["ledger"])
        assertEquals("now settled", "lifecycle_incomplete", status()["ledger"])
    }

    /** The coherence check is the ONLY stop here: the end state alone reads ok + configured. */
    @Test
    fun `status - a replacement completing between the two record reads is unavailable, not the old pubkey with new caps`() {
        rig.activeBurner(1)
        rig.vault.afterGetPubkey = {
            assertEquals(BurnerWalletLifecycle.Result.Ok, rig.lifecycle.import(key(2), pub(2)))
        }
        val s = status()
        assertEquals("unavailable", s["ledger"])
        assertEquals("the probe saw the old key", pub(1), s["pubkey"])
        val settled = status()
        assertEquals("ok", settled["ledger"])
        assertEquals(pub(2), settled["pubkey"])
    }

    /** Node matches these exact strings (`ledger` is checked before `configured`). */
    @Test
    fun `status - every ledger value is emitted as the exact string Node expects`() {
        assertEquals(
            listOf("ok", "unreadable", "lifecycle_incomplete", "record_missing", "recovery_hold", "retired", "unavailable"),
            listOf(
                LedgerStatus.OK, LedgerStatus.UNREADABLE, LedgerStatus.LIFECYCLE_INCOMPLETE, LedgerStatus.RECORD_MISSING,
                LedgerStatus.RECOVERY_HOLD, LedgerStatus.RETIRED, LedgerStatus.UNAVAILABLE,
            ),
        )
        val seen = linkedMapOf<String, Map<String, Any?>>()

        rig.activeBurner(1)
        seen["ok"] = status()

        rig.capsFile.writeText("{ broken")
        seen["unreadable"] = status()

        assertTrue(rig.capsFile.delete())
        seen["record_missing"] = status()

        assertEquals(BurnerWalletLifecycle.Result.Ok, rig.lifecycle.startNewRecord())
        seen["recovery_hold"] = status()

        rig.vault.wipeMode = BurnerRig.WipeMode.FAIL_KEEP
        assertEquals(BurnerWalletLifecycle.Result.Failed("key", "wipe_unconfirmed"), rig.lifecycle.wipe())
        seen["lifecycle_incomplete"] = status()

        assertEquals(BurnerWalletLifecycle.Result.Ok, rig.lifecycle.retire())
        seen["retired"] = status()

        // Unavailable: a key path that is neither absent nor a regular file, and no record.
        rig.vault.wipeMode = BurnerRig.WipeMode.OK
        assertEquals(BurnerWalletLifecycle.Result.Ok, rig.lifecycle.wipe())
        assertTrue(rig.keyFile.mkdirs())
        seen["unavailable"] = status()

        for ((expected, body) in seen) assertEquals("case $expected: $body", expected, body["ledger"])
        assertEquals(true, seen["ok"]!!["configured"])
        assertEquals(BurnerRig.DAY0 + BurnerRig.DAY, seen["recovery_hold"]!!["spendBlockedUntilMs"])
        assertFalse(seen["ok"]!!.containsKey("spendBlockedUntilMs"))
        // The record-less / unreadable stops report zero caps (a lifecycle stop reports the record's).
        for (stop in listOf("unreadable", "record_missing", "unavailable")) {
            assertEquals("$stop reports zero caps", "0", seen[stop]!!["capDailySol"])
        }
    }
}
