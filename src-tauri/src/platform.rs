use crate::Outcome;
use serde_json::{json, Value};
use sha1::{Digest, Sha1};
use std::{
    env, fs,
    io::{self, BufWriter, Write},
    path::{Path, PathBuf},
    time::{Duration, SystemTime},
};
use tempfile::NamedTempFile;
use tokio::{fs as disk, process::Command, time::timeout};
use url::Url;
use uuid::Uuid;

const STORES: [&str; 4] = [
    "vlc-rpc-config",
    "catalog-cache",
    "music-cache",
    "overrides",
];
#[cfg(fpcalc)]
static FPCALC: &[u8] = include_bytes!("../../resources/bin/win32-x64/fpcalc.exe");
#[cfg(not(fpcalc))]
static FPCALC: &[u8] = &[];

#[derive(Clone)]
pub struct Profile {
    pub root: PathBuf,
    pub installed: bool,
}

fn local_time() -> String {
    use windows_sys::Win32::{Foundation::SYSTEMTIME, System::SystemInformation::GetLocalTime};
    let mut t = SYSTEMTIME::default();
    unsafe { GetLocalTime(&mut t) };
    format!(
        "{:04}-{:02}-{:02} {:02}:{:02}:{:02}.{:03}",
        t.wYear, t.wMonth, t.wDay, t.wHour, t.wMinute, t.wSecond, t.wMilliseconds
    )
}

fn read_store(path: &Path) -> io::Result<Value> {
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(json!({})),
        Err(e) => return Err(e),
    };
    let value: Value = serde_json::from_slice(&bytes)?;
    if !value.is_object() {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(value)
}

fn write_store(path: &Path, body: &Value) -> io::Result<()> {
    let mut file = NamedTempFile::new_in(path.parent().unwrap())?;
    // serde_json emits small fragments. Flush them before syncing the temporary file.
    {
        let mut writer = BufWriter::with_capacity(64 * 1024, &mut file);
        serde_json::to_writer_pretty(&mut writer, body)?;
        writer.flush()?;
    }
    file.as_file().sync_all()?;
    file.persist(path)?;
    Ok(())
}

fn migrate(base: &Path) -> io::Result<PathBuf> {
    let target = base.join("vlc-rpc-tauri");
    if target.try_exists()? {
        return Ok(target);
    }
    let staging = tempfile::Builder::new()
        .prefix("vlc-migration-")
        .tempdir_in(base)?;
    for name in STORES {
        let filename = format!("{name}.json");
        let old = base.join("vlc-rpc").join(&filename);
        if old.try_exists()? {
            let data = read_store(&old)
                .map_err(|e| io::Error::new(e.kind(), format!("{}: {e}", old.display())))?;
            write_store(&staging.path().join(&filename), &data)?;
        }
    }
    // Publish only after the entire snapshot is valid. The old profile is
    // never modified and deleting a rule later cannot reimport it.
    fs::rename(staging.path(), &target)?;
    Ok(target)
}

// A portable binary may be next to another program's uninstall.exe.
fn installed_here(exe: &Path) -> bool {
    use winreg::{enums::HKEY_CURRENT_USER, RegKey};
    let location = RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey(r"Software\Microsoft\Windows\CurrentVersion\Uninstall\VLC Discord RP")
        .and_then(|key| key.get_value::<String, _>("InstallLocation"));
    let Ok(location) = location else { return false };
    let directory = Path::new(location.trim_matches('"'));
    directory.join("uninstall.exe").is_file()
        && directory
            .join("vlc-rpc.exe")
            .canonicalize()
            .is_ok_and(|expected| exe.canonicalize().is_ok_and(|actual| actual == expected))
}

