//! Spawns and supervises the Node core sidecar.
//!
//! One dedicated thread runs the supervision state machine, driven by an mpsc channel of events
//! (child output readiness, child exit, restart/shutdown requests) with `recv_timeout` for timers,
//! so there is no polling except the cheap periodic re-checks in the "external"/"missing" states and
//! a `GET /health` every 30 s once core is ready (3 misses in a row = hung: restarted).
//!
//! Core stops cleanly: `POST /shutdown` with the local token, then up to 5 s to exit, then the job is
//! killed. A start that fails in a way restarting can't fix prints `JARVIS_CORE_FATAL <kind> <reason>`
//! (core/src/fatal.ts); after 3 identical ones in a row the supervisor stops in `Failed` and the
//! desktop shows the reason (with "Restore newest backup" for a damaged database, `stage_restore`).

use std::{
    collections::VecDeque,
    fs::{self, File, OpenOptions},
    io::{BufRead, BufReader, Read, Write},
    net::{SocketAddr, TcpStream},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        mpsc::{self, RecvTimeoutError},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::watch;

use crate::config::jarvis_data_dir;

pub const CORE_PORT: u16 = 7717;
const LOG_RING: usize = 500;
const LOG_FILE_MAX: u64 = 5 * 1024 * 1024;
const START_TIMEOUT: Duration = Duration::from_secs(45);
const HEALTHY_RESET: Duration = Duration::from_secs(60);
const BACKOFF_MAX: Duration = Duration::from_secs(30);
const MISSING_RECHECK: Duration = Duration::from_secs(10);
const EXTERNAL_RECHECK: Duration = Duration::from_secs(5);
/// Liveness check once core is ready; restarted after HEALTH_MISSES failures in a row.
const HEALTH_EVERY: Duration = Duration::from_secs(30);
const HEALTH_MISSES: u32 = 3;
/// How long a clean stop (`POST /shutdown`) may take before the job is killed.
const GRACEFUL_STOP: Duration = Duration::from_secs(5);
/// Identical fatal start failures in a row before the supervisor stops retrying.
const FATAL_REPEATS: u32 = 3;
/// A stopped "startup" failure (not a damaged or newer database) is tried again after this.
const FATAL_RETRY: Duration = Duration::from_secs(5 * 60);

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum CoreState {
    Starting,
    Ready,
    Crashed,
    Missing,
    External,
    /// Core can't start (the same fatal reason several times in a row): not retried until asked.
    Failed,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CoreStatus {
    pub state: CoreState,
    pub port: Option<u16>,
    pub message: Option<String>,
    pub restarts: u32,
    pub pid: Option<u32>,
    /// With `Failed`: the fatal kind core gave ("db-damaged", "db-newer", "startup").
    pub fatal: Option<String>,
}

/// `JARVIS_CORE_FATAL <kind> <reason>` from core's stdout.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Fatal {
    kind: String,
    reason: String,
}

fn parse_fatal(line: &str) -> Option<Fatal> {
    let rest = line.strip_prefix("JARVIS_CORE_FATAL ")?.trim();
    let (kind, reason) = rest.split_once(' ').unwrap_or((rest, ""));
    if kind.is_empty() {
        return None;
    }
    Some(Fatal { kind: kind.to_string(), reason: reason.trim().to_string() })
}

enum SupEvent {
    Ready { gen: u64, port: u16 },
    Exited { gen: u64, code: Option<i32>, fatal: Option<Fatal> },
    Restart,
    Shutdown(mpsc::Sender<()>),
}

/// What happened while waiting in an interruptible sleep.
enum Wake {
    Timeout,
    Restart,
    Shutdown(mpsc::Sender<()>),
}

pub struct CoreSupervisor {
    app: AppHandle,
    status: Mutex<CoreStatus>,
    logs: Mutex<VecDeque<String>>,
    log_file: Mutex<Option<LogFile>>,
    tx: Mutex<mpsc::Sender<SupEvent>>,
    port_tx: watch::Sender<Option<u16>>,
}

struct LogFile {
    file: File,
    size: u64,
}

impl CoreSupervisor {
    /// Creates the supervisor and starts its thread.
    pub fn start(app: AppHandle) -> Arc<Self> {
        let (tx, rx) = mpsc::channel();
        let (port_tx, _) = watch::channel(None);
        let sup = Arc::new(Self {
            app,
            status: Mutex::new(CoreStatus {
                state: CoreState::Starting,
                port: None,
                message: None,
                restarts: 0,
                pid: None,
                fatal: None,
            }),
            logs: Mutex::new(VecDeque::with_capacity(LOG_RING)),
            log_file: Mutex::new(open_log_file()),
            tx: Mutex::new(tx),
            port_tx,
        });
        let runner = sup.clone();
        let spawned = thread::Builder::new()
            .name("core-supervisor".into())
            .spawn(move || runner.run(rx));
        if let Err(e) = spawned {
            log::error!("failed to start core supervisor thread: {e}");
            sup.set_status(CoreState::Crashed, None, Some(format!("supervisor thread failed: {e}")), None);
        }
        sup
    }

    pub fn status(&self) -> CoreStatus {
        self.status.lock().map(|s| s.clone()).unwrap_or(CoreStatus {
            state: CoreState::Crashed,
            port: None,
            message: Some("status lock poisoned".into()),
            restarts: 0,
            pid: None,
            fatal: None,
        })
    }

    /// Watch channel carrying the port to use for the audio sockets (Some when ready/external).
    pub fn port_watch(&self) -> watch::Receiver<Option<u16>> {
        self.port_tx.subscribe()
    }

    pub fn logs(&self) -> Vec<String> {
        self.logs.lock().map(|l| l.iter().cloned().collect()).unwrap_or_default()
    }

    pub fn restart(&self) {
        self.send(SupEvent::Restart);
    }

    /// Stops the child (cleanly if it answers, else killed) and stops supervising. Blocks for at most ~8 s.
    pub fn shutdown(&self) {
        let (ack_tx, ack_rx) = mpsc::channel();
        self.send(SupEvent::Shutdown(ack_tx));
        let _ = ack_rx.recv_timeout(GRACEFUL_STOP + Duration::from_secs(3));
    }

    fn send(&self, ev: SupEvent) {
        if let Ok(tx) = self.tx.lock() {
            let _ = tx.send(ev);
        }
    }

    fn sender(&self) -> Option<mpsc::Sender<SupEvent>> {
        self.tx.lock().ok().map(|t| t.clone())
    }

    fn set_status(&self, state: CoreState, port: Option<u16>, message: Option<String>, pid: Option<u32>) {
        self.set_status_fatal(state, port, message, pid, None);
    }

    fn set_status_fatal(&self, state: CoreState, port: Option<u16>, message: Option<String>, pid: Option<u32>, fatal: Option<String>) {
        let snapshot = {
            let Ok(mut s) = self.status.lock() else { return };
            let next = CoreStatus {
                state,
                port,
                message,
                restarts: s.restarts,
                pid,
                fatal,
            };
            if *s == next {
                return;
            }
            *s = next;
            s.clone()
        };
        let ws_port = match snapshot.state {
            CoreState::Ready | CoreState::External => snapshot.port,
            _ => None,
        };
        self.port_tx.send_if_modified(|p| {
            if *p != ws_port {
                *p = ws_port;
                true
            } else {
                false
            }
        });
        log::info!(
            "core status: {:?} port={:?} pid={:?} msg={:?}",
            snapshot.state,
            snapshot.port,
            snapshot.pid,
            snapshot.message
        );
        if let Err(e) = self.app.emit("core-status", &snapshot) {
            log::warn!("emit core-status failed: {e}");
        }
        // Posted, not run here: menu changes go through the main thread, which may be blocked in
        // `shutdown()` waiting on this thread.
        let app = self.app.clone();
        let _ = self
            .app
            .run_on_main_thread(move || crate::tray::set_core_status(&app, &snapshot));
    }

    fn bump_restarts(&self) {
        if let Ok(mut s) = self.status.lock() {
            s.restarts = s.restarts.saturating_add(1);
        }
    }

    /// Appends a line to the ring buffer and, unless core.log already has it (core's JSON log lines),
    /// to the supervisor log file, which moves to `.1` at 5 MB.
    pub fn push_line(&self, stream: &str, line: &str) {
        let entry = format!("{} [{stream}] {line}", timestamp());
        if keep_in_file(stream, line) {
            if let Ok(mut file) = self.log_file.lock() {
                if file.as_ref().is_some_and(|lf| lf.size > LOG_FILE_MAX) {
                    *file = rotate_log_file();
                }
                if let Some(lf) = file.as_mut() {
                    let bytes = entry.len() as u64 + 2;
                    if writeln!(lf.file, "{entry}\r").is_ok() {
                        lf.size += bytes;
                    }
                }
            }
        }
        if let Ok(mut logs) = self.logs.lock() {
            if logs.len() >= LOG_RING {
                logs.pop_front();
            }
            logs.push_back(entry);
        }
    }

    // ───────────────────────────── supervision loop ─────────────────────────────

    fn run(self: Arc<Self>, rx: mpsc::Receiver<SupEvent>) {
        let mut backoff = Duration::from_secs(1);
        let mut gen: u64 = 0;
        let mut fatals = FatalRun::default();
        loop {
            // 0) The same fatal failure several times in a row: stop and say why until asked again.
            if let Some(f) = fatals.stuck().cloned() {
                let msg = if f.reason.is_empty() { "Argus can't start.".to_string() } else { f.reason.clone() };
                let retry = fatal_retry_after(&f.kind);
                let when = match retry {
                    Some(d) => format!("trying again in {} min", d.as_secs() / 60),
                    None => "not retrying until asked".to_string(),
                };
                self.push_line("sup", &format!("core can't start ({}), {FATAL_REPEATS} times in a row; {when}", f.kind));
                self.set_status_fatal(CoreState::Failed, None, Some(msg), None, Some(f.kind.clone()));
                match wait(&rx, retry.unwrap_or(Duration::from_secs(3600 * 24 * 365))) {
                    Wake::Shutdown(ack) => {
                        let _ = ack.send(());
                        return;
                    }
                    Wake::Restart | Wake::Timeout => {
                        fatals = FatalRun::default();
                        backoff = Duration::from_secs(1);
                        continue;
                    }
                }
            }

            // 1) Something already serving on the core port (UI dev mock, manually-run core)?
            if probe_health(CORE_PORT) {
                self.push_line("sup", &format!("core already answering on 127.0.0.1:{CORE_PORT}; not spawning"));
                self.set_status(
                    CoreState::External,
                    Some(CORE_PORT),
                    Some(format!("Using a core already running on port {CORE_PORT}")),
                    None,
                );
                let mut misses = 0;
                loop {
                    match wait(&rx, EXTERNAL_RECHECK) {
                        Wake::Shutdown(ack) => {
                            let _ = ack.send(());
                            return;
                        }
                        Wake::Restart => break,
                        Wake::Timeout => {
                            if probe_health(CORE_PORT) {
                                misses = 0;
                            } else {
                                misses += 1;
                                if misses >= 2 {
                                    self.push_line("sup", "external core went away");
                                    break;
                                }
                            }
                        }
                    }
                }
                continue;
            }

            // 2) Resolve what to run.
            let spec = match self.resolve_spec() {
                Ok(spec) => spec,
                Err(msg) => {
                    self.set_status(CoreState::Missing, None, Some(msg), None);
                    match wait(&rx, MISSING_RECHECK) {
                        Wake::Shutdown(ack) => {
                            let _ = ack.send(());
                            return;
                        }
                        Wake::Restart | Wake::Timeout => continue,
                    }
                }
            };

            // 3) Spawn, unless the app started quitting meanwhile (the health probe can take a second).
            if let Some(ack) = pending_shutdown(&rx) {
                let _ = ack.send(());
                return;
            }
            gen += 1;
            let mut child = match self.spawn(&spec, gen) {
                Ok(child) => child,
                Err(SpawnError::NotFound(msg)) => {
                    self.set_status(CoreState::Missing, None, Some(msg), None);
                    match wait(&rx, MISSING_RECHECK) {
                        Wake::Shutdown(ack) => {
                            let _ = ack.send(());
                            return;
                        }
                        Wake::Restart | Wake::Timeout => continue,
                    }
                }
                Err(SpawnError::Other(msg)) => {
                    self.bump_restarts();
                    self.set_status(CoreState::Crashed, None, Some(msg), None);
                    match wait(&rx, backoff) {
                        Wake::Shutdown(ack) => {
                            let _ = ack.send(());
                            return;
                        }
                        Wake::Restart => backoff = Duration::from_secs(1),
                        Wake::Timeout => backoff = (backoff * 2).min(BACKOFF_MAX),
                    }
                    continue;
                }
            };
            let pid = child.pid;
            self.set_status(CoreState::Starting, None, Some("This usually takes a few seconds.".into()), Some(pid));

            // 4) Wait for ready / exit / commands; once ready, a health check every 30 s.
            let started = Instant::now();
            let mut ready_at: Option<Instant> = None;
            let mut ready_port: Option<u16> = None;
            let mut misses: u32 = 0;
            let exit_msg: String;
            loop {
                let ev = if ready_at.is_some() {
                    rx.recv_timeout(HEALTH_EVERY)
                } else {
                    let left = START_TIMEOUT.saturating_sub(started.elapsed());
                    rx.recv_timeout(left)
                };
                match ev {
                    Ok(SupEvent::Ready { gen: g, port }) if g == gen => {
                        ready_at = Some(Instant::now());
                        ready_port = Some(port);
                        fatals = FatalRun::default();
                        self.set_status(CoreState::Ready, Some(port), None, Some(pid));
                    }
                    Ok(SupEvent::Ready { .. }) => {}
                    Ok(SupEvent::Exited { gen: g, code, fatal }) if g == gen => {
                        child.exited = true;
                        exit_msg = match (&fatal, code) {
                            (Some(f), _) if !f.reason.is_empty() => format!("Core can't start: {}", f.reason),
                            (_, Some(c)) => format!("Core exited with code {c}"),
                            (_, None) => "Core exited".to_string(),
                        };
                        fatals.record(fatal);
                        break;
                    }
                    Ok(SupEvent::Exited { .. }) => {}
                    Ok(SupEvent::Restart) => {
                        self.push_line("sup", "restart requested");
                        if child.stop_and_wait(&self, &rx, gen, ready_port).finish() {
                            return;
                        }
                        backoff = Duration::from_secs(1);
                        fatals = FatalRun::default();
                        self.bump_restarts();
                        exit_msg = String::new();
                        break;
                    }
                    Ok(SupEvent::Shutdown(ack)) => {
                        self.push_line("sup", "shutting down core");
                        child.stop_and_wait(&self, &rx, gen, ready_port).finish();
                        let _ = ack.send(());
                        return;
                    }
                    Err(RecvTimeoutError::Timeout) if ready_at.is_some() => {
                        let port = ready_port.unwrap_or(CORE_PORT);
                        if probe_health_within(port, Duration::from_secs(3)) {
                            misses = 0;
                            continue;
                        }
                        misses += 1;
                        self.push_line("sup", &format!("core didn't answer its health check ({misses} of {HEALTH_MISSES})"));
                        if misses < HEALTH_MISSES {
                            continue;
                        }
                        self.push_line("sup", "core stopped answering; restarting it");
                        if child.kill_and_wait(&rx, gen).finish() {
                            return;
                        }
                        exit_msg = "Core stopped answering".to_string();
                        break;
                    }
                    Err(RecvTimeoutError::Timeout) => {
                        self.push_line("sup", "core did not become ready within 45 s; killing it");
                        if child.kill_and_wait(&rx, gen).finish() {
                            return;
                        }
                        exit_msg = "Core did not become ready in time".to_string();
                        break;
                    }
                    Err(RecvTimeoutError::Disconnected) => {
                        child.stop_and_wait(&self, &rx, gen, ready_port).finish();
                        return;
                    }
                }
            }
            drop(child);
            if exit_msg.is_empty() {
                // Explicit restart: go again immediately.
                continue;
            }

            // 5) Crashed → backoff and retry (step 0 stops a repeated fatal failure).
            if ready_at.is_some_and(|t| t.elapsed() >= HEALTHY_RESET) {
                backoff = Duration::from_secs(1);
            }
            self.bump_restarts();
            if fatals.stuck().is_some() {
                continue;
            }
            let msg = format!("{exit_msg}; restarting in {} s", backoff.as_secs());
            self.push_line("sup", &msg);
            self.set_status(CoreState::Crashed, None, Some(msg), None);
            match wait(&rx, backoff) {
                Wake::Shutdown(ack) => {
                    let _ = ack.send(());
                    return;
                }
                Wake::Restart => backoff = Duration::from_secs(1),
                Wake::Timeout => backoff = (backoff * 2).min(BACKOFF_MAX),
            }
        }
    }

    fn resolve_spec(&self) -> Result<CoreSpec, String> {
        let pid = std::process::id().to_string();
        if cfg!(debug_assertions) {
            let repo = Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join("..");
            let repo = repo.canonicalize().unwrap_or(repo);
            // JARVIS_CORE_SCRIPT lets a developer point the dev build at another core entry point.
            let script = std::env::var_os("JARVIS_CORE_SCRIPT")
                .map(PathBuf::from)
                .unwrap_or_else(|| repo.join("core").join("dist").join("core.mjs"));
            if !script.is_file() {
                return Err(format!(
                    "Core not built: {} is missing. Run `npm --prefix core run build` (or start core / the UI mock manually).",
                    strip_verbatim(&script)
                ));
            }
            Ok(CoreSpec {
                program: PathBuf::from("node"),
                args: vec![strip_verbatim(&script), "--dev".into(), "--parent-pid".into(), pid],
                cwd: repo.join("core"),
            })
        } else {
            let dir = packaged_core_dir(&self.app)
                .ok_or_else(|| "Part of Argus is missing from its install folder. Reinstall Argus to put it back.".to_string())?;
            let node = dir.join("node.exe");
            let script = dir.join("core.mjs");
            if !node.is_file() {
                return Err(format!("Bundled Node runtime missing: {}", strip_verbatim(&node)));
            }
            if !script.is_file() {
                return Err(format!("Bundled core missing: {}", strip_verbatim(&script)));
            }
            Ok(CoreSpec {
                program: node,
                args: vec![strip_verbatim(&script), "--parent-pid".into(), pid],
                cwd: dir,
            })
        }
    }

    fn spawn(self: &Arc<Self>, spec: &CoreSpec, gen: u64) -> Result<RunningChild, SpawnError> {
        let mut cmd = Command::new(&spec.program);
        cmd.args(&spec.args)
            .current_dir(&spec.cwd)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        self.push_line(
            "sup",
            &format!("spawning {} {}", spec.program.display(), spec.args.join(" ")),
        );
        let mut child = cmd.spawn().map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                SpawnError::NotFound(format!(
                    "Could not start core: `{}` not found{}",
                    spec.program.display(),
                    if cfg!(debug_assertions) { " (is Node on PATH?)" } else { "" }
                ))
            } else {
                SpawnError::Other(format!("Could not start core: {e}"))
            }
        })?;
        let pid = child.id();

        #[cfg(windows)]
        let job = match win::JobObject::for_child(&child) {
            Ok(job) => Some(job),
            Err(e) => {
                log::warn!("could not assign core to a job object: {e}");
                None
            }
        };
        #[cfg(windows)]
        let killer = {
            use std::os::windows::io::AsHandle;
            child.as_handle().try_clone_to_owned().ok()
        };

        let tx = self.sender().ok_or_else(|| SpawnError::Other("supervisor channel closed".into()))?;
        // The fatal line (if any) is read before the exit is reported: the waiter waits briefly for stdout's end.
        let fatal: Arc<Mutex<Option<Fatal>>> = Arc::new(Mutex::new(None));
        let (out_done_tx, out_done_rx) = mpsc::channel::<()>();
        if let Some(out) = child.stdout.take() {
            let sup = self.clone();
            let tx = tx.clone();
            let fatal = fatal.clone();
            let _ = thread::Builder::new()
                .name("core-stdout".into())
                .spawn(move || {
                    read_lines(out, |line| {
                        if let Some(rest) = line.strip_prefix("JARVIS_CORE_READY") {
                            if let Ok(port) = rest.trim().parse::<u16>() {
                                let _ = tx.send(SupEvent::Ready { gen, port });
                            }
                        }
                        if let Some(f) = parse_fatal(line) {
                            if let Ok(mut slot) = fatal.lock() {
                                *slot = Some(f);
                            }
                        }
                        sup.push_line("out", line);
                    });
                    let _ = out_done_tx.send(());
                });
        }
        if let Some(err) = child.stderr.take() {
            let sup = self.clone();
            let _ = thread::Builder::new()
                .name("core-stderr".into())
                .spawn(move || read_lines(err, |line| sup.push_line("err", line)));
        }
        let waiter_tx = tx;
        let _ = thread::Builder::new()
            .name("core-wait".into())
            .spawn(move || {
                let mut child: Child = child;
                let code = child.wait().ok().and_then(|s| s.code());
                let _ = out_done_rx.recv_timeout(Duration::from_secs(1));
                let fatal = fatal.lock().ok().and_then(|f| f.clone());
                let _ = waiter_tx.send(SupEvent::Exited { gen, code, fatal });
            });

        Ok(RunningChild {
            pid,
            #[cfg(windows)]
            job,
            #[cfg(windows)]
            killer,
            exited: false,
        })
    }
}

