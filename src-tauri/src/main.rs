// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // WebKitGTK's DMA-BUF renderer segfaults or renders blank on Linux with
    // NVIDIA drivers (especially under Wayland / egl-wayland on Fedora).
    // Disable it before GTK/WebKit initializes unless explicitly overridden.
    // Spec: APP-2
    #[cfg(target_os = "linux")]
    if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none()
        && std::path::Path::new("/dev/nvidiactl").exists()
    {
        std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
    }

    my_book_lib::run()
}
