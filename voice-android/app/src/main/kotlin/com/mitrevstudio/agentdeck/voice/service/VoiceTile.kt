package com.mitrevstudio.agentdeck.voice.service

import android.annotation.SuppressLint
import android.app.PendingIntent
import android.os.Build
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService
import com.mitrevstudio.agentdeck.voice.R
import com.mitrevstudio.agentdeck.voice.Texts
import com.mitrevstudio.agentdeck.voice.core.VoiceState
import com.mitrevstudio.agentdeck.voice.graph
import com.mitrevstudio.agentdeck.voice.ui.MainActivity
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

/** The Quick Settings tile: starts a conversation (on watch too), and ends the one that is on. */
class VoiceTile : TileService() {
    private var scope: CoroutineScope? = null

    override fun onStartListening() {
        scope = CoroutineScope(Dispatchers.Main.immediate).also { it.launch { graph.controller.state.collect(::show) } }
    }

    override fun onStopListening() {
        scope?.cancel()
        scope = null
    }

    private fun show(s: VoiceState) {
        val tile = qsTile ?: return
        tile.state = if (s.active || s.watching) Tile.STATE_ACTIVE else Tile.STATE_INACTIVE
        tile.label = getString(R.string.tile_label)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) tile.subtitle = if (s.active || s.watching) getString(Texts.title(s.copy(working = false, confirming = false))) else null
        tile.updateTile()
    }

    override fun onClick() {
        if (graph.controller.state.value.active) graph.controller.end()
        else if (isLocked && !graph.settings.now.overLockScreen) unlockAndRun(::open)
        else open()
    }

    @SuppressLint("StartActivityAndCollapseDeprecated")
    private fun open() {
        val intent = MainActivity.talk(this)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startActivityAndCollapse(PendingIntent.getActivity(this, 2, intent, PendingIntent.FLAG_IMMUTABLE))
        } else {
            @Suppress("DEPRECATION")
            startActivityAndCollapse(intent)
        }
    }
}