struct CoreSpec {
    program: PathBuf,
    args: Vec<String>,
    cwd: PathBuf,
}

enum SpawnError {
    NotFound(String),
    Other(String),
}

struct RunningChild {
    pid: u32,
    #[cfg(windows)]
    job: Option<win::JobObject>,
    #[cfg(windows)]
    killer: Option<std::os::windows::io::OwnedHandle>,
    exited: bool,
}

impl RunningChild {
    fn kill(&self) {
        #[cfg(windows)]
        {
            if let Some(job) = &self.job {
                job.terminate();
            }
            if let Some(h) = &self.killer {
                win::terminate_process(h);
            }
        }
        #[cfg(not(windows))]
        {
            let _ = Command::new("kill").arg("-9").arg(self.pid.to_string()).status();
        }
    }

    /// Asks core to stop (`POST /shutdown` on `port` with the local token) and waits up to 5 s for it to
    /// exit; kills it if it doesn't answer or doesn't go. Shutdowns that arrive meanwhile are held as in
    /// `kill_and_wait`.
    #[must_use]
    fn stop_and_wait(&mut self, sup: &CoreSupervisor, rx: &mpsc::Receiver<SupEvent>, gen: u64, port: Option<u16>) -> Killed {
        let mut held = Killed::default();
        if self.exited {
            return held;
        }
        if let Some(port) = port {
            if request_shutdown(port) {
                let deadline = Instant::now() + GRACEFUL_STOP;
                while let Some(left) = deadline.checked_duration_since(Instant::now()) {
                    match rx.recv_timeout(left) {
                        Ok(SupEvent::Exited { gen: g, .. }) if g == gen => {
                            self.exited = true;
                            sup.push_line("sup", "core stopped cleanly");
                            return held;
                        }
                        Ok(SupEvent::Shutdown(ack)) => held.shutdown.push(ack),
                        Ok(_) => {}
                        Err(RecvTimeoutError::Timeout) => break,
                        Err(RecvTimeoutError::Disconnected) => {
                            held.disconnected = true;
                            break;
                        }
                    }
                }
                sup.push_line("sup", "core didn't stop within 5 s; ending it");
            } else {
                sup.push_line("sup", "core didn't take the stop request; ending it");
            }
        }
        let mut killed = self.kill_and_wait(rx, gen);
        killed.shutdown.append(&mut held.shutdown);
        killed.disconnected |= held.disconnected;
        killed
    }

