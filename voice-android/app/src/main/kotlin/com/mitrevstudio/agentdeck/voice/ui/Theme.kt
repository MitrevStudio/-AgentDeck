package com.mitrevstudio.agentdeck.voice.ui

import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/** Dark, and one accent: AgentDeck's blue. */
object Ink {
    val background = Color(0xFF0A0D12)
    val surface = Color(0xFF161B24)
    val text = Color(0xFFF1F4F9)
    val quiet = Color(0xFFA9B4C4)
    val accent = Color(0xFF7AA7FF)
    val onAccent = Color(0xFF06122B)
}

@Composable
fun VoiceTheme(content: @Composable () -> Unit) = MaterialTheme(
    colorScheme = darkColorScheme(
        primary = Ink.accent, onPrimary = Ink.onAccent, background = Ink.background, onBackground = Ink.text,
        surface = Ink.background, onSurface = Ink.text, onSurfaceVariant = Ink.quiet, surfaceVariant = Ink.surface,
        surfaceContainerHigh = Ink.surface, surfaceContainerHighest = Ink.surface, outline = Ink.quiet, error = Ink.text,
    ),
    typography = Typography(
        headlineLarge = TextStyle(fontSize = 34.sp, lineHeight = 41.sp, fontWeight = FontWeight.SemiBold),
        headlineSmall = TextStyle(fontSize = 24.sp, lineHeight = 31.sp, fontWeight = FontWeight.SemiBold),
        titleMedium = TextStyle(fontSize = 18.sp, lineHeight = 25.sp, fontWeight = FontWeight.Medium),
        bodyLarge = TextStyle(fontSize = 18.sp, lineHeight = 26.sp),
        bodyMedium = TextStyle(fontSize = 16.sp, lineHeight = 22.sp),
        labelLarge = TextStyle(fontSize = 18.sp, lineHeight = 24.sp, fontWeight = FontWeight.Medium),
    ),
    content = content,
)

/** A button nobody can miss. */
@Composable
fun BigButton(text: String, modifier: Modifier = Modifier, main: Boolean = false, enabled: Boolean = true, onClick: () -> Unit) = Button(
    onClick = onClick, enabled = enabled, shape = RoundedCornerShape(18.dp), modifier = modifier.heightIn(min = 72.dp),
    colors = if (main) ButtonDefaults.buttonColors() else ButtonDefaults.buttonColors(containerColor = Ink.surface, contentColor = Ink.text),
) { Text(text) }
