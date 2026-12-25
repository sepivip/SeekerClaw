package com.seekerclaw.app.data.caps

import com.seekerclaw.app.data.caps.BurnerCapsState.Lifecycle
import com.seekerclaw.app.data.caps.CapEnforcer.CapsResult
import com.seekerclaw.app.data.caps.CapEnforcer.CommitResult
import com.seekerclaw.app.data.caps.CapEnforcer.LedgerStatus
import com.seekerclaw.app.data.caps.CapEnforcer.Reasons
import com.seekerclaw.app.data.caps.CapEnforcer.ReleaseResult
import com.seekerclaw.app.data.caps.CapEnforcer.ReserveResult
import com.seekerclaw.app.data.caps.CapEnforcer.SweepResult
import com.seekerclaw.app.data.wallet.BurnerWalletLifecycle
import com.seekerclaw.app.data.wallet.BurnerWalletLifecycle.Result
import com.seekerclaw.app.data.wallet.KeyFileState
import com.seekerclaw.app.testing.BurnerRig
import com.seekerclaw.app.testing.BurnerRig.Companion.DAY0
import com.seekerclaw.app.testing.BurnerRig.Companion.HOUR
import com.seekerclaw.app.testing.BurnerRig.Companion.key
import com.seekerclaw.app.testing.BurnerRig.Companion.pub
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.math.BigInteger

/**
 * BAT-1790: a spending record that v2.4.0 or older left behind, with and without a burner key.
 *
 * Those versions could write `burner_caps.json` on a phone with no burner (caps set from chat).
 * With no key it must read as "no burner", or every spend is refused for good. That reading is
 * narrow: the exact old format, with every field it had, AND a key file confirmed absent. Anything
 * else stops.
 *
 * [CAPS_ONLY] and [oldRecord] are the bytes the v2.4.0 code writes (captured by running the
 * v2.4.0 `CapEnforcer.setCaps` and `reserve`), not a re-encoding by today's class.
 */
class LeftoverRecordTest {

    private lateinit var dir: File
    private lateinit var rig: BurnerRig

    @Before
    fun setUp() {
        BurnerRig.resetSeams()
        dir = BurnerRig.newTempDir("bat1790")
        rig = BurnerRig(dir)
    }

    @After
    fun tearDown() {
        BurnerRig.resetSeams()
        dir.deleteRecursively()
    }

    private fun leave(record: String = CAPS_ONLY) = rig.capsFile.writeText(record)

    private fun putKey(tag: Int = 1) {
        rig.keyFile.parentFile!!.mkdirs()
        rig.keyFile.writeBytes(key(tag))
    }

    /** A key path that is neither absent nor a regular file: its state can't be told. */
    private fun makeKeyUnknown() {
        assertTrue(rig.keyFile.mkdirs())
        assertEquals(KeyFileState.UNKNOWN, rig.keyState())
    }

    private fun bridgeStatus(r: BurnerRig = rig): Map<String, Any?> {
        val ep = r.endpoints()
        val res = ep.dispatch("/burner/status", JSONObject())!!
        assertEquals(200, res.httpStatus)
        return ep.scrubResponse(res.body)
    }

    private fun lowerFromChat(r: BurnerRig = rig): CapsResult =
        runBlocking { r.enforcer.setCapsNoRaise("1000", null, null, null) }

    private fun saveFromSettings(): CapsResult =
        runBlocking { rig.enforcer.setCaps("1000", "1000", "1000", "1000") }

    /** Reserve and both caps saves are refused with [reason], and the file keeps its bytes. */
    private fun assertNothingWrites(reason: String) {
        val bytes = rig.capsFile.readText()
        var writes = 0
        ReservationLedger.beforeWriteForTest = { writes++ }
        assertEquals(ReserveResult.Rejected(reason), rig.reserveResult(1))
        assertEquals("a cancel's zero hold too", ReserveResult.Rejected(reason), rig.reserveResult(0))
        assertEquals(CapsResult.Refused(reason), lowerFromChat())
        assertEquals(CapsResult.Refused(reason), saveFromSettings())
        ReservationLedger.beforeWriteForTest = null
        assertEquals(0, writes)
        assertEquals(bytes, rig.capsFile.readText())
    }

    private fun assertNotAdopted() {
        val r = rig.record()!!
        assertNull("never made active without a key", r.lifecycle)
        assertNull(r.generation)
    }

    // ------------------------------------------------------------------ status

