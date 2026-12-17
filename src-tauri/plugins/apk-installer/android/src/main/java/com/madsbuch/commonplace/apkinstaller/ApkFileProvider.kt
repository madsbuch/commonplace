package com.madsbuch.commonplace.apkinstaller

import androidx.core.content.FileProvider

/** Subclass keeps our FileProvider distinct from Tauri's own during manifest merge. */
class ApkFileProvider : FileProvider()
