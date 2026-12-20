fn main() {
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
    tauri_build::build()
}