    @Test
    fun `an old record without a key is no burner, with zero caps, and stays on disk as it was`() {
        leave()
        assertEquals(
            // The Node routing test uses this same body (burner-ledger-fail-closed.test.js, section H).
            mapOf(
                "configured" to false, "ledger" to "ok",
                "capPerTxSol" to "0", "capPerTxUsdc" to "0", "capDailySol" to "0", "capDailyUsdc" to "0",
                "spentTodaySol" to "0", "spentTodayUsdc" to "0",
                "network" to "mainnet", "heliusConfigured" to false, "activeRpc" to "public",
            ),
            bridgeStatus(),
        )
        assertEquals(CAPS_ONLY, rig.capsFile.readText())
    }

    @Test
    fun `control - an old record with its key is the user's burner, and an adopted one without a key stops`() {
        leave()
        putKey()
        val s = bridgeStatus()
        assertEquals("ok", s["ledger"])
        assertEquals(true, s["configured"])
        assertEquals("50000000", s["capPerTxSol"])
        assertEquals("20000000", s["capDailyUsdc"])

        rig.reserve() // the first write adopts it
        assertEquals(Lifecycle.ACTIVE, rig.record()!!.lifecycle)
        assertTrue(rig.keyFile.delete())
        assertEquals("unavailable", bridgeStatus()["ledger"])
    }

    @Test
    fun `an old record whose key can't be checked or can't be read stops`() {
        leave()
        putKey()
        rig.vault.decrypts = false
        assertEquals("present but unreadable", "unavailable", bridgeStatus()["ledger"])
        assertEquals("the endpoint's own check", LedgerStatus.OK, rig.enforcer.status().ledger)

        rig.vault.decrypts = true
        assertTrue(rig.keyFile.delete())
        makeKeyUnknown()
        assertEquals("not a regular file", "unavailable", bridgeStatus()["ledger"])
        assertEquals("also without the endpoint's check", LedgerStatus.UNAVAILABLE, rig.enforcer.status().ledger)
        assertNothingWrites(Reasons.LEDGER_UNAVAILABLE)
    }

    /** Codex fold 2: no new-format state may hide behind a null lifecycle. */
    @Test
    fun `any newer field beside a missing lifecycle stops, even with no key`() {
        fun hold(extra: String) = oldRecord(pending = """{"id":"h","name":"burner.daily.sol","atomicAmount":"5","createdAtMs":1,"expiresAtMs":2,$extra}""")
        val inconsistent = mapOf(
            "recovery hold" to CAPS_ONLY.dropLast(1) + ""","spendBlockedUntilMs":1}""",
            "retired identity" to CAPS_ONLY.dropLast(1) + ""","retiredPubkey":"${pub(1)}"}""",
            "signed hold" to hold("\"signed\":true"),
            "unsigned hold" to hold("\"signed\":false"),
            "hold with a generation" to hold("\"generation\":\"g\""),
        )
        for ((what, record) in inconsistent) {
            leave(record)
            assertNotNull("$what: still a valid record", rig.record())
            assertEquals(what, "unavailable", bridgeStatus()["ledger"])
            assertNothingWrites(Reasons.LEDGER_UNAVAILABLE)
        }
        leave(CAPS_ONLY.dropLast(1) + ""","generation":"g"}""")
        assertEquals("a generation alone is not a valid record", "unreadable", bridgeStatus()["ledger"])
    }

    /**
     * Codex M1 on PR #492: the original fields must really be in the file. Filled in from defaults,
     * `{}` would read as an empty old record: "no burner" without a key, and nothing spent with one.
     */
    @Test
    fun `an empty, unrelated or incomplete record stops, with and without a key`() {
        val incomplete = linkedMapOf(
            "empty" to "{}",
            "unrelated" to """{"provider":"anthropic","model":"some-model"}""",
            "only new fields" to """{"generation":null,"lifecycle":null,"spendBlockedUntilMs":0,"retiredPubkey":null}""",
        )
        val fields = Json.parseToJsonElement(ALL_ZERO).jsonObject.keys
        assertEquals(8, fields.size)
        for (record in listOf(ALL_ZERO, oldRecord(spentSol = "10", pending = holds("a" to 1_000)))) {
            for (f in fields) incomplete["${incomplete.size}: no $f"] = without(f, record)
        }
        for (withKey in listOf(false, true)) {
            if (withKey) putKey()
            for ((what, record) in incomplete) {
                leave(record)
                val s = bridgeStatus()
                assertEquals("$what, key=$withKey", "unreadable", s["ledger"])
                assertNothingWrites(Reasons.LEDGER_UNREADABLE)
                assertEquals(CommitResult.Failed(Reasons.LEDGER_UNREADABLE), runBlocking { rig.enforcer.commit("a") })
                assertEquals(Result.Refused(BurnerWalletLifecycle.Reasons.LEDGER_UNREADABLE), rig.lifecycle.import(key(2), pub(2)))
                assertEquals("$what, key=$withKey", record, rig.capsFile.readText())
            }
        }
    }

