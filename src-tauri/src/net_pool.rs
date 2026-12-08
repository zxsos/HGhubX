//! Shared HTTP client pooling, fail-closed pinned DNS resolution, and
//! single-flight stale-while-revalidate system/GNOME proxy caches.

use hyper_util::client::proxy::matcher::Matcher;
use once_cell::sync::Lazy;
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock, Weak};
use std::time::{Duration, Instant};

pub(crate) const DNS_PIN_TTL: Duration = Duration::from_secs(180);
pub(crate) const DOH_MIN_TTL: Duration = Duration::from_secs(30);
const PIN_REFRESH_MARGIN: Duration = Duration::from_secs(5);
const MAX_DNS_PINS: usize = 128;
const MAX_POOLED_CLIENTS: usize = 32;
const MAX_HOST_HEAL_ENTRIES: usize = 64;
const HOST_HEAL_COOLDOWN: Duration = Duration::from_secs(3);
const SYSTEM_PROXY_TTL: Duration = Duration::from_secs(60);
#[cfg(all(target_os = "linux", not(target_env = "ohos")))]
const GNOME_PROXY_TTL: Duration = Duration::from_secs(60);

/* ───────────────────── System proxy matcher (SWR + single-flight) ───────────────────── */

struct MatcherState {
    matcher: Option<Arc<Matcher>>,
    expires: Instant,
    refreshing: bool,
    force_refresh: bool,
    epoch: u64,
}

static SYSTEM_MATCHER_STATE: Lazy<Mutex<MatcherState>> = Lazy::new(|| {
    Mutex::new(MatcherState {
        matcher: None,
        expires: Instant::now(),
        refreshing: false,
        force_refresh: false,
        epoch: 0,
    })
});
static SYSTEM_MATCHER_PROBE_LOCK: Lazy<Mutex<()>> = Lazy::new(|| Mutex::new(()));
type MatcherFlight = tokio::sync::OnceCell<Arc<Matcher>>;
static SYSTEM_MATCHER_FLIGHT: Lazy<Mutex<Option<(u64, Weak<MatcherFlight>)>>> =
    Lazy::new(|| Mutex::new(None));

fn spawn_system_matcher_swr(handle: &tokio::runtime::Handle, epoch: u64) {
    handle.spawn_blocking(move || {
        let fresh = Arc::new(Matcher::from_system());
        let mut st = SYSTEM_MATCHER_STATE.lock().unwrap_or_else(|e| e.into_inner());
        if st.epoch == epoch {
            st.matcher = Some(fresh);
            st.expires = Instant::now() + SYSTEM_PROXY_TTL;
            st.refreshing = false;
            st.force_refresh = false;
        }
    });
}

/// Non-blocking single-flight warmup so cold/invalidated refreshes offload
/// OS proxy queries (`SCDynamicStore` / Windows Registry) onto Tokio's blocking pool.
async fn ensure_system_proxy_warm() {
    let cold_epoch = {
        let now = Instant::now();
        let mut st = SYSTEM_MATCHER_STATE.lock().unwrap_or_else(|e| e.into_inner());
        if st.matcher.is_some() && !st.force_refresh {
            if now >= st.expires && !st.refreshing {
                st.refreshing = true;
                let epoch = st.epoch;
                let handle = tokio::runtime::Handle::current();
                drop(st);
                spawn_system_matcher_swr(&handle, epoch);
            }
            return;
        }
        st.epoch
    };

    let flight = {
        let mut slot = SYSTEM_MATCHER_FLIGHT.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = slot
            .as_ref()
            .filter(|(ep, _)| *ep == cold_epoch)
            .and_then(|(_, weak)| weak.upgrade())
        {
            existing
        } else {
            let created = Arc::new(MatcherFlight::new());
            *slot = Some((cold_epoch, Arc::downgrade(&created)));
            created
        }
    };

    let matcher = flight
        .get_or_init(|| async move {
            tokio::task::spawn_blocking(|| Arc::new(Matcher::from_system()))
                .await
                .unwrap_or_else(|_| Arc::new(Matcher::from_system()))
        })
        .await
        .clone();

    let mut st = SYSTEM_MATCHER_STATE.lock().unwrap_or_else(|e| e.into_inner());
    if st.epoch == cold_epoch {
        st.matcher = Some(matcher);
        st.expires = Instant::now() + SYSTEM_PROXY_TTL;
        st.refreshing = false;
        st.force_refresh = false;
    }
}