    /// Kills the child and waits up to 2 s for its exit event. A shutdown that arrives meanwhile is
    /// held and returned (acknowledged once the kill is done, by `Killed::finish`), so the caller stops
    /// instead of spawning a new core while the app exits. Other events are discarded.
    #[must_use]
    fn kill_and_wait(&mut self, rx: &mpsc::Receiver<SupEvent>, gen: u64) -> Killed {
        let mut killed = Killed::default();
        if self.exited {
            return killed;
        }
        self.kill();
        let deadline = Instant::now() + Duration::from_secs(2);
        while let Some(left) = deadline.checked_duration_since(Instant::now()) {
            match rx.recv_timeout(left) {
                Ok(SupEvent::Exited { gen: g, .. }) if g == gen => {
                    self.exited = true;
                    return killed;
                }
                Ok(SupEvent::Shutdown(ack)) => killed.shutdown.push(ack),
                Ok(_) => {}
                Err(RecvTimeoutError::Timeout) => return killed,
                Err(RecvTimeoutError::Disconnected) => {
                    killed.disconnected = true;
                    return killed;
                }
            }
        }
        killed
    }
}

/// What arrived while a child was being killed.
#[derive(Default)]
struct Killed {
    shutdown: Vec<mpsc::Sender<()>>,
    disconnected: bool,
}

