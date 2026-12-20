use crate::{engine::Engine, Outcome};
use reqwest::Client;
use semver::Version;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{sync::Mutex, time::Duration};
use tauri::{AppHandle, Manager};
use tempfile::TempDir;

const REPO: &str = "Saicooh/vlc-rpc";
#[derive(Clone)]
struct Release {
    version: String,
    url: String,
    digest: String,
}
pub struct Updater {
    client: Client,
    installed: bool,
    latest: Mutex<Option<Release>>,
    installer: Mutex<Option<TempDir>>,
}

fn parse_release(body: &Value, current: &str) -> Result<Option<Release>, String> {
    let tag = body["tag_name"].as_str().ok_or("Missing tag")?;
    let version = Version::parse(tag.trim_start_matches('v')).map_err(|_| "Invalid version")?;
    if !version.pre.is_empty()
        || version <= Version::parse(current).map_err(|_| "Invalid build version")?
    {
        return Ok(None);
    }
    let name = format!("vlc-rpc-{version}-setup.exe");
    let url = format!("https://github.com/{REPO}/releases/download/{tag}/{name}");
    let asset = body["assets"]
        .as_array()
        .and_then(|assets| {
            assets
                .iter()
                .find(|item| item["name"] == name && item["browser_download_url"] == url)
        })
        .ok_or("Missing installer")?;
    let digest = asset["digest"]
        .as_str()
        .and_then(|v| v.strip_prefix("sha256:"))
        .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        .ok_or("No installer digest")?;
    Ok(Some(Release {
        version: version.to_string(),
        url,
        digest: digest.into(),
    }))
}
impl Updater {
    pub fn new(installed: bool) -> Result<Self, String> {
        let client = Client::builder()
            .user_agent("vlc-rpc")
            .timeout(Duration::from_secs(180))
            .build()
            .map_err(|e| e.to_string())?;
        Ok(Self {
            client,
            installed,
            latest: Mutex::new(None),
            installer: Mutex::new(None),
        })
    }
    pub async fn check(&self) -> Outcome {
        if cfg!(feature = "e2e") {
            return Err("Offline".into());
        }
        let response = self
            .client
            .get(format!(
                "https://api.github.com/repos/{REPO}/releases/latest"
            ))
            .timeout(Duration::from_secs(15))
            .send()
            .await
            .and_then(|r| r.error_for_status())
            .map_err(|_| "Update feed unavailable")?;
        let body = response
            .json::<Value>()
            .await
            .map_err(|_| "Invalid update feed")?;
        let release = parse_release(&body, crate::version())?;
        let version = json!(release.as_ref().map(|r| &r.version));
        *self.latest.lock().unwrap() = release;
        Ok(version)
    }
    pub async fn download(&self, app: &AppHandle) -> Outcome {
        if !self.installed {
            return Err("Portable copy".into());
        }
        let release = self.latest.lock().unwrap().clone().ok_or("No release")?;
        let mut response = self
            .client
            .get(&release.url)
            .send()
            .await
            .and_then(|r| r.error_for_status())
            .map_err(|_| "Download failed")?;
        let directory = tempfile::tempdir().map_err(|e| e.to_string())?;
        let mut file = tokio::fs::File::create(directory.path().join("setup.exe"))
            .await
            .map_err(|e| e.to_string())?;
        let mut hash = Sha256::new();
        let total = response.content_length().unwrap_or(0);
        let mut received = 0;
        let mut progress = 0;
        while let Some(bytes) = response.chunk().await.map_err(|_| "Incomplete download")? {
            use tokio::io::AsyncWriteExt;
            hash.update(&bytes);
            file.write_all(&bytes)
                .await
                .map_err(|_| "Could not save installer")?;
            received += bytes.len() as u64;
            if total > 0 && received * 100 / total > progress {
                progress = received * 100 / total;
                app.state::<Engine>().event("progress", json!(progress))
            }
        }
        file.sync_all().await.map_err(|_| "Cannot save installer")?;
        if format!("{:x}", hash.finalize()) != release.digest {
            return Err("Invalid installer digest".into());
        }
        *self.installer.lock().unwrap() = Some(directory);
        Ok(json!(release.version))
    }
    pub fn install(&self, app: &AppHandle) -> Outcome {
        let dir = self
            .installer
            .lock()
            .unwrap()
            .take()
            .ok_or("No verified download")?;
        std::process::Command::new(dir.path().join("setup.exe"))
            .args(["/P", "/UPDATE", "/R"])
            .spawn()
            .map_err(|_| "Installation failed")?;
        let _ = dir.keep();
        app.exit(0);
        Ok(Value::Null)
    }
}

#[test]
fn updater_accepts_only_newer_fork_installers() {
    let mut release = json!({"tag_name":"v6.0.0","assets":[{"name":"vlc-rpc-6.0.0-setup.exe","browser_download_url":"https://github.com/Saicooh/vlc-rpc/releases/download/v6.0.0/vlc-rpc-6.0.0-setup.exe","digest":format!("sha256:{}","a".repeat(64))}]});
    assert!(parse_release(&release, "5.3.1").unwrap().is_some());
    assert!(parse_release(&release, "6.0.0").unwrap().is_none());
    release["assets"][0]["browser_download_url"] = json!("https://example.org/setup.exe");
    assert!(parse_release(&release, "5.3.1").is_err());
}
