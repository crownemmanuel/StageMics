//! StageMics desktop shell. The app itself is the service in app/server (the dLive link, the show,
//! OSC from LiveStage, the backstage page for phones), built into one executable that ships next to this
//! one (`mics-server`, see scripts/build-sidecar.ts). This shell starts it, shows its operator screen in
//! the window, and stops it when the app quits. It also carries the updater (the screen asks for it).
//!
//! If the service stops by itself while the app is open (a crash), the shell starts it again: the screen
//! reconnects on its own, the desk keeps every mic as it was, and a recording carries on.
//!
//! If a copy of the service is already answering on the port (a previous run that did not stop, or
//! `pnpm serve` on a development computer), the window uses that one and leaves it running on quit.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, RunEvent, Url};

const HTTP_PORT: u16 = 1450;

/// The service this app started (None when it uses one that was already running), and whether the app is
/// stopping it on purpose (quit, an update): nothing starts it again then.
struct Service {
  child: Mutex<Option<Child>>,
  stopping: AtomicBool,
}

/// A service that stops this soon after it started, this many times in a row, is not started again.
const QUICK_STOP: Duration = Duration::from_secs(20);
const QUICK_STOPS_MAX: u32 = 5;

/// Does the service answer on this port? (GET /api/ping, a few hundred ms at most)
fn ping(port: u16) -> bool {
  let addr = SocketAddr::from(([127, 0, 0, 1], port));
  let Ok(mut s) = TcpStream::connect_timeout(&addr, Duration::from_millis(400)) else { return false };
  let _ = s.set_read_timeout(Some(Duration::from_millis(800)));
  if s.write_all(b"GET /api/ping HTTP/1.0\r\nHost: 127.0.0.1\r\n\r\n").is_err() {
    return false;
  }
  let mut body = String::new();
  let _ = s.read_to_string(&mut body);
  body.contains("\"stagemics\"")
}

/// The `mics-server` executable that the bundle puts next to this one.
fn sidecar_path() -> PathBuf {
  let dir = std::env::current_exe().ok().and_then(|p| p.parent().map(|d| d.to_path_buf())).unwrap_or_default();
  dir.join(if cfg!(windows) { "mics-server.exe" } else { "mics-server" })
}

/// Tell the start-up page in the window what is happening (it shows the text; `error` turns it red).
fn status(app: &AppHandle, text: &str, error: bool) {
  if let Some(w) = app.get_webview_window("main") {
    let js = format!("window.__micsStatus && window.__micsStatus({}, {})", serde_json::to_string(text).unwrap_or_default(), error);
    let _ = w.eval(&js);
  }
}

fn open_screen(app: &AppHandle, url: &str) {
  if let (Some(w), Ok(u)) = (app.get_webview_window("main"), Url::parse(url)) {
    let _ = w.navigate(u);
  }
}

fn start_service(app: AppHandle) {
  let local = format!("http://127.0.0.1:{HTTP_PORT}/");
  if ping(HTTP_PORT) {
    open_screen(&app, &local);
    return;
  }
  let dist = app.path().resource_dir().map(|d| d.join("dist")).unwrap_or_default();
  let svc = app.state::<Service>();
  // The screen is loaded once; after a restart of the service it reconnects by itself.
  let mut shown = false;
  let mut quick_stops = 0;
  loop {
    if svc.stopping.load(Ordering::SeqCst) {
      return;
    }
    let started = Instant::now();
    let mut cmd = Command::new(sidecar_path());
    cmd
      // The OSC port (network control) is a setting inside the app: Build → Settings → Network control.
      .args(["--dist", &dist.to_string_lossy(), "--http-port", &HTTP_PORT.to_string()])
      .env("SOUND_APP_VERSION", app.package_info().version.to_string())
      .stdin(Stdio::null())
      .stdout(Stdio::piped())
      .stderr(Stdio::null());
    #[cfg(windows)]
    {
      use std::os::windows::process::CommandExt;
      cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let mut child = match cmd.spawn() {
      Ok(c) => c,
      Err(e) => {
        status(&app, &format!("Could not start the mic service ({}): {e}", sidecar_path().display()), true);
        return;
      }
    };
    let stdout = child.stdout.take();
    *svc.child.lock().unwrap() = Some(child);
    // The app quit while this one was starting: stop_service found nothing to stop then.
    if svc.stopping.load(Ordering::SeqCst) {
      stop_service(&app);
      return;
    }

    // Read the service's output: wait for its "ready" line, then keep draining it so it never blocks.
    let mut ready = false;
    if let Some(out) = stdout {
      for line in BufReader::new(out).lines().map_while(Result::ok) {
        if !ready && line.starts_with("SOUND_READY ") {
          ready = true;
          if !shown {
            shown = true;
            open_screen(&app, &local);
          }
        }
      }
    }
    // Output closed: the service stopped. Nothing left here means the app stopped it on purpose.
    let Some(mut dead) = svc.child.lock().unwrap().take() else { return };
    let code = dead.wait().ok().and_then(|s| s.code());
    if svc.stopping.load(Ordering::SeqCst) {
      return;
    }
    if !shown {
      // It never came up: starting it again would not help (the port is taken, the bundle is broken).
      let why = match code {
        Some(2) => format!("Port {HTTP_PORT} is in use by another program. Close it and start StageMics again."),
        _ => format!("The mic service stopped while starting (exit {code:?})."),
      };
      status(&app, &why, true);
      return;
    }
    // It was running and stopped by itself, mid-show perhaps: start it again. Its saved state says which scene
    // and cue were live, nothing is re-sent to the desk, and a recording carries on.
    quick_stops = if ready && started.elapsed() > QUICK_STOP { 0 } else { quick_stops + 1 };
    if quick_stops >= QUICK_STOPS_MAX {
      status(&app, "The mic service keeps stopping. Quit and start StageMics again.", true);
      return;
    }
    std::thread::sleep(Duration::from_millis(400));
  }
}

/// Stop the service this app started: a polite stop first (it saves the show), then a hard one.
fn stop_service(app: &AppHandle) {
  let svc = app.state::<Service>();
  svc.stopping.store(true, Ordering::SeqCst);
  let Some(mut child) = svc.child.lock().unwrap().take() else { return };
  #[cfg(unix)]
  {
    let _ = Command::new("kill").args(["-TERM", &child.id().to_string()]).status();
    let until = Instant::now() + Duration::from_secs(3);
    while Instant::now() < until {
      if let Ok(Some(_)) = child.try_wait() {
        return;
      }
      std::thread::sleep(Duration::from_millis(50));
    }
  }
  let _ = child.kill();
  let _ = child.wait();
}

/// The screen calls this right before an update installs, so the installer can replace `mics-server`.
#[tauri::command]
fn stop_for_update(app: AppHandle) {
  stop_service(&app);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
  tauri::Builder::default()
    .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
      if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
      }
    }))
    .plugin(tauri_plugin_updater::Builder::new().build())
    .plugin(tauri_plugin_process::init())
    .manage(Service { child: Mutex::new(None), stopping: AtomicBool::new(false) })
    .invoke_handler(tauri::generate_handler![stop_for_update])
    .setup(|app| {
      let handle = app.handle().clone();
      std::thread::spawn(move || start_service(handle));
      Ok(())
    })
    .build(tauri::generate_context!())
    .expect("error while building StageMics")
    .run(|app, event| {
      if let RunEvent::Exit = event {
        stop_service(app);
      }
    });
}
