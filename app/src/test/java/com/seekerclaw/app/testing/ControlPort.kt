package com.seekerclaw.app.testing

import java.net.BindException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket

/**
 * A fake Node internal-control-server for JVM tests. [com.seekerclaw.app.bridge.NodeControlClient]
 * always calls the fixed port 127.0.0.1:8766, so a test can't use an OS-chosen port. Three test
 * classes take turns binding it (LeaseRenewalTest, NodeControlClientBudgetTest,
 * XaiSignInRestartDurabilityTest).
 *
 * The bind retries briefly: CI hit `BindException` at bind time when the port wasn't free yet as
 * the next class started (seen 2026-12-03 and twice on 2026-12-18). The retry covers a listener
 * that is still closing. SO_REUSEADDR is left at the platform default on purpose: on Windows it
 * could let a test bind over a listener another test leaked, hiding the leak. Each user must also
 * close the server FIRST in its `@After`, before any other teardown that could throw.
 */
object ControlPort {
    const val PORT = 8766
    private const val BIND_WAIT_MS = 5_000L

    fun bind(backlog: Int): ServerSocket {
        val deadline = System.nanoTime() + BIND_WAIT_MS * 1_000_000L
        while (true) {
            val server = ServerSocket()
            try {
                server.bind(InetSocketAddress(InetAddress.getByName("127.0.0.1"), PORT), backlog)
                return server
            } catch (e: BindException) {
                runCatching { server.close() }
                if (System.nanoTime() >= deadline) {
                    throw AssertionError(
                        "127.0.0.1:$PORT still in use after ${BIND_WAIT_MS}ms; an earlier test " +
                            "probably left its fake control server open",
                        e,
                    )
                }
                Thread.sleep(50)
            }
        }
    }
}
