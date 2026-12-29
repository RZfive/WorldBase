//! MXC has no per-port host ingress policy. Bind the assigned loopback port
//! in the host and relay only inbound connections across the process pipes.
//! The sandbox cannot supply a host destination or initiate a connection.
use super::SharedLogBuffer;
use anyhow::{ensure, Context, Result};
use std::{collections::HashMap, env, path::Path, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
    process::{Child, ChildStdin, ChildStdout, Command},
    sync::{mpsc, oneshot, Mutex},
    task::{JoinHandle, JoinSet},
    time::timeout,
};

const ADAPTER: &str = include_str!("preview_bridge.cjs");
const OPEN: u8 = 1;
const DATA: u8 = 2;
const END: u8 = 3;
const CLOSE: u8 = 4;
const READY: u8 = 5;
const LOG: u8 = 6;
const MAX_FRAME: usize = 64 * 1024;
const MAX_CONNECTIONS: usize = 48;
const STALL: Duration = Duration::from_secs(10);

type Input = Arc<Mutex<Option<ChildStdin>>>;

/// Called before applying the project cwd/environment and sandbox. The
/// adapter is part of the command that MXC confines, never a host process.
pub(super) async fn prepare(node: &Path, command: &mut Command, port: u16) -> Result<TcpListener> {
    prepare_adapter(node, command, port, cfg!(target_os = "linux")).await
}

async fn prepare_adapter(
    node: &Path,
    command: &mut Command,
    port: u16,
    private_network: bool,
) -> Result<TcpListener> {
    let listener = TcpListener::bind(("127.0.0.1", port))
        .await
        .context("cannot reserve isolated preview port")?;
    let original = command.as_std();
    let args = std::iter::once(original.get_program())
        .chain(original.get_args())
        .map(|arg| arg.to_str().context("preview command must be Unicode"))
        .collect::<Result<Vec<_>>>()?;
    let mut wrapped = Command::new(node);
    wrapped
        .args(["-e", ADAPTER, "--"])
        .arg(serde_json::to_string(&args)?)
        .arg(if private_network { "tcp" } else { "pipe" });
    if env::var("WORLDBASE_RUNTIME_NODE_IS_ELECTRON").as_deref() == Ok("1") {
        wrapped.env("ELECTRON_RUN_AS_NODE", "1");
    }
    *command = wrapped;
    Ok(listener)
}

pub(super) struct Bridge {
    task: JoinHandle<()>,
    pub(super) ready: oneshot::Receiver<()>,
}

impl Drop for Bridge {
    fn drop(&mut self) {
        // Dropping the relay also drops its JoinSet, listener and both pipes.
        self.task.abort();
    }
}

impl Bridge {
    pub(super) fn is_finished(&self) -> bool {
        self.task.is_finished()
    }

    pub(super) fn start(
        listener: TcpListener,
        child: &mut Child,
        logs: SharedLogBuffer,
    ) -> Result<Self> {
        let stdin = child.stdin.take().context("missing preview input pipe")?;
        let stdout = child.stdout.take().context("missing preview output pipe")?;
        let (signal, ready) = oneshot::channel();
        let task = tokio::spawn(async move {
            if let Err(error) = relay(listener, stdin, stdout, signal, &logs).await {
                logs.lock()
                    .expect("runtime log lock poisoned")
                    .append("stderr", format!("isolated preview bridge ended: {error}"));
            }
        });
        Ok(Self { task, ready })
    }
}

async fn send(input: &Input, kind: u8, id: u32, bytes: &[u8]) -> Result<()> {
    let mut header = [0u8; 9];
    header[0] = kind;
    header[1..5].copy_from_slice(&id.to_be_bytes());
    header[5..].copy_from_slice(&(bytes.len() as u32).to_be_bytes());
    let mut slot = input.lock().await;
    let pipe = slot.as_mut().context("preview input closed")?;
    let result = timeout(STALL, async {
        pipe.write_all(&header).await?;
        pipe.write_all(bytes).await
    })
    .await;
    // A stalled or partially written frame invalidates the stream for every
    // peer. Close the pipe before another task can append a new header.
    if !matches!(result, Ok(Ok(()))) {
        slot.take();
    }
    result?.context("write isolated preview frame")
}

async fn frame(reader: &mut (impl AsyncRead + Unpin)) -> Result<(u8, u32, Vec<u8>)> {
    let kind = reader.read_u8().await?;
    let id = reader.read_u32().await?;
    let len = reader.read_u32().await? as usize;
    ensure!(len <= MAX_FRAME, "oversized preview frame");
    ensure!(
        matches!(
            (kind, id, len),
            (READY, 0, 0) | (LOG, 0, _) | (DATA, 1.., _) | (CLOSE, 1.., 0)
        ),
        "invalid preview frame"
    );
    let mut body = vec![0; len];
    reader.read_exact(&mut body).await?;
    Ok((kind, id, body))
}