    @Test
    fun `control - a complete old record of zeroes is no burner`() {
        leave(ALL_ZERO)
        val s = bridgeStatus()
        assertEquals("ok", s["ledger"])
        assertEquals(false, s["configured"])
        assertNothingWrites(Reasons.BURNER_NOT_CONFIGURED)
    }

    /** A current record is held to the same rule: a missing total must not read as nothing spent. */
    @Test
    fun `a current record without its spent total stops`() {
        rig.activeBurner()
        val whole = rig.capsFile.readText()
        rig.capsFile.writeText(without("spentSol", whole))
        assertEquals("unreadable", bridgeStatus()["ledger"])
        assertEquals(ReserveResult.Rejected(Reasons.LEDGER_UNREADABLE), rig.reserveResult(1))
        rig.capsFile.writeText(whole)
        assertEquals("control", "ok", bridgeStatus()["ledger"])
    }

    // ------------------------------------------------------------------ status races

    @Test
    fun `status - the record changing around the key check stops`() {
        leave()
        var probes = 0
        val racing = CapEnforcer(ledger = rig.ledger, clock = { rig.clock.get() }, keyFileState = {
            if (probes++ == 0) leave(oldRecord(spentSol = "7"))
            rig.keyState()
        })
        assertEquals(LedgerStatus.UNAVAILABLE, racing.status().ledger)
        assertEquals("settled", LedgerStatus.OK, racing.status().ledger)
    }

    @Test
    fun `status - one leftover record replaced by another during the key read stops`() {
        leave()
        rig.vault.afterGetPubkey = { leave(oldRecord(spentSol = "7")) }
        assertEquals("unavailable", bridgeStatus()["ledger"])
        assertEquals("settled", "ok", bridgeStatus()["ledger"])
    }

    @Test
    fun `status - a key appearing or vanishing during the read stops`() {
        leave()
        rig.vault.afterGetPubkey = { putKey() }
        assertEquals("appeared", "unavailable", bridgeStatus()["ledger"])
        assertEquals(true, bridgeStatus()["configured"])

        rig.vault.afterGetPubkey = { assertTrue(rig.keyFile.delete()) }
        assertEquals("vanished", "unavailable", bridgeStatus()["ledger"])
        assertEquals("settled", "ok", bridgeStatus()["ledger"])
        assertEquals(false, bridgeStatus()["configured"])
    }

    // ------------------------------------------------------------------ writers

    @Test
    fun `without a key nothing reserves or saves caps, and a restart still reads no burner`() {
        leave()
        assertNothingWrites(Reasons.BURNER_NOT_CONFIGURED)
        val restarted = BurnerRig(dir)
        assertEquals(CapsResult.Refused(Reasons.BURNER_NOT_CONFIGURED), lowerFromChat(restarted))
        val s = bridgeStatus(restarted)
        assertEquals("ok", s["ledger"])
        assertEquals(false, s["configured"])
    }

    @Test
    fun `control - with its key an old record is adopted by a caps save, keeping the rest`() {
        leave(oldRecord(spentSol = "300"))
        putKey()
        assertEquals(CapsResult.Saved, lowerFromChat())
        val r = rig.record()!!
        assertEquals(Lifecycle.ACTIVE, r.lifecycle)
        assertNotNull(r.generation)
        assertEquals("1000", r.capPerTxSol)
        assertEquals("200000000", r.capDailySol)
        assertEquals("300", r.spentSol)
    }

    @Test
    fun `a real 2_4_0 burner keeps its caps and usage through reserve, sign and commit`() {
        leave(oldRecord(spentSol = "199999000"))
        putKey()
        val ep = rig.endpoints()
        assertEquals("today's spend still counts", ReserveResult.Rejected(Reasons.OVER_DAILY_CAP), rig.reserveResult(1_001))
        val id = rig.reserve(1_000)
        val signed = ep.handleSignTransactionDecoded(id, ByteArray(16) { 1 })
        assertEquals("$signed", 200, signed.httpStatus)
        assertEquals(CommitResult.Committed, runBlocking { rig.enforcer.commit(id) })
        assertEquals("200000000", rig.record()!!.spentSol)
        assertEquals("50000000", rig.record()!!.capPerTxSol)
    }

