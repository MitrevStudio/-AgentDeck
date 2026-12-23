package com.mitrevstudio.agentdeck.voice.store

import android.content.Context
import androidx.core.content.edit
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/** What the user chose. Nothing secret: the computers and the keys are in [SecretStore]. */
data class Options(
    /** The computer to talk to; "" - the first paired one. */
    val home: String = "",
    val connectOnOpen: Boolean = true,
    val overLockScreen: Boolean = true,
    val notices: Boolean = false,
    /** A silent conversation becomes a watch, after so many seconds. */
    val watch: Boolean = true,
    val watchAfterS: Int = 30,
    val brief: Boolean = true,
    val headsetButton: Boolean = false,
    val volume: Float = .8f,
    val haptics: Boolean = true,
    /** "", "en" or "bg"; before Android 13 only (after it the system keeps it). */
    val language: String = "",
) {
    /** Something has to stay awake between conversations. */
    val standby: Boolean get() = notices || headsetButton
}

class Settings(context: Context) {
    private val prefs = context.getSharedPreferences("options", Context.MODE_PRIVATE)
    private val _options = MutableStateFlow(read())
    val options: StateFlow<Options> = _options.asStateFlow()
    val now: Options get() = _options.value

    @Synchronized
    fun change(how: (Options) -> Options) {
        val o = how(_options.value)
        if (o == _options.value) return
        prefs.edit {
            putString("home", o.home)
            putBoolean("connectOnOpen", o.connectOnOpen)
            putBoolean("overLockScreen", o.overLockScreen)
            putBoolean("notices", o.notices)
            putBoolean("watch", o.watch)
            putInt("watchAfterS", o.watchAfterS)
            putBoolean("brief", o.brief)
            putBoolean("headsetButton", o.headsetButton)
            putFloat("volume", o.volume)
            putBoolean("haptics", o.haptics)
            putString("language", o.language)
        }
        _options.value = o
    }

    private fun read(): Options {
        val d = Options()
        return Options(
            home = prefs.getString("home", null) ?: d.home,
            connectOnOpen = prefs.getBoolean("connectOnOpen", d.connectOnOpen),
            overLockScreen = prefs.getBoolean("overLockScreen", d.overLockScreen),
            notices = prefs.getBoolean("notices", d.notices),
            watch = prefs.getBoolean("watch", d.watch),
            watchAfterS = prefs.getInt("watchAfterS", d.watchAfterS).coerceIn(10, 300),
            brief = prefs.getBoolean("brief", d.brief),
            headsetButton = prefs.getBoolean("headsetButton", d.headsetButton),
            volume = prefs.getFloat("volume", d.volume),
            haptics = prefs.getBoolean("haptics", d.haptics),
            language = prefs.getString("language", null) ?: d.language,
        )
    }
}
