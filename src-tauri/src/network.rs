use crate::Outcome;
use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::{
    multipart::{Form, Part},
    redirect::Policy,
    Client, Method,
};
use serde_json::{json, Value};
use std::time::Duration;

#[derive(Clone)]
pub struct Network {
    web: Client,
    vlc: Client,
}

fn reason(e: reqwest::Error) -> String {
    if e.is_timeout() {
        "TimeoutError"
    } else if e.is_connect() {
        "ECONNREFUSED"
    } else {
        "HTTP request failed"
    }
    .into()
}

impl Network {
    pub fn new() -> Result<Self, String> {
        let builder = || {
            Client::builder()
                .timeout(Duration::from_secs(30))
                .user_agent(format!("vlc-rpc/{}", crate::version()))
        };
        Ok(Self {
            web: builder().build().map_err(reason)?,
            vlc: builder()
                .connect_timeout(Duration::from_millis(900))
                .no_proxy()
                .redirect(Policy::none())
                .build()
                .map_err(reason)?,
        })
    }
    pub async fn fetch(&self, args: &Value) -> Outcome {
        let url =
            reqwest::Url::parse(args[0].as_str().unwrap_or_default()).map_err(|_| "Bad URL")?;
        let local = url.host_str() == Some("localhost");
        if cfg!(feature = "e2e")
            && (!local
                || url.port()
                    != std::env::var("VLC_RPC_E2E_PORT")
                        .ok()
                        .and_then(|p| p.parse().ok()))
        {
            return Err("Network isolated".into());
        }
        let client = if local { &self.vlc } else { &self.web };
        let method = if args[1] == "POST" {
            Method::POST
        } else {
            Method::GET
        };
        let mut req = client.request(method, url);
        if let Some(headers) = args[2].as_object() {
            for (key, value) in headers {
                if let Some(v) = value.as_str() {
                    req = req.header(key, v)
                }
            }
        }
        if let Some(fields) = args[3].as_array() {
            let mut form = Form::new();
            for field in fields {
                let key = field[0].as_str().ok_or("Invalid form")?.to_owned();
                if let Some(text) = field[1].as_str() {
                    form = form.text(key, text.to_owned())
                } else {
                    let bytes = STANDARD
                        .decode(field[1]["data"].as_str().ok_or("Invalid image")?)
                        .map_err(|_| "Invalid image")?;
                    let part = Part::bytes(bytes)
                        .file_name(field[2].as_str().unwrap_or("cover.jpg").to_owned())
                        .mime_str(field[1]["type"].as_str().unwrap_or("image/jpeg"))
                        .map_err(reason)?;
                    form = form.part(key, part);
                }
            }
            req = req.multipart(form);
        } else if let Some(body) = args[3].as_str() {
            req = req.body(body.to_owned())
        }
        // On Windows a closed loopback port can retry SYNs longer than VLC's
        // status deadline. Distinguish connect failures from a slow HTTP reply.
        let mut response = req.send().await.map_err(|e| {
            if local && e.is_connect() {
                "ECONNREFUSED".into()
            } else {
                reason(e)
            }
        })?;
        let mime = response
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default()
            .to_owned();
        let mut data = json!({"status":response.status().as_u16(),"headers":{"content-type":mime,"content-length":response.content_length()}});
        let binary = mime.starts_with("image/") || mime.starts_with("application/octet-stream");
        let limit = if binary {
            8 * 1024 * 1024
        } else {
            32 * 1024 * 1024
        };
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(reason)? {
            if bytes.len() + chunk.len() > limit {
                return Err("Response too large".into());
            }
            bytes.extend_from_slice(&chunk);
        }
        if binary {
            data["binary"] = Value::String(STANDARD.encode(bytes))
        } else {
            match String::from_utf8(bytes) {
                Ok(text) => data["text"] = Value::String(text),
                Err(e) => data["binary"] = Value::String(STANDARD.encode(e.into_bytes())),
            }
        }
        Ok(data)
    }
}
