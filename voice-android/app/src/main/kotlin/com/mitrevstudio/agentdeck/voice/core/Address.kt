package com.mitrevstudio.agentdeck.voice.core

data class Address(val host: String, val port: Int) {
    companion object {
        /** AgentDeck's own (src/mesh/identity.js). */
        const val DEFAULT_PORT = 7421

        /** "host", "host:port", "[v6]", "[v6]:port" or a bare v6 address; null when it is none of them. */
        fun parse(text: String): Address? {
            val t = text.trim()
            val bracketed = Regex("""^\[([0-9A-Fa-f:.]+)](?::(\d{1,5}))?$""").matchEntire(t)
            val (host, port) = when {
                bracketed != null -> "[${bracketed.groupValues[1]}]" to bracketed.groupValues[2]
                t.count { it == ':' } > 1 -> if (Regex("[0-9A-Fa-f:.]+").matches(t)) "[$t]" to "" else return null
                else -> t.substringBefore(':') to t.substringAfter(':', "")
            }
            if (host.isEmpty() || host.any { it.isWhitespace() || it in "/?#@" } || (t.endsWith(":") && bracketed == null && !host.startsWith("["))) return null
            val number = if (port.isEmpty()) DEFAULT_PORT else port.toIntOrNull() ?: return null
            return if (number in 1..65535) Address(host, number) else null
        }

        fun looksLikePayload(text: String) = text.trimStart().startsWith("AGENTDECK-PAIR:", ignoreCase = true)
    }
}