    @Test
    fun `commit and release count an old hold once without making the record active`() {
        for (unknown in listOf(false, true)) {
            leave(oldRecord(spentSol = "10", pending = holds("a" to 1_000, "b" to 200, "zero" to 0)))
            if (unknown) makeKeyUnknown()
            assertEquals(CommitResult.Committed, runBlocking { rig.enforcer.commit("a") })
            assertEquals(CommitResult.AlreadyDisposed, runBlocking { rig.enforcer.commit("a") })
            assertNotAdopted()
            assertEquals(ReleaseResult.Released(counted = true), runBlocking { rig.enforcer.release("b", "x") })
            assertNotAdopted()
            assertEquals(ReleaseResult.Released(counted = false), runBlocking { rig.enforcer.release("zero", "x") })
            assertNotAdopted()
            assertEquals("1210", rig.record()!!.spentSol)
            assertEquals(emptyList<PendingReservation>(), rig.record()!!.pending)
            // The rewrite spells the newer fields out as null / 0. It is still an old record.
            assertTrue(rig.capsFile.readText().contains("\"lifecycle\":null"))
            val s = bridgeStatus(BurnerRig(dir))
            assertEquals(if (unknown) "unavailable" else "ok", s["ledger"])
            assertEquals(false, s["configured"])
            rig = BurnerRig(dir) // a new process: no ids remembered
        }
    }

    @Test
    fun `control - with the key, commit adopts the record`() {
        leave(oldRecord(pending = holds("a" to 1_000)))
        putKey()
        assertEquals(CommitResult.Committed, runBlocking { rig.enforcer.commit("a") })
        assertEquals(Lifecycle.ACTIVE, rig.record()!!.lifecycle)
        assertEquals("1000", rig.record()!!.spentSol)
    }

    @Test
    fun `the sweep leaves an old record without a key alone, and an import then counts its hold once`() {
        val record = oldRecord(spentSol = "10", pending = holds("a" to 1_000))
        leave(record)
        rig.clock.addAndGet(HOUR) // the hold is long expired
        assertTrue(runBlocking { rig.enforcer.sweepStale() } is SweepResult.Skipped)
        assertEquals(record, rig.capsFile.readText())

        assertEquals(Result.Ok, rig.lifecycle.import(key(1), pub(1)))
        assertEquals("the hold is carried over", listOf("a"), rig.record()!!.pending.map { it.id })
        val swept = runBlocking { rig.enforcer.sweepStale() } as SweepResult.Swept
        assertEquals(listOf("a"), swept.counted.map { it.id })
        assertEquals(SweepResult.Swept(0), runBlocking { rig.enforcer.sweepStale() })
        assertEquals("1010", rig.record()!!.spentSol)
        assertEquals("1010", rig.enforcer.status().spentTodaySol)
    }

    // ------------------------------------------------------------------ import

    private fun assertZeroCaps(what: String, s: BurnerCapsState) =
        assertEquals(what, listOf("0", "0", "0", "0"), listOf(s.capPerTxSol, s.capPerTxUsdc, s.capDailySol, s.capDailyUsdc))

    @Test
    fun `an import over a leftover zeroes all caps in its first write and keeps spend and holds`() {
        leave(oldRecord(spentSol = "10", pending = holds("a" to 1_000)))
        val writes = mutableListOf<BurnerCapsState>()
        ReservationLedger.beforeWriteForTest = { writes += it!! }
        assertEquals(Result.Ok, rig.lifecycle.import(key(1), pub(1)))

        assertEquals(listOf(Lifecycle.IMPORTING, Lifecycle.ACTIVE), writes.map { it.lifecycle })
        for (w in writes) {
            assertZeroCaps("${w.lifecycle}", w)
            assertEquals("10", w.spentSol)
            assertEquals(DAY0, w.windowStartMs)
            assertEquals(listOf("a"), w.pending.map { it.id })
        }
        assertEquals(true, bridgeStatus()["configured"])
        assertTrue("nothing spends until the user sets caps", rig.reserveResult(1) is ReserveResult.Rejected)
    }

    @Test
    fun `an import interrupted after its first write can't bring the old caps back`() {
        leave(oldRecord(spentSol = "10"))
        rig.vault.failStore = true
        assertTrue(rig.lifecycle.import(key(1), pub(1)) is Result.Failed)
        assertEquals(Lifecycle.IMPORTING, rig.record()!!.lifecycle)
        assertZeroCaps("interrupted", rig.record()!!)

        rig.vault.failStore = false
        assertEquals(Result.Ok, BurnerRig(dir).lifecycle.import(key(1), pub(1)))
        assertZeroCaps("after the retry", rig.record()!!)
        assertEquals("10", rig.record()!!.spentSol)
    }

