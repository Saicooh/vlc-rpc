use crate::{engine::Engine, platform::Profile, Outcome};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
use tauri::{
    ipc::InvokeResponseBody,
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_opener::OpenerExt;

#[derive(Default)]
pub struct Desktop {
    minimize: AtomicBool,
    draft: AtomicBool,
    active: AtomicBool,
}
pub fn keep_alive(app: &AppHandle) -> bool {
    app.state::<Desktop>().minimize.load(SeqCst) && app.tray_by_id("vlc").is_some()
}

// Release builds have no console, so an unreadable profile needs a dialog.
pub fn report_fatal(error: &str) {
    eprintln!("Could not start VLC Discord RP: {error}");
    #[cfg(not(feature = "e2e"))]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            MessageBoxW, MB_ICONERROR, MB_SETFOREGROUND,
        };
        let wide = |text: &str| text.encode_utf16().chain([0]).collect::<Vec<u16>>();
        let text = wide(&format!("VLC Discord RP has to close.\n\n{error}"));
        let title = wide("VLC Discord RP");
        unsafe {
            MessageBoxW(
                std::ptr::null_mut(),
                text.as_ptr(),
                title.as_ptr(),
                MB_ICONERROR | MB_SETFOREGROUND,
            );
        }
    }
}

/// Only web pages. A file or a script address would run on the user's computer.
fn web_url(url: &str) -> Option<url::Url> {
    let parsed = url::Url::parse(url).ok()?;
    matches!(parsed.scheme(), "https" | "http").then_some(parsed)
}

#[tauri::command]
pub fn open_external(app: AppHandle, url: String) -> Result<(), String> {
    let parsed = web_url(&url).ok_or("Blocked external URL")?;
    if cfg!(feature = "e2e") {
        return Err("External pages stay closed during tests".into());
    }
    app.opener()
        .open_url(parsed.to_string(), None::<String>)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn request(
    app: AppHandle,
    channel: String,
    args: Value,
) -> Result<InvokeResponseBody, String> {
    // The private engine already serialized its answer with JSON.stringify.
    let body = if channel.starts_with("window:") {
        window_request(&app, &channel, args)?.to_string()
    } else {
        app.state::<Engine>().invoke(channel, args).await?
    };
    Ok(InvokeResponseBody::Json(body))
}

fn window_request(app: &AppHandle, channel: &str, args: Value) -> Outcome {
    let window = app.get_webview_window("main").ok_or("Window closed")?;
    let state = app.state::<Desktop>();
    let action = match channel {
        "window:is-visible" => return Ok(json!(window.is_visible().unwrap_or(false))),
        "window:is-maximized" => return Ok(json!(window.is_maximized().unwrap_or(false))),
        "window:set-draft" => {
            state.draft.store(args[0] == true, SeqCst);
            return Ok(Value::Null);
        }
        "window:maximize" if window.is_maximized().unwrap_or(false) => window.unmaximize(),
        "window:maximize" => window.maximize(),
        "window:minimize" if !keep_alive(app) => window.minimize(),
        "window:minimize" | "window:close" => window.close(),
        _ => return Err("Unknown window command".into()),
    };
    action.map(|_| Value::Null).map_err(|e| e.to_string())
}

pub fn show(app: &AppHandle) {
    let state = app.state::<Desktop>();
    if state.active.swap(true, SeqCst) {
        return;
    }
    let handle = app.clone();
    // Creating WebView2 from a synchronous command or menu callback can
    // deadlock the Windows message loop.
    tauri::async_runtime::spawn_blocking(move || {
        if let Err(e) = show_inner(&handle) {
            handle.state::<Profile>().log("error", &e.to_string());
            eprintln!("{e}");
            if handle.tray_by_id("vlc").is_none() {
                handle.exit(1)
            }
        }
        handle.state::<Desktop>().active.store(false, SeqCst);
    });
}

// Setting any flag replaces Tauri's defaults. Keep them alongside the GPU setting.
const BROWSER_ARGS: &str =
    "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --disable-gpu";

#[cfg(feature = "e2e")]
fn test_browser_args() -> std::io::Result<String> {
    // Elevated Windows runners ignore WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS.
    // Pass only the test session's numeric port through WebView2's native options.
    let port = std::env::var("VLC_RPC_E2E_CDP_PORT")
        .ok()
        .and_then(|s| s.parse::<std::num::NonZeroU16>().ok())
        .ok_or_else(|| std::io::Error::other("Missing or invalid WebView2 test port"))?;
    Ok(format!("{BROWSER_ARGS} --remote-debugging-port={port}"))
}

fn show_inner(app: &AppHandle) -> tauri::Result<()> {
    let window = if let Some(existing) = app.get_webview_window("main") {
        existing
    } else {
        let profile = app.state::<Profile>();
        let opener = app.clone();
        #[cfg(feature = "e2e")]
        let browser_args = &test_browser_args()?;
        #[cfg(not(feature = "e2e"))]
        let browser_args = BROWSER_ARGS;
        let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::default())
            .title("VLC Discord RP")
            .inner_size(900., 680.)
            .min_inner_size(750., 600.)
            .center()
            .decorations(false)
            .visible(false)
            .disable_drag_drop_handler()
            .browser_accelerator_keys(cfg!(debug_assertions))
            .additional_browser_args(browser_args)
            .background_color(tauri::window::Color(0, 0, 0, 255))
            .data_directory(profile.root.join("WebView2"))
            .on_navigation(|url| {
                url.host_str() == Some("tauri.localhost") || url.scheme() == "tauri"
            })
            .on_new_window(move |url, _| {
                let _ = open_external(opener.clone(), url.to_string());
                tauri::webview::NewWindowResponse::Deny
            })
            .build()?;
        let handle = app.clone();
        window.on_window_event(move |event| {
            let app = &handle;
            let state = app.state::<Desktop>();
            match event {
                WindowEvent::CloseRequested { api, .. }
                    if keep_alive(app) && state.draft.load(SeqCst) =>
                {
                    api.prevent_close();
                    if let Some(w) = app.get_webview_window("main") {
                        let _ = w.hide();
                        let _ = w.emit("window:visibility-change", false);
                    }
                }
                WindowEvent::Destroyed => {
                    state.draft.store(false, SeqCst);
                    app.state::<Engine>().event("closed", Value::Null);
                }
                WindowEvent::Focused(true) => app.state::<Engine>().event("shown", Value::Null),
                WindowEvent::Resized(_) => {
                    if let Some(w) = app.get_webview_window("main") {
                        if w.is_minimized().unwrap_or(false) && keep_alive(app) {
                            let _ = w.close();
                        }
                        let _ =
                            w.emit("window:maximized-change", w.is_maximized().unwrap_or(false));
                    }
                }
                _ => {}
            }
        });
        window
    };
    if window.is_minimized()? {
        window.unminimize()?
    }
    window.show()?;
    window.set_focus()?;
    window.emit("window:visibility-change", true)?;
    app.state::<Engine>().event("shown", Value::Null);
    Ok(())
}

