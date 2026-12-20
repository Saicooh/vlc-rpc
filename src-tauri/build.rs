use rquickjs::{module::WriteOptions, CatchResultExt, Context, Module, Runtime};
use std::{env, fs, path::PathBuf};

// Compile once with the same QuickJS version as the executable. Loading the
// embedded bytecode avoids parsing the bundle and retaining its source at startup.
fn compile_engine() {
    let script = "../out/engine.js";
    println!("cargo:rerun-if-changed={script}");
    let source = fs::read(script).expect("Run build:assets before building the Rust host");
    let runtime = Runtime::new().unwrap();
    runtime.set_max_stack_size(2 * 1024 * 1024);
    let context = Context::full(&runtime).unwrap();
    let bytecode = context.with(|ctx| {
        Module::declare(ctx.clone(), "engine.js", source)
            .and_then(|module| {
                module.write(WriteOptions {
                    strip_source: true,
                    strip_debug: !cfg!(debug_assertions),
                    ..Default::default()
                })
            })
            .catch(&ctx)
            .expect("Could not compile the presence engine")
    });
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    fs::write(out.join("engine.qjs"), bytecode).unwrap();
}

fn main() {
    compile_engine();
    let fpcalc = "../resources/bin/win32-x64/fpcalc.exe";
    println!("cargo:rerun-if-changed={fpcalc}");
    println!("cargo:rustc-check-cfg=cfg(fpcalc)");
    if std::path::Path::new(fpcalc).is_file() {
        println!("cargo:rustc-cfg=fpcalc");
    }
    println!("cargo:rerun-if-changed=../package.json");
    let manifest: serde_json::Value =
        serde_json::from_str(include_str!("../package.json")).unwrap();
    println!(
        "cargo:rustc-env=VLC_RPC_VERSION={}",
        manifest["version"].as_str().unwrap()
    );
    if env::var("TARGET").unwrap().ends_with("-windows-gnu") {
        // Recent MinGW links default-manifest.o even when Tauri supplies ID 1.
        println!("cargo:rerun-if-changed=mingw.ld");
        println!("cargo:rerun-if-changed=windows-gnu.manifest");
        println!(
            "cargo:rustc-link-arg=-T{}/mingw.ld",
            env!("CARGO_MANIFEST_DIR")
        );
        let windows = tauri_build::WindowsAttributes::new()
            .app_manifest(include_str!("windows-gnu.manifest"));
        tauri_build::try_build(tauri_build::Attributes::new().windows_attributes(windows)).unwrap();
    } else {
        tauri_build::build()
    }
}
