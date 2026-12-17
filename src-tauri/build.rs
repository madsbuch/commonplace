fn main() {
    // Spec: APP-14, DIAG-4
    // Keep the Rust binary's baked-in build identity in step with CI env vars.
    println!("cargo:rerun-if-env-changed=VITE_BUILD_COMMIT");
    println!("cargo:rerun-if-env-changed=VITE_BUILD_TIME");
    tauri_build::build()
}