pub fn tray(app: &AppHandle) -> tauri::Result<()> {
    TrayIconBuilder::with_id("vlc")
        .icon(app.default_window_icon().unwrap().clone())
        .tooltip("VLC Discord RP")
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show(tray.app_handle())
            }
        })
        .on_menu_event(|app, event| match event.id().as_ref() {
            "exit" => app.exit(0),
            "open" => show(app),
            id => app.state::<Engine>().event("menu", json!(id)),
        })
        .build(app)?;
    Ok(())
}
fn update_menu(app: &AppHandle, args: &Value, installed: bool) -> tauri::Result<()> {
    app.state::<Desktop>()
        .minimize
        .store(args[1] == true, SeqCst);
    let Some(tray) = app.tray_by_id("vlc") else {
        return Ok(());
    };
    let label = |key: &str| args[0][key].as_str().unwrap_or_default();
    let menu = Menu::new(app)?;
    let item = |id: &str, enabled| MenuItem::with_id(app, id, label(id), enabled, None::<&str>);
    let checkbox = |id: &str, title: &str, checked| {
        CheckMenuItem::with_id(app, id, title, true, checked, None::<&str>)
    };
    menu.append(&item("open", true)?)?;
    menu.append(&PredefinedMenuItem::separator(app)?)?;
    menu.append(&checkbox("minimize", label("minimize"), args[1] == true)?)?;
    if installed {
        menu.append(&checkbox("start", label("start"), args[2] == true)?)?
    }
    menu.append(&PredefinedMenuItem::separator(app)?)?;
    menu.append(&checkbox(
        "rpc",
        args[3].as_str().unwrap_or_default(),
        args[4] == true,
    )?)?;
    for id in ["disable15", "disable1h", "disable2h"] {
        menu.append(&item(id, args[4] == true)?)?
    }
    menu.append(&PredefinedMenuItem::separator(app)?)?;
    menu.append(&item("exit", true)?)?;
    tray.set_menu(Some(menu))
}
fn login(enabled: bool) -> std::io::Result<()> {
    use winreg::{enums::*, RegKey};
    let key = RegKey::predef(HKEY_CURRENT_USER).open_subkey_with_flags(
        r"Software\Microsoft\Windows\CurrentVersion\Run",
        KEY_SET_VALUE,
    )?;
    // NSIS removes this exact value on uninstall.
    let name = "VLC Discord RP";
    if enabled {
        key.set_value(
            name,
            &format!(
                "\"{}\" --launch-at-login",
                std::env::current_exe()?.display()
            ),
        )
    } else {
        match key.delete_value(name) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            result => result,
        }
    }
}

pub fn call(app: &AppHandle, op: &str, args: &Value, installed: bool) -> Outcome {
    match op {
        "ready" => {
            if args[0] != true || app.tray_by_id("vlc").is_none() {
                show(app)
            }
        }
        "menu" => update_menu(app, args, installed).map_err(|e| e.to_string())?,
        "login" if installed => login(args[0] == true).map_err(|e| e.to_string())?,
        "availability" => app
            .emit("update:availability", &args[0])
            .map_err(|e| e.to_string())?,
        "external" => open_external(app.clone(), args[0].as_str().unwrap_or_default().into())?,
        _ => return Err("Unavailable desktop operation".into()),
    }
    Ok(Value::Null)
}

#[test]
fn opens_web_links_only() {
    assert!(web_url("https://example.test/page").is_some());
    assert!(web_url("http://example.test/page").is_some());
    for url in [
        "file:///C:/Windows/system.ini",
        "javascript:alert(1)",
        "powershell:run",
        "not a url",
    ] {
        assert!(web_url(url).is_none(), "{url}");
    }
}
