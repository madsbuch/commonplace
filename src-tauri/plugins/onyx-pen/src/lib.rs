//! A Boox's own pen layer (DRAW-9): on an Onyx Boox the e-ink panel can draw
//! a pen's line itself as the pen moves, far sooner than the web view can
//! paint, through Onyx's pen SDK (`OnyxPenPlugin.kt`, `TouchHelper` over the
//! app's web view). The frontend asks for it while a drawing is full screen
//! and takes each stroke as the pen lifts. Its commands are all Kotlin's;
//! elsewhere there's no such plugin to call, and the frontend draws as usual.

use tauri::{
    plugin::{Builder, TauriPlugin},
    Runtime,
};

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("onyx-pen")
        .setup(|_app, _api| {
            #[cfg(target_os = "android")]
            _api.register_android_plugin("com.madsbuch.commonplace.onyxpen", "OnyxPenPlugin")?;
            Ok(())
        })
        .build()
}
