package com.mitrevstudio.agentdeck.voice

import android.content.Context
import com.mitrevstudio.agentdeck.voice.audio.WebRtc
import com.mitrevstudio.agentdeck.voice.link.MeshClient
import com.mitrevstudio.agentdeck.voice.link.Peer

/** The debug build can stand in for the computer (src/debug); the real one never does. */
internal object Debug {
    fun mesh(@Suppress("unused") context: Context, @Suppress("unused") rtc: () -> WebRtc): MeshClient? = null
    fun peers(@Suppress("unused") mesh: MeshClient): List<Peer> = emptyList()
}
