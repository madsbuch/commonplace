//! The app's store on its own: `store-server <database>` migrates the
//! database and answers store requests, a JSON line each on stdin and stdout.
//! The browser checks' stand-in for Tauri runs the frontend's reads and
//! writes through it (tests/browser/fake-tauri.ts).

fn main() {
    let Some(path) = std::env::args().nth(1) else {
        eprintln!("usage: store-server <database>");
        std::process::exit(2);
    };
    if let Err(e) = my_book_lib::serve_store(std::path::Path::new(&path)) {
        eprintln!("store-server: {e}");
        std::process::exit(1);
    }
}