/// Keep per-target NO_PROXY/per-scheme/system matching consistent with reqwest,
/// using stale-while-revalidate on Tokio runtimes and serialized cold probes otherwise.
pub(crate) fn system_proxy_matcher() -> Arc<Matcher> {
    let now = Instant::now();
    {
        let mut st = SYSTEM_MATCHER_STATE.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(matcher) = st.matcher.clone() {
            if !st.force_refresh {
                if now < st.expires {
                    return matcher;
                }
                if let Ok(handle) = tokio::runtime::Handle::try_current() {
                    if !st.refreshing {
                        st.refreshing = true;
                        let epoch = st.epoch;
                        drop(st);
                        spawn_system_matcher_swr(&handle, epoch);
                    }
                    return matcher;
                }
            }
        }
    }

    let _probe_guard = SYSTEM_MATCHER_PROBE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let now = Instant::now();
    let epoch = {
        let st = SYSTEM_MATCHER_STATE.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(ref matcher) = st.matcher {
            if !st.force_refresh && now < st.expires {
                return Arc::clone(matcher);
            }
        }
        st.epoch
    };
    let fresh = Arc::new(Matcher::from_system());
    let mut st = SYSTEM_MATCHER_STATE.lock().unwrap_or_else(|e| e.into_inner());
    if st.epoch == epoch {
        st.matcher = Some(Arc::clone(&fresh));
        st.expires = Instant::now() + SYSTEM_PROXY_TTL;
        st.refreshing = false;
        st.force_refresh = false;
    }
    fresh
}

/// Return `(routes_via_proxy, intercepted_proxy_host, uses_local_dns_socks)` for `target`
/// under the cached system matcher in a single intercept lookup.
pub(crate) fn system_proxy_route_info(target: &url::Url) -> (bool, Option<String>, bool) {
    let matcher = system_proxy_matcher();
    match crate::apple_proxy::proxy_info(&matcher, target.as_str()) {
        Some((host, local_dns_socks)) => (true, host, local_dns_socks),
        None => (false, None, false),
    }
}

fn clear_system_proxy_matcher() {
    let mut st = SYSTEM_MATCHER_STATE.lock().unwrap_or_else(|e| e.into_inner());
    st.epoch = st.epoch.wrapping_add(1);
    st.force_refresh = true;
    st.refreshing = false;
    if let Ok(mut slot) = SYSTEM_MATCHER_FLIGHT.lock() {
        *slot = None;
    }
}

/* ───────────────────── Linux GNOME gsettings proxy (SWR + single-flight) ───────────────────── */

