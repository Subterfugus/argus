use std::{fs, path::Path};

fn main() {
    // The packaged core (resources/core/) is produced by `npm --prefix core run bundle` and is
    // git-ignored. The bundler's resource glob fails on an empty directory, so make sure there is
    // always at least a placeholder file before tauri_build validates the config.
    let core_dir = Path::new("resources").join("core");
    if !core_dir.join("core.mjs").exists() {
        if let Err(e) = fs::create_dir_all(&core_dir) {
            println!("cargo:warning=could not create {}: {e}", core_dir.display());
        }
        let placeholder = core_dir.join("PLACEHOLDER.txt");
        if !placeholder.exists() {
            let text = "The packaged Argus core is generated here by `npm --prefix core run bundle`.\n";
            if let Err(e) = fs::write(&placeholder, text) {
                println!("cargo:warning=could not write {}: {e}", placeholder.display());
            }
        }
    }
    tauri_build::build()
}
