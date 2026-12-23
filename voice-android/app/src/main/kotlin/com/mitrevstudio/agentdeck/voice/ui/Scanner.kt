package com.mitrevstudio.agentdeck.voice.ui

import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.core.Preview
import androidx.camera.core.resolutionselector.ResolutionSelector
import androidx.camera.core.resolutionselector.ResolutionStrategy
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.MultiFormatReader
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.ReaderException
import com.google.zxing.common.HybridBinarizer
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/** Reads QR codes with CameraX and ZXing: on the phone, with no Google services. Tells the first one that [accept]s. */
@Composable
fun Scanner(accept: (String) -> Boolean, onFound: (String) -> Unit, onNoCamera: () -> Unit, modifier: Modifier) {
    val context = LocalContext.current
    val owner = LocalLifecycleOwner.current
    val view = remember { PreviewView(context).apply { importantForAccessibility = android.view.View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS } }
    val found by rememberUpdatedState(onFound)
    DisposableEffect(owner) {
        val worker = Executors.newSingleThreadExecutor()
        val done = AtomicBoolean()
        val main = ContextCompat.getMainExecutor(context)
        val future = ProcessCameraProvider.getInstance(context)
        var provider: ProcessCameraProvider? = null
        future.addListener({
            if (done.get()) return@addListener
            try {
                val p = future.get().also { provider = it }
                // A code with several computers is dense: more than the default 640x480 is needed to tell its squares.
                val fine = ResolutionSelector.Builder()
                    .setResolutionStrategy(ResolutionStrategy(android.util.Size(1920, 1080), ResolutionStrategy.FALLBACK_RULE_CLOSEST_LOWER_THEN_HIGHER)).build()
                val analysis = ImageAnalysis.Builder().setResolutionSelector(fine).setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST).build()
                val reader = QrReader()
                analysis.setAnalyzer(worker) { image ->
                    val text = image.use(reader::read)
                    if (text != null && accept(text) && done.compareAndSet(false, true)) main.execute { found(text) }
                }
                p.unbindAll()
                p.bindToLifecycle(owner, CameraSelector.DEFAULT_BACK_CAMERA, Preview.Builder().build().also { it.surfaceProvider = view.surfaceProvider }, analysis)
            } catch (_: Exception) { // no camera, or taken
                onNoCamera()
            }
        }, main)
        onDispose {
            done.set(true)
            provider?.unbindAll()
            worker.shutdown()
        }
    }
    AndroidView({ view }, modifier)
}

internal class QrReader {
    private val reader = MultiFormatReader().apply {
        setHints(mapOf(DecodeHintType.POSSIBLE_FORMATS to listOf(BarcodeFormat.QR_CODE), DecodeHintType.TRY_HARDER to true))
    }
    private var bytes = ByteArray(0)

    /** Only the brightness is read; a QR code is found whichever way the picture is turned. */
    fun read(image: ImageProxy): String? {
        val plane = image.planes[0]
        val size = plane.buffer.remaining()
        if (bytes.size < size) bytes = ByteArray(size)
        plane.buffer.get(bytes, 0, size)
        return decode(bytes, plane.rowStride, image.width, minOf(image.height, (size - image.width) / plane.rowStride + 1))
    }

    fun decode(luminance: ByteArray, stride: Int, width: Int, height: Int): String? = try {
        reader.decodeWithState(BinaryBitmap(HybridBinarizer(PlanarYUVLuminanceSource(luminance, stride, height, 0, 0, width, height, false)))).text
    } catch (_: ReaderException) { null } finally { reader.reset() }
}