impl Killed {
    /// Acknowledges any shutdown requests; true when the supervisor must stop.
    fn finish(self) -> bool {
        let stop = self.disconnected || !self.shutdown.is_empty();
        for ack in self.shutdown {
            let _ = ack.send(());
        }
        stop
    }
}

/// Drains queued events without blocking; returns a shutdown request if one is waiting. Anything else
/// queued is stale (old child) or moot (a restart, when about to spawn anyway).
fn pending_shutdown(rx: &mpsc::Receiver<SupEvent>) -> Option<mpsc::Sender<()>> {
    loop {
        match rx.try_recv() {
            Ok(SupEvent::Shutdown(ack)) => return Some(ack),
            Ok(_) => {}
            Err(mpsc::TryRecvError::Empty) => return None,
            Err(mpsc::TryRecvError::Disconnected) => return Some(mpsc::channel().0),
        }
    }
}

fn wait(rx: &mpsc::Receiver<SupEvent>, dur: Duration) -> Wake {
    let deadline = Instant::now() + dur;
    loop {
        let Some(left) = deadline.checked_duration_since(Instant::now()) else {
            return Wake::Timeout;
        };
        match rx.recv_timeout(left) {
            Ok(SupEvent::Restart) => return Wake::Restart,
            Ok(SupEvent::Shutdown(ack)) => return Wake::Shutdown(ack),
            Ok(_) => {} // stale events from a previous child
            Err(RecvTimeoutError::Timeout) => return Wake::Timeout,
            Err(RecvTimeoutError::Disconnected) => {
                let (tx, _) = mpsc::channel();
                return Wake::Shutdown(tx);
            }
        }
    }
}

