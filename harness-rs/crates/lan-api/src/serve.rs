//! The listener: one task that accepts connections, and one task per connection, until the
//! service is stopped.

use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::body::Body;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::{TokioIo, TokioTimer};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;
use tokio::task::{JoinHandle, JoinSet};
use tower_service::Service;

use crate::dispatch::{App, Bridges, Peer};

/// How long the service waits, when it is stopped, for the connections to let go.
const GRACE: Duration = Duration::from_secs(5);

/// How long a connection may take to bring in a request's head: Node's `headersTimeout`.
/// Node only looked every thirty seconds, so it closed between sixty and ninety; and it
/// sent a bare `408 Request Timeout` first, which this does not.
const HEADER_TIMEOUT: Duration = Duration::from_secs(60);

/// How many connections may be open at once.
///
/// The packaged app can run under a soft limit of 256 file descriptors (`launchctl limit
/// maxfiles`), and the harness has its own use for them: its files, the 19529 listener, a
/// socket for each project server and each LAN peer. Half of the limit is the most this
/// interface may take, which leaves the harness the other half. A browser keeps at most six
/// connections to one origin, so a page, or a few of them, never come near it. Without a
/// ceiling a client could open as many as the harness had descriptors, and every other
/// listener of the harness would then be the one refusing connections.
pub(crate) const MAX_CONNECTIONS: usize = 128;

/// How long the listener waits, at the least, between two lines about connections it
/// turned away. A client that keeps dialing would otherwise write the log full.
const CROWDED_EVERY: Duration = Duration::from_secs(10);

/// A listener that is running, and the means to stop it.
pub(crate) struct Server {
    /// The address that was bound.
    pub local: SocketAddr,
    app: Arc<App>,
    stop: watch::Sender<bool>,
    task: JoinHandle<()>,
}

/// Starts serving `app` on a listener that is already bound.
pub(crate) fn spawn(listener: TcpListener, local: SocketAddr, app: Arc<App>) -> Server {
    let (stop, stopped) = watch::channel(false);
    let task = tokio::spawn(serve(listener, app.clone(), stopped));
    Server {
        local,
        app,
        stop,
        task,
    }
}

impl Server {
    /// The service behind the listener. For tests alone, which look at how it is set.
    #[cfg(test)]
    pub(crate) fn app(&self) -> &Arc<App> {
        &self.app
    }

    /// Serves the requests that arrive for another host and harness from now on.
    pub(crate) fn replace_bridges(&self, bridges: Bridges) {
        self.app.replace_bridges(bridges);
    }

    /// Stops the listener and with it every connection. Requests being answered get a few
    /// seconds; after that they are cut off. When this returns the port is free.
    pub(crate) async fn shutdown(self) {
        let mut task = self.task;
        // Reaching this with the service already stopped is not an error.
        let _ = self.stop.send(true);
        if tokio::time::timeout(GRACE, &mut task).await.is_err() {
            task.abort();
            let _ = task.await;
        }
    }
}

async fn serve(listener: TcpListener, app: Arc<App>, mut stopped: watch::Receiver<bool>) {
    let mut connections = JoinSet::new();
    let mut turned_away = TurnedAway::default();
    loop {
        tokio::select! {
            _ = stopped.changed() => break,
            // A connection that ended is taken off the set as it ends, so that the length of
            // the set is how many connections are open, and not how many there ever were.
            Some(_ended) = connections.join_next(), if !connections.is_empty() => {}
            accepted = listener.accept() => match accepted {
                Ok((stream, _)) => {
                    if connections.len() >= MAX_CONNECTIONS {
                        // Taken off the kernel's queue and closed at once, unserved: a client
                        // that is cut off knows now, where one left in the queue would wait
                        // for a timeout of its own. Nothing is written first, as whatever
                        // said "too many connections" would be read as an answer to a request
                        // that was never seen.
                        drop(stream);
                        turned_away.note();
                    } else {
                        let _ = stream.set_nodelay(true);
                        connections.spawn(serve_connection(app.clone(), stream, stopped.clone()));
                    }
                }
                // A connection that could not be accepted says nothing about the next one.
                Err(error) => {
                    tracing::debug!(error = %error, "lan api: could not accept a connection");
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            }
        }
    }
    // Nothing more is accepted from here on, and the port is free as soon as this is dropped.
    drop(listener);
    // Each connection ends on its own once the request it is answering has its answer.
    // Aborting them instead (`shutdown`) would cut that request off.
    while connections.join_next().await.is_some() {}
}

/// The connections the listener turned away since it last said so, and when that was.
#[derive(Default)]
struct TurnedAway {
    since: usize,
    said: Option<Instant>,
}

impl TurnedAway {
    /// Notes a connection turned away, and says so at the first of them and then at most
    /// once every [`CROWDED_EVERY`], with how many there were since the last line.
    fn note(&mut self) {
        self.since += 1;
        if self.said.is_some_and(|at| at.elapsed() < CROWDED_EVERY) {
            return;
        }
        tracing::warn!(
            turned_away = self.since,
            open = MAX_CONNECTIONS,
            "lan api: the limit of open connections is reached; new connections are closed as they arrive"
        );
        self.said = Some(Instant::now());
        self.since = 0;
    }
}

async fn serve_connection(app: Arc<App>, stream: TcpStream, mut stopped: watch::Receiver<bool>) {
    let peer = stream
        .peer_addr()
        .map(|address| address.ip())
        .unwrap_or(IpAddr::V4(Ipv4Addr::UNSPECIFIED));
    let router = app.router();
    let service = service_fn(move |request| {
        let mut router = router.clone();
        async move {
            // Every request on this connection comes from the same peer. A router with no
            // state is always ready to take a request.
            let mut request = request.map(Body::new);
            request.extensions_mut().insert(Peer(peer));
            router.call(request).await
        }
    });

    let connection = http1::Builder::new()
        .keep_alive(true)
        .header_read_timeout(HEADER_TIMEOUT)
        .timer(TokioTimer::new())
        .serve_connection(TokioIo::new(stream), service);
    tokio::pin!(connection);

    tokio::select! {
        ended = connection.as_mut() => {
            // A client that goes away in the middle of a request is an ordinary way for a
            // connection to end; it is noted and nothing is done about it.
            if let Err(error) = ended {
                tracing::debug!(error = %error, "lan api: a connection ended with an error");
            }
        }
        _ = stopped.changed() => {
            // A request that is being answered still gets its answer; nothing new is read.
            connection.as_mut().graceful_shutdown();
            let _ = connection.await;
        }
    }
}
