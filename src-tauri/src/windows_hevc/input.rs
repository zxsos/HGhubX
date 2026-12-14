//! Fetch through the exact same Range / decryption path used for native playback.
use crate::{media, media_cenc, media_range, media_referer, session::SessionStore, source};
use std::sync::Arc;
use tokio::io::AsyncWriteExt;

const CHUNK: u64 = 2 * 1024 * 1024;
const MAX_INPUT: u64 = 96 * 1024 * 1024;

pub(super) struct Input {
    query: String,
    url: String,
    source: String,
    sessions: Arc<SessionStore>,
    revision: u64,
    scope: media_range::PlaylistCacheScope,
    plan: u64,
}

pub(super) struct Head {
    data: Vec<u8>,
    total: u64,
}

impl Input {
    pub(super) fn new(route: &str, sessions: Arc<SessionStore>) -> Option<Self> {
        let query = route.split('#').next()?.strip_prefix("/seg?")?;
        let encoded = query.strip_prefix("u=")?;
        if encoded.len() > 32768 || encoded.contains('&') {
            return None;
        }
        let url = percent_encoding::percent_decode_str(encoded)
            .decode_utf8()
            .ok()?
            .into_owned();
        if !matches!(url::Url::parse(&url).ok()?.scheme(), "http" | "https") {
            return None;
        }
        let source = source::active_source_id_opt()?;
        let plan = media_referer::scoped_decrypt_plan_id(&url);
        Some(Self {
            query: query.to_owned(),
            revision: sessions.revision(&source),
            source,
            sessions,
            scope: media_range::playlist_cache_scope(),
            plan,
            url,
        })
    }

    pub(super) fn current(&self) -> bool {
        self.scope == media_range::playlist_cache_scope()
            && self.source == source::active_source_id()
            && self.revision == self.sessions.revision(&self.source)
            && self.plan == media_referer::scoped_decrypt_plan_id(&self.url)
    }

    async fn range(&self, start: u64, end: u64) -> Option<Head> {
        if !self.current() || end <= start || end - start > CHUNK {
            return None;
        }
        let range = format!("bytes={start}-{}", end - 1);
        let resp = media::handle("/seg", &self.query, media::LOCAL_ORIGIN, Some(&range)).await;
        if !self.current() || resp.status() != 206 {
            return None;
        }
        let header = resp.headers().get("Content-Range")?.to_str().ok()?;
        let total = media_range::verified_range_total(header, start, resp.body().len())?;
        if total > MAX_INPUT || resp.body().len() as u64 != end.min(total).checked_sub(start)? {
            return None;
        }
        Some(Head {
            data: resp.into_body().into_owned(),
            total,
        })
    }

    pub(super) async fn probe(&self) -> Option<Option<Head>> {
        use media_cenc::TopLevelLayout::*;
        let head = self.range(0, 512 * 1024).await?;
        let tracks = match media_cenc::inspect_top_level_boxes(&head.data, Some(head.total)) {
            MoovComplete { .. } => media_cenc::has_hevc_mp4_tracks(&head.data),
            NeedMoovRange {
                start,
                end: Some(end),
            } if end <= head.total => {
                let tail = self.range(start, end).await?;
                tail.total == head.total && media_cenc::has_hevc_mp4_tracks(&tail.data)
            }
            _ => false,
        };
        Some(tracks.then_some(head))
    }

    pub(super) async fn collect(&self, head: Head) -> Option<std::fs::File> {
        // Exclusive, randomly named, delete-on-close, including on process exit. A
        // seekable descriptor also works when the MP4 index follows the samples.
        let mut file = tokio::fs::File::from_std(tempfile::tempfile().ok()?);
        file.write_all(&head.data).await.ok()?;
        let mut offset = head.data.len() as u64;
        while offset < head.total {
            let part = self.range(offset, (offset + CHUNK).min(head.total)).await?;
            if part.total != head.total || part.data.is_empty() {
                return None;
            }
            file.write_all(&part.data).await.ok()?;
            offset += part.data.len() as u64;
        }
        file.flush().await.ok()?;
        Some(file.into_std().await)
    }
}
