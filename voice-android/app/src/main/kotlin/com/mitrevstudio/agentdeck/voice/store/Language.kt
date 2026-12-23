package com.mitrevstudio.agentdeck.voice.store

import android.app.LocaleManager
import android.content.Context
import android.content.res.Configuration
import android.os.Build
import android.os.LocaleList
import java.util.Locale

/** The app's language: the system's per-app setting where there is one (Android 13), our own before it. */
object Language {
    fun chosen(context: Context, settings: Settings): String =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            context.getSystemService(LocaleManager::class.java).applicationLocales.takeIf { !it.isEmpty }?.get(0)?.language.orEmpty()
        } else settings.now.language

    /** Before Android 13 the caller recreates its activity; after it the system does. */
    fun choose(context: Context, settings: Settings, language: String) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            context.getSystemService(LocaleManager::class.java).applicationLocales =
                if (language.isEmpty()) LocaleList.getEmptyLocaleList() else LocaleList.forLanguageTags(language)
        } else settings.change { it.copy(language = language) }
    }

    /** "bg" or "en": what the app speaks, whatever else the phone is set to. */
    fun spoken(context: Context, settings: Settings): String {
        val language = chosen(context, settings).ifEmpty { context.resources.configuration.locales[0].language }
        return if (language == "bg") "bg" else "en"
    }

    /** [context] with the chosen language, where the system does not see to it. */
    fun wrap(context: Context, settings: Settings): Context =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU || settings.now.language.isEmpty()) context
        else within(context, settings.now.language)

    fun within(context: Context, language: String): Context =
        context.createConfigurationContext(Configuration(context.resources.configuration).apply { setLocale(Locale.forLanguageTag(language)) })
}