#[cfg(all(target_os = "linux", not(target_env = "ohos")))]
mod gnome {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};

    struct GnomeState {
        value: Option<String>,
        expires: Instant,
        initialized: bool,
        refreshing: bool,
        force_refresh: bool,
        epoch: u64,
    }

    static GSETTINGS_MISSING: AtomicBool = AtomicBool::new(false);
    static GNOME_DESKTOP_ENABLED: Lazy<bool> = Lazy::new(|| {
        should_probe_gnome_gsettings(
            std::env::var("XDG_CURRENT_DESKTOP").ok().as_deref(),
            std::env::var("DESKTOP_SESSION").ok().as_deref(),
        )
    });
    static GNOME_STATE: Lazy<Mutex<GnomeState>> = Lazy::new(|| {
        Mutex::new(GnomeState {
            value: None,
            expires: Instant::now(),
            initialized: false,
            refreshing: false,
            force_refresh: false,
            epoch: 0,
        })
    });
    static GNOME_PROBE_LOCK: Lazy<Mutex<()>> = Lazy::new(|| Mutex::new(()));
    type GnomeFlight = tokio::sync::OnceCell<Option<String>>;
    static GNOME_FLIGHT: Lazy<Mutex<Option<(u64, Weak<GnomeFlight>)>>> =
        Lazy::new(|| Mutex::new(None));

    fn unquote(s: &str) -> String {
        let s = s.trim();
        if s.len() >= 2 && s.starts_with('\'') && s.ends_with('\'') {
            s[1..s.len() - 1].to_string()
        } else {
            s.to_string()
        }
    }

    fn format_proxy_url(scheme: &str, host: &str, port: &str) -> String {
        let host = if host.contains(':') && !host.starts_with('[') {
            format!("[{host}]")
        } else {
            host.to_string()
        };
        format!("{scheme}://{host}:{port}")
    }

    fn parse_list_recursively(stdout: &str) -> Option<String> {
        let mut mode = String::new();
        let mut http_host = String::new();
        let mut http_port = String::new();
        let mut socks_host = String::new();
        let mut socks_port = String::new();
        for line in stdout.lines() {
            let trimmed = line.trim();
            let mut parts = trimmed.splitn(3, ' ');
            let (Some(schema), Some(key), Some(val)) = (parts.next(), parts.next(), parts.next()) else {
                continue;
            };
            let val = unquote(val);
            match (schema, key) {
                ("org.gnome.system.proxy", "mode") => mode = val,
                ("org.gnome.system.proxy.http", "host") => http_host = val,
                ("org.gnome.system.proxy.http", "port") => http_port = val,
                ("org.gnome.system.proxy.socks", "host") => socks_host = val,
                ("org.gnome.system.proxy.socks", "port") => socks_port = val,
                _ => {}
            }
        }
        if mode != "manual" {
            return None;
        }
        if !http_host.is_empty() && !http_port.is_empty() && http_port != "0" {
            return Some(format_proxy_url("http", &http_host, &http_port));
        }
        if !socks_host.is_empty() && !socks_port.is_empty() && socks_port != "0" {
            return Some(format_proxy_url("socks5", &socks_host, &socks_port));
        }
        None
    }

    fn is_gnome_gsettings_token(token: &str) -> bool {
        let t = token.trim().to_ascii_lowercase();
        if t.is_empty() {
            return false;
        }
        const PREFIXES: &[&str] = &[
            "gnome",
            "ubuntu",
            "cinnamon",
            "x-cinnamon",
            "mate",
            "budgie",
            "unity",
            "pantheon",
        ];
        PREFIXES.iter().any(|p| {
            t == *p
                || t.strip_prefix(p)
                    .is_some_and(|rest| rest.starts_with('-') || rest.starts_with('_'))
        })
    }

    /// Skip spawning `gsettings` when `XDG_CURRENT_DESKTOP` / `DESKTOP_SESSION` is set and clearly
    /// identifies a non-GNOME/GTK desktop (e.g. KDE/Plasma, Sway, Hyprland, XFCE, LXQt).
    /// When neither variable is set, retain fallback probing for minimal sessions.
    fn should_probe_gnome_gsettings(
        xdg_current_desktop: Option<&str>,
        desktop_session: Option<&str>,
    ) -> bool {
        let mut any_set = false;
        for raw in [xdg_current_desktop, desktop_session].into_iter().flatten() {
            for token in raw.split(':') {
                let trimmed = token.trim();
                if trimmed.is_empty() {
                    continue;
                }
                any_set = true;
                if is_gnome_gsettings_token(trimmed) {
                    return true;
                }
            }
        }
        !any_set
    }

    fn gsettings_disabled() -> bool {
        !*GNOME_DESKTOP_ENABLED || GSETTINGS_MISSING.load(Ordering::Relaxed)
    }

    fn probe_gnome_proxy() -> Option<String> {
        if gsettings_disabled() {
            return None;
        }
        match std::process::Command::new("gsettings")
            .args(["list-recursively", "org.gnome.system.proxy"])
            .output()
        {
            Ok(out) => {
                if !out.status.success() {
                    return None;
                }
                parse_list_recursively(&String::from_utf8_lossy(&out.stdout))
            }
            Err(e) => {
                if e.kind() == std::io::ErrorKind::NotFound {
                    GSETTINGS_MISSING.store(true, Ordering::Relaxed);
                }
                None
            }
        }
    }

    fn spawn_gnome_swr(handle: &tokio::runtime::Handle, epoch: u64) {
        handle.spawn_blocking(move || {
            let detected = probe_gnome_proxy();
            let mut st = GNOME_STATE.lock().unwrap_or_else(|e| e.into_inner());
            if st.epoch == epoch {
                st.value = detected;
                st.expires = Instant::now() + GNOME_PROXY_TTL;
                st.initialized = true;
                st.refreshing = false;
                st.force_refresh = false;
            }
        });
    }

    pub(super) async fn ensure_warm() {
        if gsettings_disabled() {
            return;
        }
        let cold_epoch = {
            let now = Instant::now();
            let mut st = GNOME_STATE.lock().unwrap_or_else(|e| e.into_inner());
            if st.initialized && !st.force_refresh {
                if now >= st.expires && !st.refreshing {
                    st.refreshing = true;
                    let epoch = st.epoch;
                    let handle = tokio::runtime::Handle::current();
                    drop(st);
                    spawn_gnome_swr(&handle, epoch);
                }
                return;
            }
            st.epoch
        };

        let flight = {
            let mut slot = GNOME_FLIGHT.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(existing) = slot
                .as_ref()
                .filter(|(ep, _)| *ep == cold_epoch)
                .and_then(|(_, weak)| weak.upgrade())
            {
                existing
            } else {
                let created = Arc::new(GnomeFlight::new());
                *slot = Some((cold_epoch, Arc::downgrade(&created)));
                created
            }
        };

        let detected = flight
            .get_or_init(|| async move {
                tokio::task::spawn_blocking(probe_gnome_proxy)
                    .await
                    .unwrap_or(None)
            })
            .await
            .clone();

        let mut st = GNOME_STATE.lock().unwrap_or_else(|e| e.into_inner());
        if st.epoch == cold_epoch {
            st.value = detected;
            st.expires = Instant::now() + GNOME_PROXY_TTL;
            st.initialized = true;
            st.refreshing = false;
            st.force_refresh = false;
        }
    }

    pub(super) fn get() -> Option<String> {
        if gsettings_disabled() {
            return None;
        }
        let now = Instant::now();
        {
            let mut st = GNOME_STATE.lock().unwrap_or_else(|e| e.into_inner());
            if st.initialized && !st.force_refresh {
                if now < st.expires {
                    return st.value.clone();
                }
                if let Ok(handle) = tokio::runtime::Handle::try_current() {
                    if !st.refreshing {
                        st.refreshing = true;
                        let epoch = st.epoch;
                        let stale = st.value.clone();
                        drop(st);
                        spawn_gnome_swr(&handle, epoch);
                        return stale;
                    }
                    return st.value.clone();
                }
            }
        }

        let _probe_guard = GNOME_PROBE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        let epoch = {
            let st = GNOME_STATE.lock().unwrap_or_else(|e| e.into_inner());
            if st.initialized && !st.force_refresh && now < st.expires {
                return st.value.clone();
            }
            st.epoch
        };
        let detected = probe_gnome_proxy();
        let mut st = GNOME_STATE.lock().unwrap_or_else(|e| e.into_inner());
        if st.epoch == epoch {
            st.value = detected.clone();
            st.expires = Instant::now() + GNOME_PROXY_TTL;
            st.initialized = true;
            st.refreshing = false;
            st.force_refresh = false;
        }
        detected
    }

    pub(super) fn clear() {
        let mut st = GNOME_STATE.lock().unwrap_or_else(|e| e.into_inner());
        st.epoch = st.epoch.wrapping_add(1);
        st.force_refresh = true;
        st.refreshing = false;
        if let Ok(mut slot) = GNOME_FLIGHT.lock() {
            *slot = None;
        }
    }
}