impl Profile {
    pub fn open() -> io::Result<Self> {
        let base = PathBuf::from(env::var_os("APPDATA").ok_or(io::ErrorKind::NotFound)?);
        if !cfg!(feature = "e2e") && env::var_os("VLC_RPC_E2E_ROOT").is_some() {
            return Err(io::Error::other("Expected an isolated test build"));
        }
        let root = if cfg!(feature = "e2e") {
            assert_eq!(
                Some(base.clone()),
                env::var_os("VLC_RPC_E2E_ROOT").map(PathBuf::from)
            );
            assert!(base
                .file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("vlc-rpc-e2e-"));
            base.join("profile")
        } else {
            migrate(&base)?
        };
        let installed =
            !cfg!(any(debug_assertions, feature = "e2e")) && installed_here(&env::current_exe()?);
        Ok(Self { root, installed })
    }
    pub fn log(&self, level: &str, message: &str) {
        let path = self.root.join("desktop.log");
        if fs::metadata(&path).is_ok_and(|m| m.len() > 2_000_000) {
            let _ = fs::rename(&path, self.root.join("desktop.log.1"));
        }
        if let Ok(mut f) = fs::OpenOptions::new().create(true).append(true).open(path) {
            // One call per line. Formatting into the file writes it in pieces.
            let _ = f.write_all(format!("{} [{level}] {message}\n", local_time()).as_bytes());
        }
    }
    pub fn call(&self, op: &str, args: &Value) -> Outcome {
        let first = args[0].as_str().unwrap_or_default();
        match op {
            "environment" => Ok(json!({
             "installed":self.installed,"tmp":env::temp_dir(),"version":crate::version(),
             "argv":env::args().collect::<Vec<_>>(),"dev":cfg!(any(debug_assertions,feature="e2e")),
             "env":{"APPDATA":env::var("APPDATA").ok(),"ProgramFiles":env::var("ProgramFiles").ok(),"ProgramFiles(x86)":env::var("ProgramFiles(x86)").ok(),"FORCE_UPDATE_CHECK":env::var("FORCE_UPDATE_CHECK").ok()},
             "fpcalc":!FPCALC.is_empty()
            })),
            "log" => {
                let message = args[1].as_str().unwrap_or_default();
                match args[2].as_array() {
                    Some(details) if !details.is_empty() => {
                        self.log(first, &format!("{message} {}", json!(details)))
                    }
                    _ => self.log(first, message),
                }
                Ok(Value::Null)
            }
            "uuid" => Ok(json!(Uuid::new_v4().to_string())),
            "sha1" => Ok(json!(format!("{:x}", Sha1::digest(first.as_bytes())))),
            "url" => {
                let url = if let Some(base) = args[1].as_str() {
                    Url::parse(base).and_then(|u| u.join(first))
                } else {
                    Url::parse(first)
                }
                .map_err(|_| "Invalid URL")?;
                Ok(json!([
                    url.as_str(),
                    format!("{}:", url.scheme()),
                    url.path()
                ]))
            }
            "filePath" => file_path(first).map(|path| json!(path)),
            "load" | "save" if STORES.contains(&first) => {
                let path = self.root.join(format!("{first}.json"));
                if op == "load" {
                    read_store(&path).map_err(|e| format!("{}: {e}", path.display()))
                } else {
                    write_store(&path, &args[1])
                        .map(|_| Value::Null)
                        .map_err(|e| e.to_string())
                }
            }
            _ => Err("Unsupported operation".into()),
        }
    }
}

fn file_path(uri: &str) -> Result<PathBuf, String> {
    let url = Url::parse(uri).map_err(|_| "Invalid URL")?;
    let path = url.path().to_ascii_lowercase();
    if url.scheme() != "file"
        || path.contains("%2f")
        || path.contains("%5c")
        || path.contains("%00")
    {
        return Err("Invalid local path".into());
    }
    url.to_file_path().map_err(|_| "Invalid local path".into())
}

fn is_running(wanted: &str) -> io::Result<bool> {
    use windows_sys::Win32::{
        Foundation::{CloseHandle, INVALID_HANDLE_VALUE},
        System::Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
            TH32CS_SNAPPROCESS,
        },
    };
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        let mut entry = PROCESSENTRY32W {
            dwSize: size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        let mut more = Process32FirstW(snapshot, &mut entry) != 0;
        let mut found = false;
        while more && !found {
            let end = entry.szExeFile.iter().position(|c| *c == 0);
            let name = &entry.szExeFile[..end.unwrap_or(0)];
            // The two process names are ASCII. Skip allocations for the rest of the snapshot.
            found = if wanted.is_ascii() {
                name.len() == wanted.len()
                    && name.iter().zip(wanted.bytes()).all(|(&unit, byte)| {
                        unit <= 0x7f && (unit as u8).eq_ignore_ascii_case(&byte)
                    })
            } else {
                String::from_utf16_lossy(name).eq_ignore_ascii_case(wanted)
            };
            more = !found && Process32NextW(snapshot, &mut entry) != 0;
        }
        CloseHandle(snapshot);
        Ok(found)
    }
}

