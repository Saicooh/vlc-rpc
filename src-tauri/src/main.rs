#![cfg_attr(
    all(not(debug_assertions), not(feature = "e2e")),
    windows_subsystem = "windows"
)]

mod desktop;
mod engine;
mod local;
mod network;
mod platform;
mod rpc;
mod updates;

use engine::Engine;
use serde_json::Value;
use tauri::{Manager, RunEvent};
type Outcome = Result<Value, String>;
fn version() -> &'static str {
    env!("VLC_RPC_VERSION")
}

#[cfg(feature = "e2e")]
fn test_controls(app: tauri::AppHandle) {
    std::thread::spawn(move || {
        for input in std::io::stdin().lines().map_while(Result::ok) {
            match input.as_str() {
                "show" => desktop::show(&app),
                "exit" => break,
                "zoom-in" | "zoom-out" => {
                    if let Some(w) = app.get_webview_window("main") {
                        let _ = w.set_zoom(if input == "zoom-in" { 2.0 } else { 1.0 });
                    }
                }
                other => {
                    if let Some(id) = other.strip_prefix("menu ") {
                        app.state::<Engine>().event("menu", id.into())
                    }
                }
            }
        }
        app.exit(0);
    });
}

fn main() {
    // Tauri IPC can use the presence thread's reactor. Opening the first
    // window would otherwise start a second pool with one worker per CPU.
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("Could not create the application runtime");
    tauri::async_runtime::set(runtime.handle().clone());
    let builder = tauri::Builder::default();
    let builder = if cfg!(feature = "e2e") {
        builder
    } else {
        builder.plugin(tauri_plugin_single_instance::init(|app, _, _| {
            desktop::show(app)
        }))
    };
    builder
        .plugin(tauri_plugin_opener::init())
        .manage(desktop::Desktop::default())
        .invoke_handler(tauri::generate_handler![
            desktop::request,
            desktop::open_external
        ])
        .setup(move |app| {
            let profile = platform::Profile::open().unwrap_or_else(|error| {
                desktop::report_fatal(&error.to_string());
                std::process::exit(1)
            });
            app.manage(profile.clone());
            if let Err(e) = desktop::tray(app.handle()) {
                profile.log("warn", &e.to_string());
            }
            Engine::start(app.handle(), profile, runtime)?;
            #[cfg(feature = "e2e")]
            test_controls(app.handle().clone());
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("Could not initialize VLC Discord RP")
        .run(|app, event| match event {
            RunEvent::ExitRequested {
                api, code: None, ..
            } if desktop::keep_alive(app) => api.prevent_exit(),
            RunEvent::Exit => app.state::<Engine>().event("quit", Value::Null),
            _ => {}
        });
}