pub(crate) fn gnome_proxy() -> Option<String> {
    #[cfg(all(target_os = "linux", not(target_env = "ohos")))]
    {
        gnome::get()
    }
    #[cfg(not(all(target_os = "linux", not(target_env = "ohos"))))]
    {
        None
    }
}

/// Snapshot OS/env proxy settings off the async worker. Values (including any
/// credentials) are only hashed in memory and never logged.
pub(crate) fn system_proxy_fingerprint() -> u64 {
    use std::hash::{Hash, Hasher};
    let mut hash = std::collections::hash_map::DefaultHasher::new();
    let override_proxy = crate::net::proxy_override();
    override_proxy.hash(&mut hash);
    for name in [
        "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
        "http_proxy", "https_proxy", "all_proxy", "no_proxy",
    ] {
        name.hash(&mut hash);
        std::env::var_os(name).hash(&mut hash);
    }
    #[cfg(all(target_os = "linux", not(target_env = "ohos")))]
    {
        let explicit = if override_proxy.is_some() {
            override_proxy
        } else if crate::net::env_proxy_set() {
            None
        } else {
            gnome_proxy()
        };
        explicit.hash(&mut hash);
    }
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    format!("{:?}", system_proxy_matcher()).hash(&mut hash);
    #[cfg(target_os = "windows")]
    {
        use winreg::enums::HKEY_CURRENT_USER;
        use winreg::RegKey;
        if let Ok(key) = RegKey::predef(HKEY_CURRENT_USER)
            .open_subkey(r"Software\Microsoft\Windows\CurrentVersion\Internet Settings")
        {
            key.get_value::<u32, _>("ProxyEnable").ok().hash(&mut hash);
            key.get_value::<String, _>("ProxyServer").ok().hash(&mut hash);
            key.get_value::<String, _>("ProxyOverride").ok().hash(&mut hash);
        }
    }
    hash.finish()
}

pub(crate) async fn ensure_proxy_caches_warm() {
    #[cfg(all(target_os = "linux", not(target_env = "ohos")))]
    gnome::ensure_warm().await;
    ensure_system_proxy_warm().await;
}

pub(crate) fn clear_proxy_caches() {
    #[cfg(all(target_os = "linux", not(target_env = "ohos")))]
    gnome::clear();
    clear_system_proxy_matcher();
}

/* ───────────────────── Shared reqwest::Client Pool & PinnedDnsResolver ───────────────────── */

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(crate) struct PoolKey {
    pub(crate) strict: bool,
    pub(crate) public_dns: bool,
    pub(crate) proxy_active: bool,
    pub(crate) route_fingerprint: u64,
    pub(crate) generation: u64,
}

struct DnsPinEntry {
    expires: Instant,
    last_used: AtomicU64,
    addrs: Vec<SocketAddr>,
}

#[derive(Default)]
pub(crate) struct DnsPinCache {
    entries: HashMap<String, DnsPinEntry>,
    tick: AtomicU64,
}

impl DnsPinCache {
    pub(crate) fn get(&self, key: &str, now: Instant) -> Option<Vec<SocketAddr>> {
        let entry = self.entries.get(key)?;
        if now >= entry.expires {
            return None;
        }
        let tick = self.tick.fetch_add(1, Ordering::Relaxed).wrapping_add(1);
        entry.last_used.store(tick, Ordering::Relaxed);
        Some(entry.addrs.clone())
    }

    pub(crate) fn has_fresh(&self, key: &str, now: Instant, margin: Duration) -> bool {
        self.entries
            .get(key)
            .is_some_and(|e| e.expires.saturating_duration_since(now) > margin)
    }

    fn contains(&self, key: &str) -> bool {
        self.entries.contains_key(key)
    }

