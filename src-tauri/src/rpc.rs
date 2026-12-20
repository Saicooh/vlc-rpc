use crate::{engine::Engine, Outcome};
use serde_json::{json, Value};
use std::{io, time::Duration};
use tauri::{AppHandle, Manager};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::windows::named_pipe::{ClientOptions, NamedPipeClient},
    sync::{mpsc, oneshot, Mutex},
    time::timeout,
};
use uuid::Uuid;

const LIMIT: usize = 1024 * 1024;
const DEADLINE: Duration = Duration::from_secs(6);
type Request = (Value, oneshot::Sender<Outcome>);
struct Connection {
    requests: mpsc::UnboundedSender<Request>,
    done: oneshot::Receiver<()>,
}
#[derive(Default)]
pub struct Discord(Mutex<Option<Connection>>);

fn open() -> io::Result<NamedPipeClient> {
    #[cfg(feature = "e2e")]
    {
        ClientOptions::new().open(std::env::var("VLC_RPC_E2E_PIPE").expect("missing test pipe"))
    }
    #[cfg(not(feature = "e2e"))]
    {
        for index in 0..10 {
            if let Ok(pipe) = ClientOptions::new().open(format!(r"\\.\pipe\discord-ipc-{index}")) {
                return Ok(pipe);
            }
        }
        Err(io::ErrorKind::NotFound.into())
    }
}
fn frame(op: u32, body: &Value) -> Vec<u8> {
    let mut buf = Vec::with_capacity(512);
    buf.extend(op.to_le_bytes());
    buf.extend([0; 4]);
    serde_json::to_writer(&mut buf, body).expect("writing JSON into a Vec cannot fail");
    let length = (buf.len() - 8) as u32;
    buf[4..8].copy_from_slice(&length.to_le_bytes());
    buf
}
async fn receive(pipe: &mut NamedPipeClient) -> io::Result<Value> {
    loop {
        let op = pipe.read_u32_le().await?;
        let len = pipe.read_u32_le().await? as usize;
        if len > LIMIT {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let mut bytes = vec![0; len];
        pipe.read_exact(&mut bytes).await?;
        let packet = serde_json::from_slice(&bytes)?;
        match op {
            1 => return Ok(packet),
            3 => pipe.write_all(&frame(4, &packet)).await?,
            4 => continue,
            _ => return Err(io::ErrorKind::ConnectionAborted.into()),
        }
    }
}

impl Discord {
    pub async fn call(&self, app: &AppHandle, op: &str, arg: Value) -> Outcome {
        let mut current = self.0.lock().await;
        if op == "activity" {
            let (tx, rx) = oneshot::channel();
            current
                .as_ref()
                .ok_or("Offline")?
                .requests
                .send((arg, tx))
                .map_err(|_| "Disconnected")?;
            return rx.await.map_err(|_| "Disconnected")?;
        }
        if let Some(connection) = current.take() {
            drop(connection.requests);
            let _ = connection.done.await;
        }
        if op == "disconnect" {
            return Ok(Value::Null);
        }
        let mut pipe = open().map_err(|_| "Discord offline")?;
        let ready = timeout(DEADLINE, async {
            pipe.write_all(&frame(0, &json!({"v":1,"client_id":arg})))
                .await?;
            receive(&mut pipe).await
        })
        .await
        .map_err(|_| "Handshake timeout")?
        .map_err(|_| "Handshake failed")?;
        if ready["evt"] != "READY" {
            return Err("Discord not ready".into());
        }
        let (requests, rx) = mpsc::unbounded_channel();
        let (finished, done) = oneshot::channel();
        let engine = app.state::<Engine>().inner().clone();
        tokio::spawn(async move {
            if serve(pipe, rx).await.is_err() {
                engine.event("disconnected", Value::Null)
            }
            let _ = finished.send(());
        });
        *current = Some(Connection { requests, done });
        Ok(Value::Null)
    }
}

// Idle reads also observe Discord exits. Never cancel a partial frame when a
// new activity arrives. Queue writes while the single reader owns the pipe.
fn next_frame(buffer: &mut Vec<u8>) -> io::Result<Option<(u32, Value)>> {
    if buffer.len() < 8 {
        return Ok(None);
    }
    let opcode = u32::from_le_bytes(buffer[..4].try_into().unwrap());
    let size = u32::from_le_bytes(buffer[4..8].try_into().unwrap()) as usize;
    if size > LIMIT {
        return Err(io::ErrorKind::InvalidData.into());
    }
    if buffer.len() < size + 8 {
        return Ok(None);
    }
    let msg = serde_json::from_slice(&buffer[8..8 + size])?;
    buffer.drain(..8 + size);
    Ok(Some((opcode, msg)))
}

async fn serve(
    mut pipe: NamedPipeClient,
    mut requests: mpsc::UnboundedReceiver<Request>,
) -> io::Result<()> {
    let mut buffer = Vec::new();
    let mut pending: Option<(String, oneshot::Sender<Outcome>)> = None;
    let mut deadline = tokio::time::Instant::now();
    loop {
        tokio::select! {
            request = requests.recv(), if pending.is_none() => {
                let Some((activity, reply)) = request else { return Ok(()) };
                let nonce = Uuid::new_v4().to_string();
                let mut body = json!({"cmd": "SET_ACTIVITY", "nonce": nonce, "args": {"pid": std::process::id()}});
                if !activity.is_null() {
                    body["args"]["activity"] = activity;
                }
                timeout(DEADLINE, pipe.write_all(&frame(1, &body))).await??;
                pending = Some((nonce, reply));
                deadline = tokio::time::Instant::now() + DEADLINE;
            }
            _ = tokio::time::sleep_until(deadline), if pending.is_some() => {
                return Err(io::ErrorKind::TimedOut.into());
            }
            read = pipe.read_buf(&mut buffer) => {
                if read? == 0 { return Err(io::ErrorKind::UnexpectedEof.into()) }
                while let Some((opcode, mut msg)) = next_frame(&mut buffer)? {
                    match opcode {
                        2 => return Err(io::ErrorKind::ConnectionAborted.into()),
                        3 => timeout(DEADLINE, pipe.write_all(&frame(4, &msg))).await??,
                        1 if pending.as_ref().is_some_and(|(nonce, _)| msg["nonce"] == *nonce) => {
                            let (_, reply) = pending.take().unwrap();
                            let result = if msg["evt"] == "ERROR" {
                                Err("Activity rejected".into())
                            } else {
                                Ok(msg.get_mut("data").map(Value::take).unwrap_or_default())
                            };
                            let _ = reply.send(result);
                        }
                        _ => {}
                    }
                }
            }
        }
    }
}

#[test]
fn decoder_handles_partial_and_coalesced_messages() {
    let first = frame(3, &json!({"ping":1}));
    let second = frame(1, &json!({"nonce":"42"}));
    let mut buf = first[..7].to_vec();
    assert!(next_frame(&mut buf).unwrap().is_none());
    buf.push(first[7]);
    assert!(next_frame(&mut buf).unwrap().is_none());
    buf.extend(&first[8..]);
    buf.extend(&second);
    assert_eq!(next_frame(&mut buf).unwrap(), Some((3, json!({"ping":1}))));
    assert_eq!(
        next_frame(&mut buf).unwrap(),
        Some((1, json!({"nonce":"42"})))
    );
    assert!(buf.is_empty());
    buf.extend([0xff; 8]);
    assert!(next_frame(&mut buf).is_err());
}

#[test]
fn frame_length_counts_utf8_bytes() {
    let packet = json!({"details":"Música 日本語"});
    let bytes = frame(1, &packet);
    assert_eq!(&bytes[..4], &1u32.to_le_bytes());
    assert_eq!(
        u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize,
        bytes.len() - 8
    );
    assert_eq!(
        serde_json::from_slice::<Value>(&bytes[8..]).unwrap(),
        packet
    );
}