fn read_lines<R: Read>(stream: R, mut on_line: impl FnMut(&str)) {
    let mut reader = BufReader::new(stream);
    let mut buf = Vec::with_capacity(512);
    loop {
        buf.clear();
        match reader.read_until(b'\n', &mut buf) {
            Ok(0) | Err(_) => return,
            Ok(_) => {
                let text = String::from_utf8_lossy(&buf);
                let line = text.trim_end_matches(['\r', '\n']);
                if !line.is_empty() {
                    on_line(line);
                }
            }
        }
    }
}

/// How long `Failed` waits before trying by itself. A damaged or newer database can't fix itself (None:
/// only when asked); any other start failure ("startup": a file held by another program, a port Windows
/// reserved, ...) may clear up, so it is tried again now and then rather than never.
fn fatal_retry_after(kind: &str) -> Option<Duration> {
    match kind {
        "db-damaged" | "db-newer" => None,
        _ => Some(FATAL_RETRY),
    }
}

/// Consecutive fatal start failures with the same kind and reason.
#[derive(Default)]
struct FatalRun {
    last: Option<Fatal>,
    count: u32,
}

impl FatalRun {
    /// One more exit: a fatal one extends the run when it matches the last, anything else ends it.
    fn record(&mut self, fatal: Option<Fatal>) {
        match fatal {
            Some(f) if self.last.as_ref() == Some(&f) => self.count += 1,
            Some(f) => {
                self.last = Some(f);
                self.count = 1;
            }
            None => *self = FatalRun::default(),
        }
    }