    pub(crate) fn insert(
        &mut self,
        key: String,
        addrs: Vec<SocketAddr>,
        expires: Instant,
        now: Instant,
    ) {
        self.entries.retain(|_, e| now < e.expires);
        if !self.entries.contains_key(&key) && self.entries.len() >= MAX_DNS_PINS {
            if let Some(lru_key) = self
                .entries
                .iter()
                .min_by_key(|(_, e)| e.last_used.load(Ordering::Relaxed))
                .map(|(k, _)| k.clone())
            {
                self.entries.remove(&lru_key);
            }
        }
        let tick = self.tick.fetch_add(1, Ordering::Relaxed).wrapping_add(1);
        self.entries.insert(
            key,
            DnsPinEntry {
                expires,
                last_used: AtomicU64::new(tick),
                addrs,
            },
        );
    }

    pub(crate) fn remove(&mut self, key: &str) -> bool {
        self.entries.remove(key).is_some()
    }

    pub(crate) fn clear(&mut self) {
        self.entries.clear();
    }
}

pub(crate) struct PinnedDnsResolver {
    allow_proxy_hosts: bool,
    proxy_hosts: RwLock<HashSet<String>>,
    pins: RwLock<DnsPinCache>,
}

impl PinnedDnsResolver {
    fn new(allow_proxy_hosts: bool) -> Self {
        Self {
            allow_proxy_hosts,
            proxy_hosts: RwLock::new(HashSet::new()),
            pins: RwLock::new(DnsPinCache::default()),
        }
    }

    pub(crate) fn allow_proxy_host(&self, host: &str) {
        if !self.allow_proxy_hosts {
            return;
        }
        let norm = normalize_host(host);
        if norm.is_empty() {
            return;
        }
        if self
            .proxy_hosts
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .contains(norm.as_ref())
        {
            return;
        }
        self.proxy_hosts
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .insert(norm.into_owned());
    }

    pub(crate) fn has_fresh_pin(&self, host: &str, now: Instant, margin: Duration) -> bool {
        let norm = normalize_host(host);
        self.pins
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .has_fresh(norm.as_ref(), now, margin)
    }

    pub(crate) fn insert_pin(&self, host: &str, addrs: &[SocketAddr], ttl: Duration, now: Instant) {
        let norm = normalize_host(host).into_owned();
        // Zero port instructs hyper to apply the request URI's explicit or scheme-default port.
        let zero_port: Vec<SocketAddr> = addrs
            .iter()
            .map(|a| SocketAddr::new(a.ip(), 0))
            .collect();
        self.pins
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .insert(norm, zero_port, now + ttl, now);
    }

    pub(crate) fn remove_pin(&self, host: &str) {
        let norm = normalize_host(host);
        if norm.is_empty() {
            return;
        }
        if !self
            .pins
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .contains(norm.as_ref())
        {
            return;
        }
        self.pins
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .remove(norm.as_ref());
    }

    #[cfg(test)]
    pub(crate) fn insert_pin_raw(
        &self,
        host: &str,
        addrs: &[SocketAddr],
        ttl: Duration,
        now: Instant,
    ) {
        let norm = normalize_host(host).into_owned();
        self.pins
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .insert(norm, addrs.to_vec(), now + ttl, now);
    }
}

fn normalize_host(host: &str) -> Cow<'_, str> {
    let trimmed = host.trim().trim_matches(['[', ']']);
    if trimmed.bytes().all(|b| !b.is_ascii_uppercase()) {
        Cow::Borrowed(trimmed)
    } else {
        Cow::Owned(trimmed.to_ascii_lowercase())
    }
}

impl reqwest::dns::Resolve for PinnedDnsResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let host = normalize_host(name.as_str());
        if self.allow_proxy_hosts
            && self
                .proxy_hosts
                .read()
                .unwrap_or_else(|e| e.into_inner())
                .contains(host.as_ref())
        {
            let owned_host = host.into_owned();
            return Box::pin(async move {
                let addrs: Vec<SocketAddr> = tokio::net::lookup_host((owned_host.as_str(), 0))
                    .await
                    .map_err(|e| Box::new(e) as Box<dyn std::error::Error + Send + Sync>)?
                    .collect();
                Ok(Box::new(addrs.into_iter()) as reqwest::dns::Addrs)
            });
        }
        let pinned = self
            .pins
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .get(host.as_ref(), Instant::now());
        Box::pin(async move {
            match pinned {
                Some(addrs) if !addrs.is_empty() => {
                    Ok(Box::new(addrs.into_iter()) as reqwest::dns::Addrs)
                }
                _ => Err(Box::new(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "NET_DNS: target host failed secure DNS check",
                )) as Box<dyn std::error::Error + Send + Sync>),
            }
        })
    }
}

pub(crate) struct PooledClient {
    pub(crate) client: Arc<reqwest::Client>,
    pub(crate) resolver: Arc<PinnedDnsResolver>,
}

struct PooledClientEntry {
    last_used: AtomicU64,
    pooled: Arc<PooledClient>,
}

struct ClientPool {
    entries: HashMap<PoolKey, PooledClientEntry>,
    tick: AtomicU64,
}

impl ClientPool {
    fn new() -> Self {
        Self {
            entries: HashMap::new(),
            tick: AtomicU64::new(0),
        }
    }

