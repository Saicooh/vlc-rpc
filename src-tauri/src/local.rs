//! Connect directly to loopback, without DNS or proxies. A server that supports
//! HTTP keep-alive can serve successive polls on the same socket.
use crate::network::Reply;
use http_body_util::{BodyExt, Empty, Limited};
use hyper::{body::Bytes, header, Request, Uri};
use hyper_util::{
    client::legacy::Client,
    rt::{TokioExecutor, TokioIo, TokioTimer},
};
use std::{
    future::Future,
    io,
    net::{Ipv4Addr, Ipv6Addr, SocketAddr},
    os::windows::io::AsRawSocket,
    pin::Pin,
    sync::{
        atomic::{AtomicU16, Ordering::Relaxed},
        Arc,
    },
    task::{Context, Poll},
    time::Duration,
};
use tokio::net::{TcpSocket, TcpStream};
use tower_service::Service;
use windows_sys::Win32::Networking::WinSock::{
    WSAIoctl, SIO_TCP_INITIAL_RTO, SOCKET, TCP_INITIAL_RTO_PARAMETERS,
};

/// Windows answers a closed loopback port by trying again for up to two seconds.
/// Nothing is lost on loopback, so the first refusal is already the answer.
fn refuse_at_once(socket: &TcpSocket) {
    let options = TCP_INITIAL_RTO_PARAMETERS {
        Rtt: u16::MAX,
        MaxSynRetransmissions: 254,
    };
    let mut returned = 0;
    // An older Windows may reject this. The connection then just fails slower.
    unsafe {
        WSAIoctl(
            socket.as_raw_socket() as SOCKET,
            SIO_TCP_INITIAL_RTO,
            (&raw const options).cast(),
            size_of::<TCP_INITIAL_RTO_PARAMETERS>() as u32,
            std::ptr::null_mut(),
            0,
            &mut returned,
            std::ptr::null_mut(),
            None,
        );
    }
}

async fn open(address: SocketAddr) -> io::Result<TcpStream> {
    let socket = if address.is_ipv6() {
        TcpSocket::new_v6()?
    } else {
        TcpSocket::new_v4()?
    };
    refuse_at_once(&socket);
    socket.connect(address).await
}

// Remember only the last IPv4-only port. If VLC restarts on the other
// address family, the first failed connection switches back immediately.
#[derive(Clone, Default)]
struct Loopback(Arc<AtomicU16>);

impl Service<Uri> for Loopback {
    type Response = TokioIo<TcpStream>;
    type Error = io::Error;
    type Future = Pin<Box<dyn Future<Output = io::Result<Self::Response>> + Send>>;

    fn poll_ready(&mut self, _: &mut Context<'_>) -> Poll<io::Result<()>> {
        Poll::Ready(Ok(()))
    }

    fn call(&mut self, uri: Uri) -> Self::Future {
        let port = uri.port_u16().unwrap_or(80);
        let ipv4_port = self.0.clone();
        Box::pin(async move {
            let v4 = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
            let v6 = SocketAddr::from((Ipv6Addr::LOCALHOST, port));
            let (first, second) = if ipv4_port.load(Relaxed) == port {
                (v4, v6)
            } else {
                (v6, v4)
            };
            let stream = match open(first).await {
                Ok(stream) => stream,
                Err(_) => {
                    let stream = open(second).await?;
                    ipv4_port.store(if second.is_ipv4() { port } else { 0 }, Relaxed);
                    stream
                }
            };
            Ok(TokioIo::new(stream))
        })
    }
}

pub struct Local(Client<Loopback, Empty<Bytes>>);

impl Default for Local {
    fn default() -> Self {
        Self(
            Client::builder(TokioExecutor::new())
                .pool_timer(TokioTimer::new())
                .pool_max_idle_per_host(1)
                .pool_idle_timeout(Duration::from_secs(30))
                .build(Loopback::default()),
        )
    }
}