async fn run(args: &Value) -> io::Result<Value> {
    let path = Path::new(args[0].as_str().unwrap_or_default());
    let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or_default();
    if cfg!(feature = "e2e") {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    let temp;
    let executable = match name {
        "vlc.exe" => path.to_owned(),
        "fpcalc.exe" if !FPCALC.is_empty() => {
            temp = tempfile::tempdir()?;
            let binary = temp.path().join("fpcalc.exe");
            disk::write(&binary, FPCALC).await?;
            binary
        }
        _ => return Err(io::ErrorKind::PermissionDenied.into()),
    };
    let argv: Vec<String> = serde_json::from_value(args[1].clone())?;
    let mut child = Command::new(executable);
    child
        .args(argv)
        .creation_flags(0x08000000)
        .kill_on_drop(true);
    let output = timeout(
        Duration::from_millis(args[2].as_u64().unwrap_or(5000)),
        child.output(),
    )
    .await??;
    if !output.status.success()
        || output.stdout.len() as u64 > args[3].as_u64().unwrap_or(1024 * 1024)
    {
        return Err(io::Error::other("Command failed"));
    }
    Ok(json!(String::from_utf8_lossy(&output.stdout)))
}
async fn perform(op: &str, args: &Value) -> io::Result<Value> {
    let path = Path::new(args[0].as_str().unwrap_or_default());
    let target = args[1].as_str().unwrap_or_default();
    match op {
        "exec" => return run(args).await,
        // The tests run beside whatever the developer has open.
        "running" if cfg!(feature = "e2e") => return Ok(json!(false)),
        "running" => return is_running(args[0].as_str().unwrap_or_default()).map(|r| json!(r)),
        "stat" | "access" => {
            let m = disk::metadata(path).await?;
            let modified = m
                .modified()?
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap_or_default();
            return Ok(
                json!({"file":m.is_file(),"size":m.len(),"mtimeMs":modified.as_secs() as f64 * 1000.0 + f64::from(modified.subsec_nanos())/1e6}),
            );
        }
        "readText" => return Ok(Value::String(disk::read_to_string(path).await?)),
        "tempDir" => {
            return Ok(json!(tempfile::Builder::new()
                .prefix("vlc-rpc-episode-")
                .tempdir()?
                .keep()))
        }
        "mkdir" => disk::create_dir_all(path).await?,
        "write" => disk::write(path, target).await?,
        "copy" => {
            disk::copy(path, target).await?;
        }
        "rename" => disk::rename(path, target).await?,
        "remove" => {
            if path.parent() == Some(env::temp_dir().as_path())
                && path
                    .file_name()
                    .is_some_and(|s| s.to_string_lossy().starts_with("vlc-rpc-episode-"))
            {
                disk::remove_dir_all(path).await?
            } else if path.extension().is_some_and(|s| s == "tmp") {
                if let Err(e) = disk::remove_file(path).await {
                    if e.kind() != io::ErrorKind::NotFound {
                        return Err(e);
                    }
                }
            } else {
                return Err(io::ErrorKind::PermissionDenied.into());
            }
        }
        _ => return Err(io::ErrorKind::Unsupported.into()),
    }
    Ok(Value::Null)
}
fn file_error(e: io::Error) -> String {
    if e.kind() == io::ErrorKind::NotFound {
        "ENOENT".into()
    } else {
        e.kind().to_string()
    }
}
pub async fn read_bytes(args: &Value) -> Result<Vec<u8>, String> {
    disk::read(args[0].as_str().unwrap_or_default())
        .await
        .map_err(file_error)
}
pub async fn call(op: &str, args: &Value) -> Outcome {
    perform(op, args).await.map_err(file_error)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn saves_a_profile_larger_than_the_write_buffer() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("vlc-rpc-config.json");
        let mut profile = json!({"fileMetadata": {}});
        for i in 0..2000 {
            profile["fileMetadata"][format!("c:/music/artist {i}/album/track.mp3")] = json!({
                "X-COVER-URL": format!("https://example.org/{i}.jpg"),
                "X-APP-VERSION": "6.0.0",
                "X-PROCESSED-BY": "VLC-Discord-RPC",
                "X-EXPIRY-DATE": "2026-12-27T00:00:00.000Z",
            });
        }
        write_store(&path, &profile).unwrap();
        assert_eq!(
            fs::read(path).unwrap(),
            serde_json::to_vec_pretty(&profile).unwrap()
        );
    }

    #[test]
    fn imports_once_without_touching_source() {
        let base = tempfile::tempdir().unwrap();
        let original = base.path().join("vlc-rpc");
        fs::create_dir(&original).unwrap();
        let data = json!({"contentExclusions":[{"kind":"folder","path":"C:\\Privado"}],"allowLocalArtworkUploads":false,"extra":"日本語"});
        for name in STORES {
            write_store(&original.join(format!("{name}.json")), &data).unwrap()
        }
        let root = migrate(base.path()).unwrap();
        for name in STORES {
            assert_eq!(
                read_store(&root.join(format!("{name}.json"))).unwrap(),
                data
            )
        }
        let file = "vlc-rpc-config.json";
        write_store(&root.join(file), &json!({"changed":true})).unwrap();
        migrate(base.path()).unwrap();
        assert_eq!(read_store(&root.join(file)).unwrap()["changed"], true);
        assert_eq!(read_store(&original.join(file)).unwrap(), data);
    }
    #[test]
    fn corrupt_profile_aborts_snapshot() {
        let base = tempfile::tempdir().unwrap();
        fs::create_dir(base.path().join("vlc-rpc")).unwrap();
        fs::write(base.path().join("vlc-rpc/overrides.json"), "{").unwrap();
        let error = migrate(base.path()).unwrap_err().to_string();
        assert!(error.contains("overrides.json"), "{error}");
        assert!(!base.path().join("vlc-rpc-tauri").exists());
    }
    #[test]
    fn finds_running_processes_by_name() {
        let own = env::current_exe().unwrap();
        let name = own.file_name().unwrap().to_str().unwrap();
        assert!(is_running(&name.to_uppercase()).unwrap());
        assert!(!is_running("missing-app.exe").unwrap());
    }
    #[test]
    fn file_urls_preserve_unicode_and_unc_shares() {
        assert_eq!(
            file_path("file:///C:/M%C3%BAsica/uno%20dos").unwrap(),
            Path::new(r"C:\Música\uno dos")
        );
        assert_eq!(
            file_path("file://nas/series/movie.mkv").unwrap(),
            Path::new(r"\\nas\series\movie.mkv")
        );
        assert!(file_path("file:///C:/x%2Fy").is_err());
    }
}
