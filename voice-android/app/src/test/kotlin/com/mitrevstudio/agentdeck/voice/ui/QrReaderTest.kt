package com.mitrevstudio.agentdeck.voice.ui

import com.google.zxing.BarcodeFormat
import com.google.zxing.qrcode.QRCodeWriter
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class QrReaderTest {
    @Test fun `reads a code as dense as one with twelve computers`() {
        val text = "AGENTDECK-PAIR:2:" + "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".repeat(66).take(2132 - 17) // src/mesh/pair-code.js FIT_TEXT
        val matrix = QRCodeWriter().encode(text, BarcodeFormat.QR_CODE, 900, 900)
        val stride = 1024 // rows of a camera's picture are padded
        val picture = ByteArray(stride * 900) { i -> if (i % stride < 900 && matrix.get(i % stride, i / stride)) 20 else 230.toByte() }
        assertEquals(text, QrReader().decode(picture, stride, 900, 900))
        assertNull(QrReader().decode(ByteArray(stride * 900), stride, 900, 900))
    }
}