async fn relay(
    listener: TcpListener,
    stdin: ChildStdin,
    stdout: ChildStdout,
    signal: oneshot::Sender<()>,
    logs: &SharedLogBuffer,
) -> Result<()> {
    let mut signal = Some(signal);
    let mut channels: HashMap<u32, mpsc::Sender<Vec<u8>>> = HashMap::new();
    let mut peers = JoinSet::new();
    let mut next = 0u32;
    let input = Arc::new(Mutex::new(Some(stdin)));
    let mut reader = BufReader::new(stdout);
    loop {
        tokio::select! {
            // fill_buf is cancellation safe. Once a header starts, finish it
            // before polling accept again to avoid losing partial frames.
            available = reader.fill_buf() => {
                if available?.is_empty() {return Ok(());}
                let (kind, id, body) = timeout(STALL, frame(&mut reader)).await??;
                match kind {
                    READY => {
                        let sender = signal.take().context("duplicate preview handshake")?;
                        let _ = sender.send(());
                    }
                    LOG => logs.lock().expect("runtime log lock poisoned")
                        .append("stdout", String::from_utf8_lossy(&body).into_owned()),
                    CLOSE => {channels.remove(&id);}
                    DATA => {
                        if let Some(peer) = channels.get(&id) {
                            if !matches!(timeout(STALL,peer.send(body)).await,Ok(Ok(()))) {
                                channels.remove(&id);
                            }
                        }
                    }
                    _ => unreachable!(),
                }
            }
            accepted = listener.accept(), if signal.is_none() && peers.len() < MAX_CONNECTIONS => {
                let (socket, _) = accepted?;
                next = next.checked_add(1).context("exhausted preview connection IDs")?;
                let id = next;
                let (tx, rx) = mpsc::channel(8);
                channels.insert(id, tx);
                let pipe = Arc::clone(&input);
                peers.spawn(async move {
                    let _ = forward(socket, &pipe, id, rx).await;
                    id
                });
            }
            Some(finished) = peers.join_next(), if !peers.is_empty() => {
                let id = finished?;
                channels.remove(&id);
                send(&input, CLOSE, id, &[]).await?;
            }
        }
    }
}

async fn forward(
    mut socket: TcpStream,
    input: &Input,
    id: u32,
    mut responses: mpsc::Receiver<Vec<u8>>,
) -> Result<()> {
    send(input, OPEN, id, &[]).await?;
    let mut buf = [0u8; 16 * 1024];
    let mut reading = true;
    loop {
        tokio::select! {
            received = socket.read(&mut buf), if reading => {
                let n = received?;
                reading = n != 0;
                send(input, if reading { DATA } else { END }, id, &buf[..n]).await?;
            }
            body = responses.recv() => {
                let Some(body) = body else {return Ok(())};
                timeout(STALL,socket.write_all(&body)).await??;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn rejects_host_open_requests_invalid_ids_and_oversized_frames() {
        for header in [
            [OPEN, 0, 0, 0, 1, 0, 0, 0, 0],
            [READY, 0, 0, 0, 2, 0, 0, 0, 0],
            [DATA, 0, 0, 0, 0, 0, 0, 0, 1],
            [DATA, 0, 0, 0, 1, 0, 1, 0, 1],
        ] {
            assert!(frame(&mut &header[..]).await.is_err());
        }
    }

    // macOS normally uses Seatbelt ingress directly. Emulate private TCP on
    // a separate port and the Windows named pipe with a private test socket.
    // On MXC targets exercise the real sandbox with a single assigned port.
    #[cfg(any(target_os = "macos", target_os = "linux", windows))]
    #[tokio::test]
    async fn private_preview_forwards_concurrent_binary_streams_and_closes_with_lease() {
        #[cfg(any(target_os = "macos", windows))]
        check_private_preview(false).await;
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        check_private_preview(true).await;
    }

    #[cfg(any(target_os = "macos", target_os = "linux", windows))]
    async fn check_private_preview(private_network: bool) {
        use crate::{loopback_client, RuntimeLogBuffer};
        use std::{process::Stdio, sync::Mutex};
        let Some(node) = crate::which("node") else {
            return;
        };
        let scratch = tempfile::tempdir().unwrap();
        let mut command = Command::new(&node);
        command.arg("-e").arg(r#"
          const server = require('node:http').createServer((req, res) => req.pipe(res));
          server.listen(Number(process.env.PORT), '127.0.0.1', () => console.log('private server ready'));
        "#);
        let listener = prepare_adapter(&node, &mut command, 0, private_network)
            .await
            .unwrap();
        let address = listener.local_addr().unwrap();
        assert_eq!(address.ip().to_string(), "127.0.0.1");
        let port = if cfg!(target_os = "macos") && private_network {
            crate::pick_free_port(None).unwrap()
        } else {
            address.port()
        };
        command
            .env_clear()
            .env("PORT", port.to_string())
            .env("TMPDIR", scratch.path())
            .current_dir(scratch.path());
        #[cfg(any(target_os = "linux", windows))]
        let _sandbox =
            crate::sandbox::confine(&mut command, scratch.path(), crate::Profile::Preview(port))
                .unwrap();
        #[cfg(unix)]
        command.process_group(0);
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let _tree = crate::sandbox::ProcessTree::new(child.id());
        let logs = Arc::new(Mutex::new(RuntimeLogBuffer::default()));
        let mut bridge = Bridge::start(listener, &mut child, logs.clone()).unwrap();
        timeout(crate::START_READY_TIMEOUT, &mut bridge.ready)
            .await
            .unwrap()
            .unwrap();
        let client = loopback_client(Duration::from_secs(5)).unwrap();
        let post = |byte| {
            let client = client.clone();
            async move {
                let body = vec![byte; 256 * 1024 + 7];
                let response = client
                    .post(format!("http://{address}/echo"))
                    .body(body.clone())
                    .send()
                    .await
                    .unwrap()
                    .bytes()
                    .await
                    .unwrap();
                assert_eq!(response, body);
            }
        };
        tokio::join!(post(0u8), post(255u8), post(123u8));
        assert!(logs
            .lock()
            .unwrap()
            .recent(4)
            .iter()
            .any(|e| e.text.contains("private server ready")));
        drop(bridge);
        timeout(Duration::from_secs(3), child.wait())
            .await
            .unwrap()
            .unwrap();
        assert!(TcpStream::connect(address).await.is_err());
    }
}
