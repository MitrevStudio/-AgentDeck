package com.mitrevstudio.agentdeck.voice

import android.app.Application
import android.content.Context
import kotlin.concurrent.thread

class VoiceApp : Application() {
    val graph: Graph by lazy { Graph(this) }

    override fun onCreate() {
        super.onCreate()
        // The keystore, the link and WebRTC take a moment: they begin before anyone asks.
        thread(name = "voice-warm") { graph.warm() }
    }
}

val Context.graph: Graph get() = (applicationContext as VoiceApp).graph