    fn get(&self, key: &PoolKey) -> Option<Arc<PooledClient>> {
        let entry = self.entries.get(key)?;
        let tick = self.tick.fetch_add(1, Ordering::Relaxed).wrapping_add(1);
        entry.last_used.store(tick, Ordering::Relaxed);
        Some(Arc::clone(&entry.pooled))
    }

    fn insert(&mut self, key: PoolKey, pooled: Arc<PooledClient>) -> Option<Arc<PooledClient>> {
        let mut evicted = None;
        if !self.entries.contains_key(&key) && self.entries.len() >= MAX_POOLED_CLIENTS {
            if let Some(lru_key) = self
                .entries
                .iter()
                .min_by_key(|(_, e)| e.last_used.load(Ordering::Relaxed))
                .map(|(k, _)| k.clone())
            {
                evicted = self.entries.remove(&lru_key).map(|e| e.pooled);
            }
        }
        let tick = self.tick.fetch_add(1, Ordering::Relaxed).wrapping_add(1);
        if let Some(replaced) = self.entries.insert(
            key,
            PooledClientEntry {
                last_used: AtomicU64::new(tick),
                pooled,
            },
        ) {
            if evicted.is_none() {
                evicted = Some(replaced.pooled);
            }
        }
        evicted
    }

    fn drain_all(&mut self) -> Vec<Arc<PooledClient>> {
        self.entries
            .drain()
            .map(|(_, entry)| entry.pooled)
            .collect()
    }
}

type PoolFlight = tokio::sync::OnceCell<Result<Arc<PooledClient>, String>>;
type DnsFlight = tokio::sync::OnceCell<Result<(), String>>;

static CLIENT_POOL: Lazy<RwLock<ClientPool>> = Lazy::new(|| RwLock::new(ClientPool::new()));
static POOL_BUILDING: Lazy<Mutex<HashMap<PoolKey, Weak<PoolFlight>>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));
static DNS_FLIGHTS: Lazy<Mutex<HashMap<(PoolKey, String), Weak<DnsFlight>>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));
static LAST_HOST_HEAL: Lazy<Mutex<HashMap<String, Instant>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));
static RUSTLS_CONFIG: Lazy<Result<rustls::ClientConfig, ()>> = Lazy::new(|| {
    let _ = rustls::crypto::ring::default_provider().install_default();
    let provider = rustls::crypto::CryptoProvider::get_default()
        .cloned()
        .unwrap_or_else(|| Arc::new(rustls::crypto::ring::default_provider()));
    let roots = rustls::RootCertStore::from_iter(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let mut cfg = rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|_| ())?
        .with_root_certificates(roots)
        .with_no_client_auth();
    cfg.alpn_protocols = vec![b"h2".to_vec(), b"http/1.1".to_vec()];
    Ok(cfg)
});

/// Shared rustls `ClientConfig` backed by `ring` + Mozilla `webpki-roots` with HTTP/2 ALPN.
///
/// Passed via `tls_backend_preconfigured` so `reqwest 0.13` (`rustls-no-provider`) avoids
/// `aws-lc-rs` and does not invoke `rustls-platform-verifier` (which requires Android JVM/Kotlin
/// initialization and OS CA files absent in OpenHarmony sandboxes).
pub(crate) fn rustls_client_config() -> Result<rustls::ClientConfig, String> {
    RUSTLS_CONFIG
        .as_ref()
        .cloned()
        .map_err(|_| "error.httpClientBuildFailed".to_string())
}

fn build_pooled_client(
    key: &PoolKey,
    explicit_proxy: Option<&str>,
) -> Result<Arc<PooledClient>, String> {
    let resolver = Arc::new(PinnedDnsResolver::new(key.proxy_active));
    let mut builder = reqwest::Client::builder()
        .tls_backend_preconfigured(rustls_client_config()?)
        .user_agent(crate::net::UA)
        .timeout(Duration::from_secs(20))
        .connect_timeout(Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::none())
        .referer(false)
        .gzip(true)
        .tcp_nodelay(true)
        .pool_max_idle_per_host(8)
        .pool_idle_timeout(Duration::from_secs(90));
    if key.strict || (key.public_dns && !key.proxy_active) {
        builder = builder.dns_resolver(Arc::clone(&resolver));
    }
    if !key.proxy_active {
        builder = builder.no_proxy();
    } else if let Some(proxy_url) = explicit_proxy {
        if let Some(host) = url::Url::parse(proxy_url)
            .ok()
            .and_then(|u| u.host_str().map(str::to_owned))
        {
            resolver.allow_proxy_host(&host);
        }
        let proxy = reqwest::Proxy::all(proxy_url).map_err(|_| "error.proxyConfigInvalidRedacted")?;
        builder = builder.no_proxy().proxy(proxy);
    }
    let client = builder.build().map_err(|_| "error.httpClientBuildFailed".to_string())?;
    Ok(Arc::new(PooledClient {
        client: Arc::new(client),
        resolver,
    }))
}

