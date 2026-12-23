package com.mitrevstudio.agentdeck.voice.link

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.fail

internal fun resource(name: String): JsonObject =
    Json.parseToJsonElement(checkNotNull(object {}.javaClass.getResource("/$name")).readText()).jsonObject

internal fun JsonElement.text(key: String) = jsonObject.getValue(key).jsonPrimitive.content
internal fun JsonElement.list(key: String): JsonArray = jsonObject.getValue(key).jsonArray

internal inline fun assertCode(code: String, block: () -> Unit) {
    try {
        block()
    } catch (e: LinkException) {
        assertEquals(code, e.code)
        return
    }
    fail("expected a LinkException: $code")
}
