use crate::local::Local;
use base64::{engine::general_purpose::STANDARD, Engine};
use hyper::body::Bytes;
use reqwest::{
    multipart::{Form, Part},
    Client, Method,
};
use serde_json::Value;
use std::time::Duration;

const LIMIT: usize = 32 * 1024 * 1024;
const IMAGE_LIMIT: usize = 8 * 1024 * 1024;

fn is_binary(mime: &str) -> bool {
    mime.starts_with("image/") || mime.starts_with("application/octet-stream")
}

pub fn body_limit(mime: &str) -> usize {
    if is_binary(mime) {
        IMAGE_LIMIT
    } else {
        LIMIT
    }
}

pub struct Reply {
    pub status: u16,
    pub mime: String,
    pub length: Option<u64>,
    pub body: Bytes,
}

impl Reply {
    pub fn text(&self) -> Option<&str> {
        if is_binary(&self.mime) {
            None
        } else {
            std::str::from_utf8(&self.body).ok()
        }
    }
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

pub fn client() -> Result<Client, String> {
    Client::builder()
        .timeout(Duration::from_secs(30))
        .user_agent(format!("vlc-rpc/{}", crate::version()))
        .build()
        .map_err(reason)
}

fn multipart(fields: &[Value], images: Vec<Bytes>) -> Result<Form, String> {
    let mut images = images.into_iter();
    let mut form = Form::new();
    for field in fields {
        let key = field[0].as_str().ok_or("Invalid form")?.to_owned();
        if let Some(text) = field[1].as_str() {
            form = form.text(key, text.to_owned())
        } else {
            let bytes = images.next().ok_or("Missing image")?;
            let length = bytes.len() as u64;
            let part = Part::stream_with_length(bytes, length)
                .file_name(field[2].as_str().unwrap_or("cover.jpg").to_owned())
                .mime_str(field[1]["type"].as_str().unwrap_or("image/jpeg"))
                .map_err(reason)?;
            form = form.part(key, part);
        }
    }
    if images.len() != 0 {
        return Err("Unexpected image".into());
    }
    Ok(form)
}

pub async fn fetch(
    client: &Client,
    loopback: &Local,
    args: &Value,
    images: Vec<Bytes>,
) -> Result<Reply, String> {
    let url = reqwest::Url::parse(args[0].as_str().unwrap_or_default()).map_err(|_| "Bad URL")?;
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
    if local && url.scheme() == "http" && args[1] == "GET" {
        return fetch_local(loopback, &url, &args[2]).await;
    }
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
        req = req.multipart(multipart(fields, images)?);
    } else if let Some(body) = args[3].as_str() {
        req = req.body(body.to_owned())
    }
    let mut reply = req.send().await.map_err(reason)?;
    let mime = reply
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_owned();
    let length = reply.content_length();
    let limit = body_limit(&mime);
    if length.is_some_and(|size| size > limit as u64) {
        return Err("Response too large".into());
    }
    let mut bytes = Vec::with_capacity(length.unwrap_or_default().min(64 * 1024) as usize);
    while let Some(chunk) = reply.chunk().await.map_err(reason)? {
        if bytes.len() + chunk.len() > limit {
            return Err("Response too large".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(Reply {
        status: reply.status().as_u16(),
        mime,
        length,
        body: bytes.into(),
    })
}

async fn fetch_local(client: &Local, url: &reqwest::Url, headers: &Value) -> Result<Reply, String> {
    let mut fields: Vec<(&str, &str)> = headers
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(key, value)| Some((key.as_str(), value.as_str()?)))
        .collect();
    // Local artwork URLs can include credentials.
    let credentials = url.password().map(|password| {
        let decoded = percent_encoding::percent_decode_str(password).collect::<Vec<u8>>();
        format!("Basic {}", STANDARD.encode([b":", &decoded[..]].concat()))
    });
    if let Some(value) = &credentials {
        fields.push(("authorization", value));
    }
    let port = url.port_or_known_default().unwrap_or(80);
    let target = &url[url::Position::BeforePath..url::Position::AfterQuery];
    client.get(port, target, &fields, LIMIT).await
}

#[tokio::test]
async fn multipart_keeps_file_bytes_separate_from_text_and_checks_counts() {
    use http_body_util::BodyExt;
    use serde_json::json;

    let fields = [
        json!(["visibility", "private"]),
        json!(["file", {"type": "image/png"}, "cover.png"]),
    ];
    let image = Bytes::from_static(b"\x89PNG\x00\xff");
    assert!(multipart(&fields, vec![]).is_err());
    assert!(multipart(&fields[..1], vec![image.clone()]).is_err());
    let form = multipart(&fields, vec![image.clone()]).unwrap();
    let mut request = client()
        .unwrap()
        .post("http://localhost")
        .multipart(form)
        .build()
        .unwrap();
    let body = request
        .body_mut()
        .take()
        .unwrap()
        .collect()
        .await
        .unwrap()
        .to_bytes();
    assert!(body.windows(image.len()).any(|part| part == image.as_ref()));
    let text = String::from_utf8_lossy(&body);
    assert!(text.contains("name=\"visibility\"\r\n\r\nprivate"));
    assert!(text.contains("name=\"file\"; filename=\"cover.png\""));
    assert!(text.contains("image/png"));
}
