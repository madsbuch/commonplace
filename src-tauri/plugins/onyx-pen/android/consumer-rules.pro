# Keep the Tauri plugin class and its annotated members (invoked via reflection).
-keep class com.madsbuch.commonplace.onyxpen.** { *; }
# Onyx's pen SDK is reached through its own reflection and JNI.
-keep class com.onyx.android.sdk.** { *; }
# Classes Onyx's SDK and its libraries refer to on paths the pen layer never
# takes (optional TLS providers under okhttp, fastjson 1.x, MMKV, which is
# left out, Joda's converters, data binding's BR, an old fingerprint API).
-dontwarn android.hardware.fingerprint.**
-dontwarn com.alibaba.fastjson.**
-dontwarn com.onyx.android.sdk.BR
-dontwarn com.tencent.mmkv.**
-dontwarn org.bouncycastle.**
-dontwarn org.conscrypt.**
-dontwarn org.joda.convert.**
-dontwarn org.openjsse.**