    fn stuck(&self) -> Option<&Fatal> {
        self.last.as_ref().filter(|_| self.count >= FATAL_REPEATS)
    }
}

/// What goes into core-supervisor.log: the supervisor's own lines and core output that isn't one of
/// its JSON log lines (core.log has those already): early crashes, the READY/FATAL lines.
fn keep_in_file(stream: &str, line: &str) -> bool {
    stream == "sup" || !line.trim_start().starts_with('{')
}

/// `POST /shutdown` with the local token on 127.0.0.1:`port`; true when core accepted it.
fn request_shutdown(port: u16) -> bool {
    let Ok(token) = crate::config::read_local_token() else { return false };
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(500)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(500)));
    let req = format!(
        "POST /shutdown HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut buf = Vec::with_capacity(256);
    let _ = stream.take(4096).read_to_end(&mut buf);
    let text = String::from_utf8_lossy(&buf);
    text.lines().next().is_some_and(|l| l.starts_with("HTTP/") && l.split_whitespace().nth(1) == Some("202"))
}

/// Quick `GET /health` probe on 127.0.0.1:`port` (≈1 s worst case).
pub fn probe_health(port: u16) -> bool {
    probe_health_within(port, Duration::from_millis(800))
}

/// `GET /health`, allowing `read` for the answer (the liveness check is more patient than discovery).
fn probe_health_within(port: u16, read: Duration) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(300)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(read));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(300)));
    let req = format!("GET /health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut buf = Vec::with_capacity(1024);
    let _ = stream.take(8192).read_to_end(&mut buf);
    let text = String::from_utf8_lossy(&buf);
    let status_ok = text
        .lines()
        .next()
        .is_some_and(|l| l.starts_with("HTTP/") && l.split_whitespace().nth(1) == Some("200"));
    status_ok && text.contains("\"ok\"")
}

/// Where the bundler puts `resources/core/**` (normally `<resource_dir>/resources/core`).
pub fn packaged_core_dir(app: &AppHandle) -> Option<PathBuf> {
    let res = app.path().resource_dir().ok()?;
    [res.join("resources").join("core"), res.join("core")]
        .into_iter()
        .find(|d| d.join("core.mjs").is_file())
}

fn strip_verbatim(p: &Path) -> String {
    let s = p.display().to_string();
    s.strip_prefix(r"\\?\").map(str::to_string).unwrap_or(s)
}

fn log_path() -> Option<PathBuf> {
    let dir = jarvis_data_dir().join("logs");
    fs::create_dir_all(&dir).ok()?;
    Some(dir.join("core-supervisor.log"))
}

fn open_log_file() -> Option<LogFile> {
    let path = log_path()?;
    if fs::metadata(&path).is_ok_and(|m| m.len() > LOG_FILE_MAX) {
        return rotate_log_file();
    }
    let file = OpenOptions::new().create(true).append(true).open(&path).ok()?;
    let size = file.metadata().map(|m| m.len()).unwrap_or(0);
    Some(LogFile { file, size })
}

/// core-supervisor.log → core-supervisor.log.1 (replacing the older one), then a fresh file.
fn rotate_log_file() -> Option<LogFile> {
    let path = log_path()?;
    rotate_file(&path);
    let file = OpenOptions::new().create(true).append(true).open(&path).ok()?;
    Some(LogFile { file, size: 0 })
}

fn rotate_file(path: &Path) {
    let mut old = path.as_os_str().to_owned();
    old.push(".1");
    let _ = fs::remove_file(&old);
    if fs::rename(path, &old).is_err() {
        // Still held by someone: keep going in place rather than losing the log.
        if let Ok(f) = OpenOptions::new().write(true).open(path) {
            let _ = f.set_len(0);
        }
    }
}

// ───────────────────────────── restore without core ─────────────────────────────

/// A backup in `<data dir>\backups` (newest first in `list_backups`), for restoring while core can't start.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BackupFile {
    pub name: String,
    pub bytes: u64,
}

