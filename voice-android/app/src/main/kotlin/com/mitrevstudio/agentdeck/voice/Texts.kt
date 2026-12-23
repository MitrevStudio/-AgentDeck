package com.mitrevstudio.agentdeck.voice

import android.content.res.Resources
import androidx.annotation.StringRes
import com.mitrevstudio.agentdeck.voice.core.EndReason
import com.mitrevstudio.agentdeck.voice.core.Face
import com.mitrevstudio.agentdeck.voice.core.Phrase
import com.mitrevstudio.agentdeck.voice.core.Problem
import com.mitrevstudio.agentdeck.voice.core.VoiceState

/** What a problem, a state and a phrase are called: the same words on the screen, in the notification and aloud. */
object Texts {
    @StringRes
    fun of(problem: Problem): Int = when (problem) {
        Problem.NOT_PAIRED -> R.string.problem_not_paired
        Problem.NO_MICROPHONE_PERMISSION -> R.string.problem_microphone_permission
        Problem.MICROPHONE_FAILED -> R.string.problem_microphone
        Problem.NO_NETWORK -> R.string.problem_no_network
        Problem.COMPUTER_OFFLINE -> R.string.problem_offline
        Problem.OUTDATED -> R.string.problem_outdated
        Problem.APP_OUTDATED -> R.string.problem_app_outdated
        Problem.WRONG_COMPUTER -> R.string.problem_wrong_computer
        Problem.NO_RELAY -> R.string.problem_no_relay
        Problem.LOCKED -> R.string.problem_locked
        Problem.KEYS_UNREADABLE -> R.string.problem_keys
        Problem.SOUND_TAKEN -> R.string.problem_sound_taken
        Problem.MICROPHONE_SILENT -> R.string.problem_microphone_silent
        Problem.NOT_ALLOWED -> R.string.problem_not_allowed
        Problem.UNAVAILABLE -> R.string.problem_unavailable
        Problem.NO_KEY -> R.string.problem_no_key
        Problem.BUSY -> R.string.problem_busy
        Problem.PHONE_CALL -> R.string.problem_phone_call
        Problem.OPEN_THE_APP -> R.string.problem_open_app
        Problem.AUDIO_FAILED -> R.string.problem_audio
        Problem.LINK_TIMEOUT -> R.string.problem_link_timeout
        Problem.ENDED_THERE -> R.string.problem_ended_there
        Problem.UNPAIRED -> R.string.problem_unpaired
        Problem.FAILED -> R.string.problem_failed
    }

    @StringRes
    fun title(s: VoiceState): Int = when (s.face) {
        Face.IDLE -> R.string.face_idle
        Face.CONNECTING -> R.string.face_connecting
        Face.LISTENING, Face.STANDBY -> when {
            s.confirming -> R.string.face_confirm
            s.working -> R.string.face_working
            s.face == Face.STANDBY -> R.string.face_standby
            else -> R.string.face_listening
        }
        Face.MUTED -> R.string.face_muted
        Face.HELD -> R.string.face_held
        Face.DEAF -> R.string.face_deaf
        Face.LINK_LOST -> R.string.face_link_lost
        Face.RECONNECTING -> R.string.face_reconnecting
        Face.ENDING -> R.string.face_ending
        Face.ERROR -> of(s.problem ?: Problem.FAILED)
        Face.WATCH -> if (s.linkLost) R.string.face_link_lost else R.string.face_watch
    }

    /** What a watch waits for, or what is wrong with it. */
    fun watching(r: Resources, s: VoiceState): String = when {
        s.linkLost -> r.getString(R.string.watch_link_lost)
        s.problem != null -> r.getString(of(s.problem))
        s.watchesAll -> r.getString(R.string.watch_all)
        s.awaited > 0 -> r.getQuantityString(R.plurals.watch_awaited, s.awaited, s.awaited)
        else -> r.getString(R.string.watch_none)
    }

    @StringRes
    fun hint(s: VoiceState): Int? = when (s.face) {
        Face.IDLE -> R.string.hint_idle
        Face.CONNECTING, Face.LISTENING, Face.RECONNECTING -> R.string.hint_talking
        Face.STANDBY -> R.string.hint_standby
        Face.MUTED -> R.string.hint_muted
        Face.HELD -> R.string.hint_held
        Face.DEAF -> R.string.hint_deaf
        Face.LINK_LOST -> R.string.hint_link_lost
        Face.ENDING -> null
        Face.WATCH -> R.string.hint_watch
        Face.ERROR -> when (s.problem) {
            Problem.BUSY -> R.string.hint_busy
            Problem.NO_MICROPHONE_PERMISSION -> R.string.hint_permission
            Problem.NOT_PAIRED, Problem.UNPAIRED -> R.string.hint_pair
            else -> R.string.hint_error
        }
    }

    /** What a tap does now, for TalkBack and the notification. */
    @StringRes
    fun action(s: VoiceState): Int = when (s.face) {
        Face.IDLE, Face.ENDING -> R.string.action_start
        Face.WATCH -> if (s.canTakeOver) R.string.action_take_over else R.string.action_start
        Face.MUTED -> R.string.action_unmute
        Face.HELD -> R.string.action_go_on
        Face.ERROR -> if (s.canTakeOver) R.string.action_take_over else R.string.action_retry
        else -> R.string.action_mute
    }

    fun spoken(r: Resources, phrase: Phrase): String = when (phrase) {
        is Phrase.Trouble -> r.getString(of(phrase.problem))
        is Phrase.Ended -> when (phrase.reason) {
            EndReason.IDLE -> r.getString(R.string.ended_idle)
            EndReason.TIME_CAP -> r.getString(R.string.ended_time)
            EndReason.SLEEP -> r.getString(R.string.ended_sleep)
            EndReason.MOVED -> r.getString(R.string.ended_moved)
            EndReason.FROM_COMPUTER -> r.getString(R.string.ended_computer)
            EndReason.QUIT -> r.getString(R.string.ended_quit)
            EndReason.WATCH_OVER -> r.getString(R.string.ended_watch)
            EndReason.OTHER -> ""
        }
        is Phrase.Finished -> if (phrase.title.isEmpty()) r.getString(R.string.notice_finished_unnamed) else r.getString(R.string.notice_finished, phrase.title)
        is Phrase.Waiting -> if (phrase.title.isEmpty()) r.getString(R.string.notice_waiting_unnamed) else r.getString(R.string.notice_waiting, phrase.title)
        is Phrase.Several -> listOfNotNull(
            phrase.finished.takeIf { it > 0 }?.let { r.getQuantityString(R.plurals.notice_finished_many, it, it) },
            phrase.waiting.takeIf { it > 0 }?.let { r.getQuantityString(R.plurals.notice_waiting_many, it, it) },
        ).joinToString(" ")
        is Phrase.Paired -> r.getString(R.string.said_paired, phrase.name)
    }

    @StringRes
    fun ofPairing(code: String): Int = when (code) {
        "wrongCode" -> R.string.pair_wrong_code
        "inviteExpired" -> R.string.pair_expired
        "pairLater", "pairBusy" -> R.string.pair_later
        "pairUnproven", "wrongKey", "wrongNode" -> R.string.pair_unproven
        "invalidData" -> R.string.pair_invalid
        "nodeOutdated" -> R.string.problem_outdated
        "appOutdated" -> R.string.problem_app_outdated
        "noHub" -> R.string.problem_no_relay
        "unreachable", "timeout", "closed", "handshake" -> R.string.pair_unreachable
        else -> R.string.pair_failed
    }
}
