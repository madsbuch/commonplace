# Keep the Tauri plugin class and its annotated members (invoked via reflection).
-keep class com.madsbuch.commonplace.onyxpen.** { *; }
# Onyx's pen SDK is reached through its own reflection and JNI.
-keep class com.onyx.android.sdk.** { *; }