/// `jarvis-YYYYMMDD-HHMMSS-<kind>.db` (backup.ts NAME_RE) → its sortable stamp.
fn backup_stamp(name: &str) -> Option<String> {
    let rest = name.strip_prefix("jarvis-")?.strip_suffix(".db")?;
    let (stamp, kind) = rest.split_at_checked(15)?;
    let digits = stamp.bytes().enumerate().all(|(i, b)| if i == 8 { b == b'-' } else { b.is_ascii_digit() });
    let kind_ok = matches!(kind, "-daily" | "-manual" | "-before-update" | "-before-restore");
    (digits && kind_ok).then(|| stamp.to_string())
}

pub fn list_backups(data_dir: &Path) -> Vec<BackupFile> {
    let Ok(rd) = fs::read_dir(data_dir.join("backups")) else { return Vec::new() };
    let mut out: Vec<(String, BackupFile)> = rd
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().to_string();
            let stamp = backup_stamp(&name)?;
            let meta = e.metadata().ok().filter(|m| m.is_file() && m.len() > 0)?;
            Some((stamp, BackupFile { name, bytes: meta.len() }))
        })
        .collect();
    out.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.name.cmp(&a.1.name)));
    out.into_iter().map(|(_, b)| b).collect()
}

/// Stage `name` as restore-pending.db (+ restore-pending.json) for core's next start, which checks it and
/// swaps it in before opening the database (backup.ts applyPendingRestore). The damaged live file is
/// kept once as jarvis.db.damaged.
pub fn stage_restore(data_dir: &Path, name: &str) -> Result<(), String> {
    if backup_stamp(name).is_none() {
        return Err("Pick a backup from the list.".into());
    }
    let src = data_dir.join("backups").join(name);
    if !src.is_file() {
        return Err("That backup isn't there any more.".into());
    }
    let live = data_dir.join("jarvis.db");
    if live.is_file() {
        let _ = fs::copy(&live, data_dir.join("jarvis.db.damaged"));
    }
    let pending = data_dir.join("restore-pending.db");
    let part = data_dir.join("restore-pending.db.part");
    fs::copy(&src, &part).map_err(|e| format!("Couldn't copy the backup: {e}"))?;
    fs::rename(&part, &pending).map_err(|e| {
        let _ = fs::remove_file(&part);
        format!("Couldn't stage the backup: {e}")
    })?;
    let info = serde_json::json!({ "name": name, "source": "desktop" }).to_string();
    fs::write(data_dir.join("restore-pending.json"), info).map_err(|e| format!("Couldn't stage the backup: {e}"))?;
    Ok(())
}

/// Local wall-clock time `HH:MM:SS.mmm`.
pub fn timestamp() -> String {
    #[cfg(windows)]
    {
        // SAFETY: GetLocalTime only writes into the provided struct.
        let t = unsafe {
            let mut st = std::mem::zeroed::<windows_sys::Win32::Foundation::SYSTEMTIME>();
            windows_sys::Win32::System::SystemInformation::GetLocalTime(&mut st);
            st
        };
        format!("{:02}:{:02}:{:02}.{:03}", t.wHour, t.wMinute, t.wSecond, t.wMilliseconds)
    }
    #[cfg(not(windows))]
    {
        let ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        let s = (ms / 1000) % 86_400;
        format!("{:02}:{:02}:{:02}.{:03}", s / 3600, (s / 60) % 60, s % 60, ms % 1000)
    }
}

#[cfg(windows)]
mod win {
    use std::os::windows::io::{AsRawHandle, OwnedHandle};
    use std::process::Child;

    use windows_sys::Win32::{
        Foundation::{CloseHandle, HANDLE},
        System::{
            JobObjects::{
                AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
                SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
                JOB_OBJECT_LIMIT_BREAKAWAY_OK, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            },
            Threading::TerminateProcess,
        },
    };

    /// A job object with KILL_ON_JOB_CLOSE: the child (and its children) die when the handle
    /// closes — including when this process crashes. Explicit breakaway is allowed for user launches.
    pub struct JobObject(HANDLE);

    // SAFETY: job object handles may be used from any thread.
    unsafe impl Send for JobObject {}
    unsafe impl Sync for JobObject {}

    impl JobObject {
        pub fn for_child(child: &Child) -> Result<Self, String> {
            // SAFETY: plain Win32 calls with valid arguments; the handle is owned by `JobObject`.
            unsafe {
                let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                if job.is_null() {
                    return Err(format!("CreateJobObjectW: {}", std::io::Error::last_os_error()));
                }
                let job = JobObject(job);
                let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
                // BREAKAWAY_OK (not SILENT): only launches that explicitly ask for CREATE_BREAKAWAY_FROM_JOB
                // escape — the apps/documents/URLs Argus opens for the user. Core helpers (llama-server,
                // codex, workers) stay in the job and still die with the app.
                info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK;
                let ok = SetInformationJobObject(
                    job.0,
                    JobObjectExtendedLimitInformation,
                    &info as *const _ as *const core::ffi::c_void,
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                );
                if ok == 0 {
                    return Err(format!("SetInformationJobObject: {}", std::io::Error::last_os_error()));
                }
                if AssignProcessToJobObject(job.0, child.as_raw_handle() as HANDLE) == 0 {
                    return Err(format!("AssignProcessToJobObject: {}", std::io::Error::last_os_error()));
                }
                Ok(job)
            }
        }