pub(crate) async fn get_or_create_pool(
    key: PoolKey,
    explicit_proxy: Option<String>,
) -> Result<Arc<PooledClient>, String> {
    {
        let pool = CLIENT_POOL.read().unwrap_or_else(|e| e.into_inner());
        if let Some(hit) = pool.get(&key) {
            return Ok(hit);
        }
    }
    let flight = {
        let mut flights = POOL_BUILDING.lock().unwrap_or_else(|e| e.into_inner());
        flights.retain(|_, w| w.strong_count() > 0);
        if let Some(existing) = flights.get(&key).and_then(Weak::upgrade) {
            existing
        } else {
            let created = Arc::new(PoolFlight::new());
            flights.insert(key.clone(), Arc::downgrade(&created));
            created
        }
    };
    let key_build = key.clone();
    let result = flight
        .get_or_init(|| async move {
            {
                let pool = CLIENT_POOL.read().unwrap_or_else(|e| e.into_inner());
                if let Some(hit) = pool.get(&key_build) {
                    return Ok(hit);
                }
            }
            let key_blocking = key_build.clone();
            let built = tokio::task::spawn_blocking(move || {
                build_pooled_client(&key_blocking, explicit_proxy.as_deref())
            })
            .await
            .map_err(|_| "error.httpClientTaskFailed".to_string())??;
            let evicted = {
                let mut pool = CLIENT_POOL.write().unwrap_or_else(|e| e.into_inner());
                if let Some(hit) = pool.get(&key_build) {
                    return Ok(hit);
                }
                pool.insert(key_build, Arc::clone(&built))
            };
            drop(evicted);
            Ok(built)
        })
        .await
        .clone();
    if result.is_err() {
        let mut flights = POOL_BUILDING.lock().unwrap_or_else(|e| e.into_inner());
        if flights
            .get(&key)
            .and_then(Weak::upgrade)
            .is_some_and(|f| Arc::ptr_eq(&f, &flight))
        {
            flights.remove(&key);
        }
    }
    result
}

/// Single-flight host DNS pin refresh inside an existing `PooledClient` without
/// tearing down the underlying `reqwest::Client` TCP/TLS/HTTP2 connection pool.
pub(crate) async fn ensure_host_pinned<F, Fut>(
    key: &PoolKey,
    pooled: &Arc<PooledClient>,
    host: &str,
    resolve_fn: F,
) -> Result<(), String>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = Result<(Vec<SocketAddr>, Duration), String>>,
{
    if pooled
        .resolver
        .has_fresh_pin(host, Instant::now(), PIN_REFRESH_MARGIN)
    {
        return Ok(());
    }
    let norm = normalize_host(host).into_owned();
    let flight_key = (key.clone(), norm.clone());
    let flight = {
        let mut flights = DNS_FLIGHTS.lock().unwrap_or_else(|e| e.into_inner());
        flights.retain(|_, w| w.strong_count() > 0);
        if let Some(existing) = flights.get(&flight_key).and_then(Weak::upgrade) {
            existing
        } else {
            let created = Arc::new(DnsFlight::new());
            flights.insert(flight_key.clone(), Arc::downgrade(&created));
            created
        }
    };
    let resolver = Arc::clone(&pooled.resolver);
    let result = flight
        .get_or_init(|| async move {
            if resolver.has_fresh_pin(&norm, Instant::now(), PIN_REFRESH_MARGIN) {
                return Ok(());
            }
            let (addrs, ttl) = resolve_fn().await?;
            let now = Instant::now();
            if !resolver.has_fresh_pin(&norm, now, PIN_REFRESH_MARGIN) {
                resolver.insert_pin(&norm, &addrs, ttl, now);
            }
            Ok(())
        })
        .await
        .clone();
    if result.is_err() {
        let mut flights = DNS_FLIGHTS.lock().unwrap_or_else(|e| e.into_inner());
        if flights
            .get(&flight_key)
            .and_then(Weak::upgrade)
            .is_some_and(|f| Arc::ptr_eq(&f, &flight))
        {
            flights.remove(&flight_key);
        }
    }
    result
}

pub(crate) fn is_connectish_error(reason: &str) -> bool {
    reason.contains("Connect")
        || reason.contains("timed out")
        || reason.contains("refused")
        || reason.contains("dns")
        || reason.contains("InvalidContentType")
        || reason.contains("corrupt message")
        || reason.contains("NET_TIMEOUT")
        || reason.contains("NET_DNS_")
}

/// Extract the normalized host from a reqwest/transport error chain containing a URL.
pub(crate) fn extract_error_host(reason: &str) -> Option<String> {
    let idx = reason.find("://")?;
    let rest = &reason[idx + 3..];
    let mut depth = 0usize;
    let mut end = rest.len();
    for (i, ch) in rest.char_indices() {
        match ch {
            '[' => depth += 1,
            ']' if depth > 0 => depth -= 1,
            ']' => {
                end = i;
                break;
            }
            c if c.is_whitespace()
                || matches!(c, '/' | '?' | '#' | '\'' | '"' | '<' | '>' | ')' | '}' | ';' | '\\') =>
            {
                end = i;
                break;
            }
            _ => {}
        }
    }
    let authority = &rest[..end];
    let host_port = authority.rsplit('@').next().unwrap_or(authority);
    let host = if let Some(inner) = host_port.strip_prefix('[') {
        inner.split(']').next().unwrap_or("")
    } else {
        host_port.split(':').next().unwrap_or("")
    };
    let norm = normalize_host(host);
    (!norm.is_empty()).then(|| norm.into_owned())
}

