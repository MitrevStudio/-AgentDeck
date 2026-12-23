package com.mitrevstudio.agentdeck.voice.core

enum class DeviceKind(val output: Output) {
    BLE_HEADSET(Output.BLUETOOTH), BLUETOOTH_SCO(Output.BLUETOOTH), HEARING_AID(Output.BLUETOOTH),
    USB_HEADSET(Output.WIRED), WIRED(Output.WIRED), USB_OUTPUT(Output.WIRED),
    SPEAKER(Output.SPEAKER), EARPIECE(Output.EARPIECE),
}

data class AudioDevice(val id: Int, val kind: DeviceKind)

/** Which device a conversation uses: the headset if there is one, else the loudspeaker. */
object Routing {
    private val order = listOf(
        DeviceKind.BLE_HEADSET, DeviceKind.BLUETOOTH_SCO, DeviceKind.HEARING_AID, DeviceKind.USB_HEADSET, DeviceKind.WIRED, DeviceKind.USB_OUTPUT,
        DeviceKind.SPEAKER, DeviceKind.EARPIECE,
    )

    /**
     * [newest]: the device that was connected last - putting a headset on means wanting to use it, whatever else is
     * connected. [failed]: devices that did not come up (a headset in the next room). The earpiece is never chosen
     * while there is a loudspeaker: nobody holds this phone to the ear.
     */
    fun choose(devices: Collection<AudioDevice>, newest: Int? = null, failed: Set<Int> = emptySet()): AudioDevice? {
        val usable = devices.filter { it.id !in failed }
        usable.firstOrNull { it.id == newest && it.kind.output in HEADSETS }?.let { return it }
        return usable.minByOrNull { order.indexOf(it.kind) }
    }

    private val HEADSETS = setOf(Output.BLUETOOTH, Output.WIRED)
}

/**
 * Whether the headset that was asked for really has the sound. A Bluetooth voice link opens after it was asked for, or
 * never does (a headset in the next room), and may close by itself later.
 */
class RouteWatch {
    private var chosen: AudioDevice? = null
    private var up = false

    /** → whether it has to be waited for. */
    fun choose(device: AudioDevice?): Boolean {
        chosen = device
        up = false
        return device?.kind?.output == Output.BLUETOOTH
    }

    /** The system's word on which device has the sound now (null: none in particular). → the one that was lost. */
    fun now(id: Int?): AudioDevice? {
        val c = chosen ?: return null
        if (id == c.id) { up = true; return null }
        return if (up && c.kind.output == Output.BLUETOOTH) c.also { up = false } else null
    }

    /** The wait is over. → the one that did not come. */
    fun late(): AudioDevice? = chosen?.takeIf { !up && it.kind.output == Output.BLUETOOTH }

    val settled: Boolean get() = up || chosen?.kind?.output != Output.BLUETOOTH
}
