# WebRTC: its native code calls the Java classes by name.
-keep class org.webrtc.** { *; }
-keep class org.jni_zero.** { *; }
-dontwarn org.webrtc.**

# OkHttp's optional TLS providers, not on Android.
-dontwarn org.bouncycastle.jsse.**
-dontwarn org.conscrypt.**
-dontwarn org.openjsse.**

# WebRTC's archive names this class of its build without having it; nothing calls the method that does.
-dontwarn org.jni_zero.JniZeroJni
