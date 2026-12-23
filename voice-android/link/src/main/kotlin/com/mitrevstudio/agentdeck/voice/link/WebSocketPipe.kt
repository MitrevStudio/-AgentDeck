package com.mitrevstudio.agentdeck.voice.link

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.channels.trySendBlocking
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.HttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import java.io.FilterInputStream
import java.io.IOException
import java.io.InputStream
import java.net.InetAddress
import java.net.Proxy
import java.net.Socket
import java.util.concurrent.TimeUnit
import javax.net.SocketFactory

/** The most a connection may read without completing a message; an honest one is at most [NOISE_MAX_MESSAGE] bytes. */
private const val MAX_UNFINISHED = 512 * 1024
private const val WAITING_MESSAGES = 64
private const val EXTENSIONS = "Sec-WebSocket-Extensions"

/** Opens web links: plain WebSockets, one Noise message in each binary message. */
internal class WebSocketDialer {
    private val client by lazy {
        OkHttpClient.Builder()
            .proxy(Proxy.NO_PROXY)
            .followRedirects(false)
            .readTimeout(0, TimeUnit.MILLISECONDS)
            // No compression: the messages are encrypted, and a small one could unpack to any size.
            .addInterceptor { chain ->
                val response = chain.proceed(chain.request().newBuilder().removeHeader(EXTENSIONS).build())
                if (response.header(EXTENSIONS) != null) {
                    response.close()
                    throw IOException("an extension nobody asked for")
                }
                response
            }
            .build()
    }

    suspend fun open(address: String, port: Int, timeoutMs: Long): MessagePipe {
        val request = try {
            Request.Builder().url(HttpUrl.Builder().scheme("http").host(address).port(port).build()).build()
        } catch (_: IllegalArgumentException) {
            throw LinkException("unreachable", "Not an address.")
        }
        val sockets = BoundedSocketFactory()
        val pipe = WebSocketPipe(sockets)
        val webSocket = client.newBuilder()
            .socketFactory(sockets)
            .connectTimeout(timeoutMs, TimeUnit.MILLISECONDS)
            .build()
            .newWebSocket(request, pipe)
        pipe.attach(webSocket)
        try {
            withTimeoutOrNull(timeoutMs) { pipe.opened.await() } ?: throw LinkException("timeout", "No answer.")
        } catch (e: Throwable) {
            webSocket.cancel()
            throw e
        }
        return pipe
    }
}

private class WebSocketPipe(private val sockets: BoundedSocketFactory) : WebSocketListener(), MessagePipe {
    val opened = CompletableDeferred<Unit>()

    // When it is full OkHttp's reader waits, and with it the other side (TCP): nothing piles up without bound.
    override val incoming = Channel<ByteArray>(WAITING_MESSAGES)

    private lateinit var webSocket: WebSocket

    fun attach(webSocket: WebSocket) {
        this.webSocket = webSocket
    }

    override fun send(message: ByteArray) {
        // Refused: closed, or too much waiting. A message left out would break the cipher, so that is the end.
        if (!webSocket.send(message.toByteString())) close(hard = true)
    }

    override fun close(hard: Boolean) {
        if (hard) webSocket.cancel() else webSocket.close(1000, null)
        incoming.cancel()
    }

    override fun onOpen(webSocket: WebSocket, response: Response) {
        sockets.messageDone()
        opened.complete(Unit)
    }

    override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
        sockets.messageDone()
        if (bytes.size > NOISE_MAX_MESSAGE) refuse(webSocket) else incoming.trySendBlocking(bytes.toByteArray())
    }

    override fun onMessage(webSocket: WebSocket, text: String) = refuse(webSocket)

    private fun refuse(webSocket: WebSocket) {
        webSocket.cancel()
        incoming.close()
    }

    override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
        webSocket.close(1000, null)
        incoming.close()
    }

    override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
        opened.completeExceptionally(LinkException("unreachable", "That address did not answer."))
        incoming.close()
    }
}

/**
 * Sockets without Nagle's delay, and with a bound OkHttp does not have: it collects a WebSocket message of any size in
 * memory before it hands it over, and whoever answers at an address is a stranger until the handshake is through.
 */
private class BoundedSocketFactory : SocketFactory() {
    @Volatile
    private var unfinished = 0L

    /** A whole message was handed over. Called on the thread that reads. */
    fun messageDone() {
        unfinished = 0
    }

    override fun createSocket(): Socket = object : Socket() {
        override fun getInputStream(): InputStream = Bounded(super.getInputStream())
    }.apply { tcpNoDelay = true }

    private inner class Bounded(input: InputStream) : FilterInputStream(input) {
        override fun read(): Int = super.read().also { if (it >= 0) count(1) }

        override fun read(b: ByteArray, off: Int, len: Int): Int = super.read(b, off, len).also { if (it > 0) count(it) }

        private fun count(read: Int) {
            unfinished += read
            if (unfinished > MAX_UNFINISHED) throw IOException("a message too big")
        }
    }

    // OkHttp uses only createSocket().
    override fun createSocket(host: String, port: Int) = unsupported()
    override fun createSocket(host: String, port: Int, localHost: InetAddress, localPort: Int) = unsupported()
    override fun createSocket(host: InetAddress, port: Int) = unsupported()
    override fun createSocket(address: InetAddress, port: Int, localAddress: InetAddress, localPort: Int) = unsupported()

    private fun unsupported(): Socket = throw UnsupportedOperationException()
}
