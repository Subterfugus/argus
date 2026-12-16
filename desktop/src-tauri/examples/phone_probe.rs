//! The phone line's webviews (src/phone.rs) on their own, for checking WebView2 without the app or the owner's
//! profile: `cargo run --example phone_probe -- <profile folder> <url>`, then one op a line on stdin (JSON, as core
//! sends them: {"op":"phoneShow"}), answers on stdout. Ends when stdin closes.
use std::io::BufRead;

fn main() {
    let mut a = std::env::args().skip(1);
    let dir = a.next().expect("profile folder");
    let url = a.next().expect("url");
    jarvis_desktop_lib::phone::use_profile(dir.into());
    tauri::Builder::default()
        .setup(move |app| {
            let app = app.handle().clone();
            std::thread::spawn(move || {
                println!("{:?}", jarvis_desktop_lib::phone::open(&app, &url));
                for line in std::io::stdin().lock().lines().map_while(Result::ok) {
                    // Not an op of the app's: where Windows has the window, and the monitors it could be on.
                    if line.contains("\"probeWhere\"") {
                        use tauri::Manager;
                        let w = app.get_window("phone").expect("the window");
                        let m: Vec<_> = w.available_monitors().unwrap_or_default().iter().map(|m| (m.position().x, m.position().y, m.size().width, m.size().height)).collect();
                        println!("{:?} {:?} visible={:?} focused={:?} monitors={m:?}", w.outer_position(), w.outer_size(), w.is_visible(), w.is_focused());
                        continue;
                    }
                    match serde_json::from_str(&line) {
                        Ok(op) => println!("{:?}", jarvis_desktop_lib::phone::run_op(&app, &op)),
                        Err(e) => println!("{e}"),
                    }
                }
                app.exit(0);
            });
            Ok(())
        })
        .run(tauri::generate_context!("tauri.conf.json"))
        .expect("the probe runs");
}
