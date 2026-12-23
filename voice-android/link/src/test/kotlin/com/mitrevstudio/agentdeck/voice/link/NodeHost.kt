package com.mitrevstudio.agentdeck.voice.link

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import org.junit.Assume.assumeTrue
import java.io.File
import java.nio.file.Files
import java.util.concurrent.TimeUnit

/** Real AgentDeck nodes in a child process (src/test/node/host.cjs), everything they keep in a temporary directory. */
internal class NodeHost : AutoCloseable {
    class Started(val name: String, val id: String, val port: Int, val key: String)

    private val root: File
    private val process: Process
    private var seq = 0

    init {
        val repo = System.getenv("AGENTDECK_REPO") ?: File("../..").canonicalPath // a test runs in its module's folder
        assumeTrue("skipped: no AgentDeck with its node_modules at $repo (set AGENTDECK_REPO)", File(repo, "src/mesh/links.js").exists() && File(repo, "node_modules/ws").exists())
        assumeTrue("skipped: no node on the PATH", runCatching { ProcessBuilder("node", "-v").start().waitFor() == 0 }.getOrDefault(false))
        root = Files.createTempDirectory("agentdeck-link-").toFile()
        process = ProcessBuilder("node", File("src/test/node/host.cjs").absolutePath, root.absolutePath)
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .apply { environment()["AGENTDECK_REPO"] = repo }
            .start()
    }

    private val input = process.outputStream.bufferedWriter()
    private val output = process.inputStream.bufferedReader()

    @Synchronized
    fun command(command: String, vararg args: Pair<String, Any?>): JsonElement {
        val number = JsonPrimitive(++seq)
        val line = JsonObject(
            args.associate { (key, value) -> key to json(value) } + mapOf("seq" to number, "command" to JsonPrimitive(command)),
        )
        input.write("$line\n")
        input.flush()
        while (true) {
            val answer = Json.parseToJsonElement(checkNotNull(output.readLine()) { "the node process ended" }).jsonObject
            if (answer["seq"] != number) continue
            answer["error"]?.let { error("$command: $it") }
            return answer.getValue("result")
        }
    }

    private fun json(value: Any?): JsonElement = when (value) {
        is JsonElement -> value
        is String -> JsonPrimitive(value)
        is Number -> JsonPrimitive(value)
        is Boolean -> JsonPrimitive(value)
        is List<*> -> JsonArray(value.map(::json))
        null -> buildJsonObject { }
        else -> error("not JSON")
    }

    fun start(name: String, relayOnly: Boolean = false, port: Int = 0): Started =
        command("start", "name" to name, "relayOnly" to relayOnly, "port" to port)
            .let { Started(name, it.text("id"), it.text("port").toInt(), it.text("key")) }

    fun stop(node: Started) = command("stop", "name" to node.name)
    fun code(node: Started) = (command("code", "name" to node.name) as JsonPrimitive).content
    fun join(node: Started, to: Started) = command("join", "name" to node.name, "to" to to.name)
    fun payload(relay: Started?, vararg computers: Started, wrongKey: Boolean = false): String {
        val args = buildList<Pair<String, Any?>> {
            relay?.let { add("relay" to it.name) }
            add("computers" to computers.map { it.name })
            add("wrongKey" to wrongKey)
        }
        return (command("payload", *args.toTypedArray()) as JsonPrimitive).content
    }

    fun peers(node: Started) = command("peers", "name" to node.name) as JsonArray

    override fun close() {
        runCatching { input.close() } // its stdin ends, and so does it
        if (!process.waitFor(5, TimeUnit.SECONDS)) process.destroyForcibly().waitFor()
        root.deleteRecursively()
    }
}
