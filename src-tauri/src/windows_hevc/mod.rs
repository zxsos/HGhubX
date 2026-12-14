//! A short-lived Windows compatibility session. Only the main player can open it.
//! Pulling one fragment at a time backpressures the child through its stdout pipe.
mod converter;
mod input;

use crate::session::SessionStore;
use std::collections::HashMap;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;
use tauri::Manager;
use tokio::sync::{mpsc, oneshot};
use tokio::time::timeout;

struct Pull {
    from: Option<u32>,
    reply: oneshot::Sender<Vec<u8>>,
}

struct Job {
    pulls: mpsc::Sender<Pull>,
    // Removing this entry interrupts even an in-flight Range or a blocked pipe read.
    _cancel: oneshot::Sender<()>,
}

static JOBS: LazyLock<Mutex<HashMap<String, Job>>> = LazyLock::new(Default::default);

fn main_player(view: &tauri::Webview) -> bool {
    view.label() == "main"
        && view
            .url()
            .is_ok_and(|url| crate::allowed_frontend_origin(&url.origin().ascii_serialization()))
}

#[tauri::command]
pub(crate) async fn hevc_open(
    webview: tauri::Webview,
    id: String,
    route: String,
) -> Result<bool, ()> {
    if !main_player(&webview) || id.len() != 32 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(());
    }
    let sessions = webview.state::<Arc<SessionStore>>().inner().clone();
    let input = input::Input::new(&route, sessions).ok_or(())?;
    let (ready, opened) = oneshot::channel();
    let (pulls, mut requests) = mpsc::channel::<Pull>(1);
    let (cancel, cancelled) = oneshot::channel();
    {
        let mut jobs = JOBS.lock().map_err(|_| ())?;
        if jobs.len() >= 2 || jobs.contains_key(&id) {
            return Err(());
        }
        jobs.insert(
            id.clone(),
            Job {
                pulls: pulls.clone(),
                _cancel: cancel,
            },
        );
    }
    tauri::async_runtime::spawn(async move {
        let serve = async {
            let probe = timeout(Duration::from_secs(12), input.probe())
                .await
                .ok()??;
            let Some(head) = probe else {
                let _ = ready.send(false);
                return Some(());
            };
            let exe = converter::verified_binary().await?;
            ready.send(true).ok()?;
            let file = timeout(Duration::from_secs(60), input.collect(head))
                .await
                .ok()??;
            let mut encoder = converter::Encoder::new(file, exe);
            loop {
                let pull = timeout(Duration::from_secs(180), requests.recv())
                    .await
                    .ok()??;
                if !input.current() || pull.reply.is_closed() {
                    return None;
                }
                let data = timeout(Duration::from_secs(20), encoder.fragment(pull.from))
                    .await
                    .ok()??;
                if !input.current() {
                    return None;
                }
                pull.reply.send(data).ok()?;
            }
        };
        tokio::select! { _ = cancelled => {}, _ = serve => {} }
        if let Ok(mut jobs) = JOBS.lock() {
            if jobs
                .get(&id)
                .is_some_and(|job| job.pulls.same_channel(&pulls))
            {
                jobs.remove(&id);
            }
        }
    });
    opened.await.map_err(|_| ())
}

#[tauri::command]
pub(crate) async fn hevc_next(
    webview: tauri::Webview,
    id: String,
    from: Option<u32>,
) -> Result<tauri::ipc::Response, ()> {
    if !main_player(&webview) {
        return Err(());
    }
    let (reply, response) = oneshot::channel();
    {
        let jobs = JOBS.lock().map_err(|_| ())?;
        let job = jobs.get(&id).ok_or(())?;
        job.pulls.try_send(Pull { from, reply }).map_err(|_| ())?;
    }
    response
        .await
        .map(tauri::ipc::Response::new)
        .map_err(|_| ())
}

#[tauri::command]
pub(crate) async fn hevc_close(webview: tauri::Webview, id: String) {
    if main_player(&webview) {
        if let Ok(mut jobs) = JOBS.lock() {
            jobs.remove(&id);
        }
    }
}
