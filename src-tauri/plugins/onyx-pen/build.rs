// The commands are Kotlin's (android/); Tauri forwards each call there, from
// the frontend. Listing them here generates their permissions.
const COMMANDS: &[&str] = &["available", "begin", "update", "refresh", "end", "keyboard_away", "register_listener", "remove_listener"];

fn main() {
    tauri_plugin::Builder::new(COMMANDS).android_path("android").build();
}
