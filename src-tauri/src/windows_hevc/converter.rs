//! The packaged tool has only fd: and pipe: protocols. No path, network address,
//! command line or environment variable is supplied by a source plugin.
use std::fs::File;
use std::io::Seek;
use std::path::PathBuf;
use std::process::Stdio;
use tokio::io::AsyncReadExt;
use tokio::process::{Child, Command};

pub(super) struct Binary {
    path: PathBuf,
    // FILE_SHARE_READ keeps the checked file locked against writes and deletion
    // until the last seek has finished starting children.
    _guard: tokio::fs::File,
}

pub(super) async fn verified_binary() -> Option<Binary> {
    let expected = option_env!("HGHUBX_HEVC_SHA256")?;
    let exe = std::env::current_exe()
        .ok()?
        .parent()?
        .join("hevc/ffmpeg.exe");
    let mut file = tokio::fs::OpenOptions::new()
        .read(true)
        .share_mode(1)
        .open(&exe)
        .await
        .ok()?;
    let metadata = file.metadata().await.ok()?;
    if !metadata.is_file() || metadata.len() > 24 * 1024 * 1024 {
        return None;
    }
    let mut hash = ring::digest::Context::new(&ring::digest::SHA256);
    let mut bytes = vec![0; 64 * 1024];
    loop {
        let read = file.read(&mut bytes).await.ok()?;
        if read == 0 {
            break;
        }
        hash.update(&bytes[..read]);
    }
    let hash = hash.finish();
    let actual: String = hash.as_ref().iter().map(|b| format!("{b:02x}")).collect();
    actual.eq_ignore_ascii_case(expected).then_some(Binary {
        path: exe,
        _guard: file,
    })
}

pub(super) struct Encoder {
    input: File,
    exe: Binary,
    child: Option<Child>,
}

impl Encoder {
    pub(super) fn new(input: File, exe: Binary) -> Self {
        Self {
            input,
            exe,
            child: None,
        }
    }

    async fn start(&mut self, seconds: u32) -> Option<()> {
        if seconds > 24 * 3600 {
            return None;
        }
        if let Some(mut old) = self.child.take() {
            if old.try_wait().ok()?.is_none() {
                old.kill().await.ok()?;
            }
        }
        self.input.rewind().ok()?;
        let mut cmd = Command::new(&self.exe.path);
        cmd.creation_flags(0x08000000) // CREATE_NO_WINDOW
            .kill_on_drop(true)
            .stdin(Stdio::from(self.input.try_clone().ok()?))
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .env_remove("FFREPORT")
            .args([
                "-nostdin",
                "-v",
                "error",
                "-nostats",
                "-max_alloc",
                "67108864",
                "-protocol_whitelist",
                "fd",
                "-ss",
                &seconds.to_string(),
                "-threads",
                "2",
                "-max_pixels",
                "8847360",
                "-f",
                "mov",
                "-i",
                "fd:",
            ]);
        // Discard packets before the requested time even for stream-copied AAC.
        // Otherwise the audio can start at the *previous* video keyframe on seek.
        if seconds != 0 {
            cmd.args(["-ss", "0"]);
        }
        let child = cmd
            .args([
                "-map",
                "0:v:0",
                "-map",
                "0:a:0",
                "-map_metadata",
                "-1",
                "-map_chapters",
                "-1",
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
                "-profile:v",
                "high",
                "-level:v",
                "4.1",
                "-threads",
                "4",
                "-preset",
                "veryfast",
                "-tune",
                "zerolatency",
                "-crf",
                "21",
                "-maxrate",
                "8M",
                "-bufsize",
                "10M",
                "-force_key_frames",
                "expr:gte(t,n_forced*1)",
                "-sc_threshold",
                "0",
                "-c:a",
                "copy",
                "-f",
                "mp4",
                "-movflags",
                "+frag_keyframe+empty_moov+default_base_moof+skip_trailer",
                "pipe:1",
            ])
            .spawn()
            .ok()?;
        self.child = Some(child);
        Some(())
    }

    // One bounded, complete fMP4 fragment per pull, including the init segment
    // on the first pull. Empty bytes signify successful EOF, never a failed child.
    pub(super) async fn fragment(&mut self, from: Option<u32>) -> Option<Vec<u8>> {
        if let Some(seconds) = from {
            self.start(seconds).await?;
        }
        let child = self.child.as_mut()?;
        let stdout = child.stdout.as_mut()?;
        let mut bytes = Vec::new();
        for _ in 0..8 {
            let mut header = [0u8; 8];
            if stdout.read(&mut header[..1]).await.ok()? == 0 {
                if !bytes.is_empty() || from.is_some() || !child.wait().await.ok()?.success() {
                    return None;
                }
                self.child = None;
                return Some(bytes);
            }
            stdout.read_exact(&mut header[1..]).await.ok()?;
            let len = u32::from_be_bytes(header[..4].try_into().ok()?) as usize;
            if len < 8 || bytes.len() + len > 4 * 1024 * 1024 {
                return None;
            }
            let end = bytes.len() + len;
            bytes.extend_from_slice(&header);
            let start = bytes.len();
            bytes.resize(end, 0);
            stdout.read_exact(&mut bytes[start..]).await.ok()?;
            if &header[4..] == b"mdat" {
                return Some(bytes);
            }
        }
        None
    }
}
