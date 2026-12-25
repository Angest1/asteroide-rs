#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    let builder = tauri::Builder::default();
    if let Err(err) = builder.run(tauri::generate_context!()) {
        eprintln!("AsteroIDE desktop error: {err}");
        std::process::exit(1);
    }
}