impl Local {
    pub async fn get(
        &self,
        port: u16,
        target: &str,
        headers: &[(&str, &str)],
        limit: usize,
    ) -> Result<Reply, String> {
        let mut request = Request::get(format!("http://localhost:{port}{target}"));
        for (name, value) in headers {
            request = request.header(*name, *value);
        }
        let request = request
            .body(Empty::<Bytes>::new())
            .map_err(|_| "Invalid request")?;
        let response = self.0.request(request).await.map_err(|e| {
            if e.is_connect() {
                "ECONNREFUSED"
            } else {
                "HTTP request failed"
            }
        })?;
        let status = response.status().as_u16();
        let mime = response
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default()
            .to_owned();
        let limit = limit.min(crate::network::body_limit(&mime));
        let body = Limited::new(response.into_body(), limit)
            .collect()
            .await
            .map_err(|_| "Incomplete response")?
            .to_bytes();
        Ok(Reply {
            status,
            mime,
            length: Some(body.len() as u64),
            body,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };

    async fn serve(listener: TcpListener, reply: &'static [u8]) -> String {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut request = vec![0; 2048];
        let length = stream.read(&mut request).await.unwrap();
        stream.write_all(reply).await.unwrap();
        String::from_utf8_lossy(&request[..length]).into_owned()
    }

    #[tokio::test]
    async fn reads_replies_the_way_vlc_frames_them() {
        let client = Local::default();
        for (address, reply) in [
            ("[::1]:0", &b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 4\r\nConnection: close\r\n\r\n{}\r\n"[..]),
            ("127.0.0.1:0", &b"HTTP/1.0 200 OK\r\nContent-Type: text/plain\r\n\r\n{}\r\n"[..]),
            ("127.0.0.1:0", &b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nTransfer-Encoding: chunked\r\n\r\n4\r\n{}\r\n\r\n0\r\n\r\n"[..]),
        ] {
            let listener = TcpListener::bind(address).await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let headers = [("authorization", "Basic OmUyZQ==")];
            let (request, answer) = tokio::join!(
                serve(listener, reply),
                client.get(port, "/requests/status.json", &headers, 1024)
            );
            let answer = answer.unwrap();
            assert_eq!((answer.status, answer.mime.as_str()), (200, "text/plain"));
            assert_eq!(&answer.body[..], b"{}\r\n");
            let request = request.to_ascii_lowercase();
            assert!(request.starts_with("get /requests/status.json http/1.1\r\n"));
            assert!(request.contains("authorization: basic omuyzq==\r\n"));
            assert!(request.contains(&format!("host: localhost:{port}\r\n")));
        }
    }

    #[tokio::test]
    async fn reuses_an_open_socket_and_reconnects_after_close() {
        let client = Local::default();
        let listener = TcpListener::bind("[::1]:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let serve = async {
            let mut request = [0; 1024];
            for responses in [2, 1] {
                let (mut stream, _) = listener.accept().await.unwrap();
                for remaining in (0..responses).rev() {
                    let mut read = 0;
                    while !request[..read].ends_with(b"\r\n\r\n") {
                        let n = stream.read(&mut request[read..]).await.unwrap();
                        assert!(n > 0);
                        read += n;
                    }
                    let keep = if remaining > 0 { "keep-alive" } else { "close" };
                    let reply = format!("HTTP/1.1 200 OK\r\nContent-Length: 1\r\nConnection: {keep}\r\n\r\n{remaining}");
                    stream.write_all(reply.as_bytes()).await.unwrap();
                }
            }
        };
        let poll = async {
            for &expected in b"100" {
                let reply = client
                    .get(port, "/requests/status.json", &[], 1024)
                    .await
                    .unwrap();
                assert_eq!(reply.body.as_ref(), &[expected]);
            }
        };
        tokio::time::timeout(Duration::from_secs(3), async { tokio::join!(serve, poll) })
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn refuses_a_closed_port_and_an_oversized_reply() {
        let client = Local::default();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let reply = b"HTTP/1.1 200 OK\r\nContent-Length: 9\r\n\r\n123456789";
        let (_, answer) = tokio::join!(serve(listener, reply), client.get(port, "/", &[], 4));
        assert!(answer.is_err());
        let started = Instant::now();
        assert_eq!(
            client.get(port, "/", &[], 4).await.err().unwrap(),
            "ECONNREFUSED"
        );
        assert!(started.elapsed() < Duration::from_millis(400));
    }
}