/// Evict only `host` from every pooled client's DNS pin table and in-flight DNS lookups,
/// leaving all healthy hosts' TCP/TLS/HTTP2 connections and DoH clients warm.
pub(crate) fn invalidate_host_pin(host: &str) {
    let norm = normalize_host(host);
    if norm.is_empty() {
        return;
    }
    {
        let pool = CLIENT_POOL.read().unwrap_or_else(|e| e.into_inner());
        for entry in pool.entries.values() {
            entry.pooled.resolver.remove_pin(norm.as_ref());
        }
    }
    {
        let mut flights = DNS_FLIGHTS.lock().unwrap_or_else(|e| e.into_inner());
        flights.retain(|(_, h), _| h.as_str() != norm.as_ref());
    }
}

/// Per-host throttled DNS pin healing (3s cooldown per host, bounded table).
pub(crate) fn heal_host_dns(host: &str) -> bool {
    let norm = normalize_host(host);
    if norm.is_empty() {
        return false;
    }
    let now = Instant::now();
    {
        let mut last = LAST_HOST_HEAL.lock().unwrap_or_else(|e| e.into_inner());
        if last
            .get(norm.as_ref())
            .is_some_and(|t| now.saturating_duration_since(*t) < HOST_HEAL_COOLDOWN)
        {
            return false;
        }
        last.retain(|_, t| now.saturating_duration_since(*t) < HOST_HEAL_COOLDOWN * 10);
        if !last.contains_key(norm.as_ref()) && last.len() >= MAX_HOST_HEAL_ENTRIES {
            if let Some(oldest) = last
                .iter()
                .min_by_key(|(_, t)| **t)
                .map(|(k, _)| k.clone())
            {
                last.remove(&oldest);
            }
        }
        last.insert(norm.as_ref().to_owned(), now);
    }
    invalidate_host_pin(norm.as_ref());
    true
}

pub(crate) fn heal_host_for_error(reason: &str, host: &str) {
    if is_connectish_error(reason) {
        if !host.is_empty() {
            heal_host_dns(host);
        } else if let Some(extracted) = extract_error_host(reason) {
            heal_host_dns(&extracted);
        }
    }
}

/// Evict only proxy-routed client pools on proxy/tunnel failure so active direct
/// media/CDN HTTP2 pools and pinned DNS stay warm.
pub(crate) fn clear_proxy_pools() {
    let removed: Vec<Arc<PooledClient>> = {
        let mut pool = CLIENT_POOL.write().unwrap_or_else(|e| e.into_inner());
        let mut evicted = Vec::new();
        pool.entries.retain(|k, entry| {
            if k.proxy_active {
                evicted.push(Arc::clone(&entry.pooled));
                false
            } else {
                true
            }
        });
        evicted
    };
    for pooled in removed {
        pooled
            .resolver
            .pins
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
    }
    {
        let mut flights = POOL_BUILDING.lock().unwrap_or_else(|e| e.into_inner());
        flights.retain(|k, _| !k.proxy_active);
    }
    {
        let mut dns = DNS_FLIGHTS.lock().unwrap_or_else(|e| e.into_inner());
        dns.retain(|(k, _), _| !k.proxy_active);
    }
}

pub(crate) fn clear_all_pools() {
    let removed = CLIENT_POOL
        .write()
        .unwrap_or_else(|e| e.into_inner())
        .drain_all();
    for pooled in removed {
        pooled
            .resolver
            .pins
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
    }
    POOL_BUILDING.lock().unwrap_or_else(|e| e.into_inner()).clear();
    DNS_FLIGHTS.lock().unwrap_or_else(|e| e.into_inner()).clear();
    LAST_HOST_HEAL.lock().unwrap_or_else(|e| e.into_inner()).clear();
}

#[cfg(test)]
pub(crate) fn inject_pin_for_test(
    key: PoolKey,
    explicit_proxy: Option<&str>,
    host: &str,
    addrs: &[SocketAddr],
    ttl: Duration,
) {
    let pooled = {
        let hit = CLIENT_POOL.read().unwrap_or_else(|e| e.into_inner()).get(&key);
        if let Some(hit) = hit {
            hit
        } else {
            let mut pool = CLIENT_POOL.write().unwrap_or_else(|e| e.into_inner());
            if let Some(hit) = pool.get(&key) {
                hit
            } else {
                let built = build_pooled_client(&key, explicit_proxy).expect("test pooled client");
                pool.insert(key, Arc::clone(&built));
                built
            }
        }
    };
    pooled.resolver.insert_pin_raw(host, addrs, ttl, Instant::now());
}
