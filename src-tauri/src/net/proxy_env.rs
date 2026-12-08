//! Cached proxy environment & OS system proxy probes (backed by `crate::net_pool::ProxySnapshot`).

/// 手动指定代理（排查 / 公司内网用）：`HGHUBX_PROXY=http://127.0.0.1:7897`。
pub(crate) fn proxy_override() -> Option<String> {
    crate::net_pool::proxy_snapshot().proxy_override.clone()
}

/// 进程环境变量里有没有代理（reqwest 的 `system-proxy` 会自己读这些，不重复应用）。
pub(crate) fn env_proxy_set() -> bool {
    crate::net_pool::proxy_snapshot().env_proxy_set
}

pub(super) fn clear_proxy_env_cache() {
    crate::net_pool::clear_proxy_caches();
}

/// Linux 桌面（GNOME）的固定手动代理（单飞 SWR 缓存实现见 `crate::net_pool`）。
pub(crate) fn gnome_proxy() -> Option<String> {
    crate::net_pool::gnome_proxy()
}

/// 操作系统级系统代理是否已启用（Windows 注册表 / macOS scutil / Linux GNOME），只报 bool。
pub(crate) fn system_proxy_enabled() -> bool {
    crate::net_pool::proxy_snapshot().is_os_proxy_enabled()
}