        pub fn terminate(&self) {
            // SAFETY: valid job handle owned by self.
            unsafe {
                TerminateJobObject(self.0, 1);
            }
        }
    }

    impl Drop for JobObject {
        fn drop(&mut self) {
            // SAFETY: we own the handle; closing it kills any remaining processes in the job.
            unsafe {
                CloseHandle(self.0);
            }
        }
    }

    pub fn terminate_process(h: &OwnedHandle) {
        // SAFETY: the duplicated process handle stays valid while `h` lives.
        unsafe {
            TerminateProcess(h.as_raw_handle() as HANDLE, 1);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shutdown_seen_while_killing_stops_and_is_acknowledged() {
        let (ack_tx, ack_rx) = mpsc::channel();
        let killed = Killed { shutdown: vec![ack_tx], disconnected: false };
        assert!(killed.finish());
        assert!(ack_rx.try_recv().is_ok());
        assert!(!Killed::default().finish());
    }

    #[test]
    fn queued_shutdown_is_found_behind_stale_events() {
        let (tx, rx) = mpsc::channel();
        tx.send(SupEvent::Exited { gen: 1, code: Some(1), fatal: None }).unwrap();
        tx.send(SupEvent::Restart).unwrap();
        assert!(pending_shutdown(&rx).is_none());
        let (ack_tx, _ack_rx) = mpsc::channel();
        tx.send(SupEvent::Ready { gen: 1, port: CORE_PORT }).unwrap();
        tx.send(SupEvent::Shutdown(ack_tx)).unwrap();
        assert!(pending_shutdown(&rx).is_some());
    }

    #[test]
    fn fatal_lines_parse_and_three_identical_ones_stop_retrying() {
        let f = parse_fatal("JARVIS_CORE_FATAL db-damaged Argus's database is damaged.").unwrap();
        assert_eq!(f.kind, "db-damaged");
        assert_eq!(f.reason, "Argus's database is damaged.");
        assert!(parse_fatal("JARVIS_CORE_READY 7717").is_none());
        let mut run = FatalRun::default();
        run.record(Some(f.clone()));
        run.record(Some(f.clone()));
        assert!(run.stuck().is_none());
        run.record(None);
        run.record(Some(f.clone()));
        run.record(Some(f.clone()));
        assert!(run.stuck().is_none(), "a plain crash in between starts the count again");
        run.record(Some(f.clone()));
        assert_eq!(run.stuck(), Some(&f));
        assert_eq!(fatal_retry_after("db-damaged"), None);
        assert_eq!(fatal_retry_after("db-newer"), None);
        assert_eq!(fatal_retry_after("startup"), Some(FATAL_RETRY), "a startup failure that may clear up is retried");
        let other = Fatal { kind: "db-newer".into(), reason: "x".into() };
        run.record(Some(other));
        assert!(run.stuck().is_none());
    }

    #[test]
    fn only_supervisor_lines_and_non_json_output_go_to_the_file() {
        assert!(keep_in_file("sup", "{\"x\":1}"));
        assert!(!keep_in_file("err", "{\"ts\":\"…\",\"level\":\"info\"}"));
        assert!(keep_in_file("err", "SyntaxError: Unexpected token"));
        assert!(keep_in_file("out", "JARVIS_CORE_FATAL db-damaged x"));
    }

    fn temp_dir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("jarvis-sup-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn the_log_moves_to_dot_1_when_rotated() {
        let d = temp_dir("rot");
        let log = d.join("core-supervisor.log");
        fs::write(&log, "old").unwrap();
        fs::write(d.join("core-supervisor.log.1"), "older").unwrap();
        rotate_file(&log);
        assert!(!log.exists());
        assert_eq!(fs::read_to_string(d.join("core-supervisor.log.1")).unwrap(), "old");
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn backups_list_newest_first_and_a_restore_is_staged_for_core() {
        let d = temp_dir("bk");
        let b = d.join("backups");
        fs::create_dir_all(&b).unwrap();
        for n in ["jarvis-20261122-142130-manual.db", "jarvis-20261124-151304-daily.db", "jarvis-20261123-145033-before-update.db", "notes.db", "jarvis-2026112-1-daily.db"] {
            fs::write(b.join(n), "SQLite format 3").unwrap();
        }
        let names: Vec<String> = list_backups(&d).into_iter().map(|x| x.name).collect();
        assert_eq!(names, ["jarvis-20261124-151304-daily.db", "jarvis-20261123-145033-before-update.db", "jarvis-20261122-142130-manual.db"]);
        assert!(stage_restore(&d, "..\\jarvis.db").is_err());
        assert!(stage_restore(&d, "jarvis-20260101-000000-daily.db").is_err());
        fs::write(d.join("jarvis.db"), "damaged").unwrap();
        stage_restore(&d, "jarvis-20261124-151304-daily.db").unwrap();
        assert!(d.join("restore-pending.db").is_file());
        assert!(!d.join("restore-pending.db.part").exists());
        assert_eq!(fs::read_to_string(d.join("jarvis.db.damaged")).unwrap(), "damaged");
        let info: serde_json::Value = serde_json::from_str(&fs::read_to_string(d.join("restore-pending.json")).unwrap()).unwrap();
        assert_eq!(info["name"], "jarvis-20261124-151304-daily.db");
        let _ = fs::remove_dir_all(&d);
    }
}