    @Test
    fun `replacing the key of a real 2_4_0 burner keeps its caps and usage`() {
        leave(oldRecord(spentSol = "10"))
        putKey(1)
        assertEquals(Result.Ok, rig.lifecycle.import(key(2), pub(2)))
        val r = rig.record()!!
        assertEquals(listOf("50000000", "5000000", "200000000", "20000000"), listOf(r.capPerTxSol, r.capPerTxUsdc, r.capDailySol, r.capDailyUsdc))
        assertEquals("10", r.spentSol)
    }

    @Test
    fun `an import over an old record whose key can't be read zeroes the caps`() {
        leave()
        putKey(1)
        rig.vault.decrypts = false
        assertEquals(Result.Ok, rig.lifecycle.import(key(2), pub(2)))
        assertZeroCaps("unreadable key", rig.record()!!)
    }

    @Test
    fun `an import over an old record whose key can't be checked is refused and changes nothing`() {
        leave()
        makeKeyUnknown()
        assertEquals(Result.Refused(BurnerWalletLifecycle.Reasons.KEY_STATE_UNKNOWN), rig.lifecycle.import(key(1), pub(1)))
        assertEquals(CAPS_ONLY, rig.capsFile.readText())
        assertTrue(rig.keyFile.isDirectory)
    }

    /** CodeRabbit on PR #492: adopting the record must not let its caps through. */
    @Test
    fun `an old record adopted just before or during the import still loses its caps when the key can't be read`() {
        for (during in listOf(false, true)) {
            leave(oldRecord(spentSol = "10", pending = holds("a" to 1_000)))
            putKey(1)
            rig.vault.decrypts = false
            val commit = { assertEquals(CommitResult.Committed, runBlocking { rig.enforcer.commit("a") }) }
            if (during) rig.vault.afterGetPubkey = commit else commit()
            assertEquals(Result.Ok, rig.lifecycle.import(key(2), pub(2)))
            assertZeroCaps("during=$during", rig.record()!!)
            assertEquals("counted once", "1010", rig.record()!!.spentSol)
            rig = BurnerRig(dir)
        }
    }

    @Test
    fun `a current burner keeps its caps when a readable key is replaced, and only then`() {
        rig.activeBurner(1)
        assertEquals(Result.Ok, rig.lifecycle.import(key(2), pub(2)))
        assertEquals(BurnerRig.CAP_DAILY, rig.record()!!.capDailySol)
        assertFalse(rig.record()!!.isLegacy)

        rig.vault.decrypts = false
        assertEquals(Result.Ok, rig.lifecycle.import(key(3), pub(3)))
        assertZeroCaps("unreadable key", rig.record()!!)
    }

    /** [record] with one field taken out. (Android's own JSON class is only a stub in unit tests.) */
    private fun without(field: String, record: String): String =
        JsonObject(Json.parseToJsonElement(record).jsonObject - field).toString()

    private fun holds(vararg h: Pair<String, Long>): String = h.joinToString(",") { (id, amount) ->
        """{"id":"$id","name":"burner.daily.sol","atomicAmount":"${BigInteger.valueOf(amount)}","createdAtMs":${NOW - 60_000},"expiresAtMs":$NOW}"""
    }

    private companion object {
        /** The rig's start time: noon of day 0. */
        const val NOW = DAY0 + 12 * HOUR

        /** What v2.4.0 leaves after a caps save on a phone with no burner. */
        const val CAPS_ONLY =
            """{"capPerTxSol":"50000000","capPerTxUsdc":"5000000","capDailySol":"200000000","capDailyUsdc":"20000000","windowStartMs":0,"spentSol":"0","spentUsdc":"0","pending":[]}"""

        /** The same record with nothing in it. */
        const val ALL_ZERO =
            """{"capPerTxSol":"0","capPerTxUsdc":"0","capDailySol":"0","capDailyUsdc":"0","windowStartMs":0,"spentSol":"0","spentUsdc":"0","pending":[]}"""

        /** What v2.4.0 leaves once something was reserved or spent on day 0. */
        fun oldRecord(spentSol: String = "0", pending: String = ""): String =
            """{"capPerTxSol":"50000000","capPerTxUsdc":"5000000","capDailySol":"200000000","capDailyUsdc":"20000000","windowStartMs":$DAY0,"spentSol":"$spentSol","spentUsdc":"0","pending":[$pending]}"""
    }
}
