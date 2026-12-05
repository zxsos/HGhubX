//! Native RFC1918 NIC enumeration, virtual/VPN/FakeIP filtering, and 3-tier UDP discovery.
//!
//! Security boundary:
//! - Strictly filters out FakeIP (`198.18.0.0/15`), CGNAT (`100.64.0.0/10`), link-local (`169.254.0.0/16`),
//!   public IPs, and virtual/VPN/cellular adapters.
//! - Inbound and outbound LAN peers are restricted to RFC1918 IPv4 (plus `127.0.0.1` only under `#[cfg(test)]`).
//! - UDP v2 beacons never include `pairedIds`, `pair_key`, `token`, or `code`.

use serde::{Deserialize, Serialize};
use socket2::{Domain, Protocol, Socket, Type};
use std::collections::HashSet;
use std::net::{IpAddr, Ipv4Addr, SocketAddr, UdpSocket as StdUdpSocket};
use tokio::net::UdpSocket as TokioUdpSocket;

pub(crate) const PREFERRED_TCP_PORT: u16 = 17656;
pub(crate) const DISCOVERY_UDP_PORT: u16 = 17655;
pub(crate) const DISCOVERY_V1_MAGIC: &[u8] = b"HGHUBX_DISCOVER_V1";
pub(crate) const DISCOVERY_V2_PREFIX: &[u8] = b"HGHUBX_PEER_V2\n";

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct LanInterface {
    pub(crate) name: String,
    pub(crate) ip: Ipv4Addr,
    pub(crate) netmask: Ipv4Addr,
    pub(crate) broadcast: Ipv4Addr,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LanBeaconPacket {
    pub(crate) v: u8,
    #[serde(rename = "type")]
    pub(crate) msg_type: String,
    pub(crate) device_id: String,
    pub(crate) name: String,
    pub(crate) kind: String,
    pub(crate) edition: String,
    pub(crate) app_version: String,
    #[serde(default)]
    pub(crate) proto: Vec<u8>,
    pub(crate) port: u16,
    #[serde(default)]
    pub(crate) caps: Vec<String>,
}

pub(crate) fn is_rfc1918_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, _, _] = ip.octets();
    a == 10 || (a == 172 && (16..=31).contains(&b)) || (a == 192 && b == 168)
}

pub(crate) fn is_fake_ip_v4(ip: Ipv4Addr) -> bool {
    let [a, b, _, _] = ip.octets();
    a == 198 && (b == 18 || b == 19)
}

pub(crate) fn is_cgnat_v4(ip: Ipv4Addr) -> bool {
    let [a, b, _, _] = ip.octets();
    a == 100 && (64..=127).contains(&b)
}

pub(crate) fn is_link_local_v4(ip: Ipv4Addr) -> bool {
    let [a, b, _, _] = ip.octets();
    a == 169 && b == 254
}

pub(crate) fn is_allowed_lan_ipv4(ip: Ipv4Addr) -> bool {
    if is_rfc1918_ipv4(ip) {
        return true;
    }
    #[cfg(test)]
    if ip.is_loopback() {
        return true;
    }
    false
}

/// Validates inbound TCP/UDP peer source IP. Accepts RFC1918 IPv4 (and IPv4-mapped IPv6),
/// plus `127.0.0.1` strictly under `#[cfg(test)]`.
pub(crate) fn is_allowed_lan_peer_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_allowed_lan_ipv4(v4),
        IpAddr::V6(v6) => v6.to_ipv4_mapped().is_some_and(is_allowed_lan_ipv4),
    }
}

pub(crate) fn normalize_peer_ipv4(ip: IpAddr) -> Option<Ipv4Addr> {
    match ip {
        IpAddr::V4(v4) => Some(v4),
        IpAddr::V6(v6) => v6.to_ipv4_mapped(),
    }
}

pub(crate) fn is_excluded_nic_name(raw: &str) -> bool {
    let lower = raw.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return false;
    }
    const EXCLUDED_PREFIXES: &[&str] = &[
        "docker",
        "br-",
        "veth",
        "virbr",
        "vmnet",
        "vboxnet",
        "utun",
        "tun",
        "tap",
        "wg",
        "rmnet",
        "pdp_ip",
        "ccmni",
        "tailscale",
        "zt",
        "awdl",
        "llw",
        "anpi",
        "bridge",
        "lo",
        "vethernet",
    ];
    if EXCLUDED_PREFIXES.iter().any(|p| lower.starts_with(p)) {
        return true;
    }
    const EXCLUDED_CONTAINS: &[&str] = &[
        "vethernet",
        "hyper-v",
        "wsl",
        "vmware",
        "virtualbox",
        "wintun",
        "wireguard",
        "tailscale",
        "zerotier",
        "tap-windows",
        "loopback",
        "pseudo-interface",
        "mihomo",
        "sing-box",
        "clash",
    ];
    EXCLUDED_CONTAINS.iter().any(|s| lower.contains(s))
}

fn nic_priority(name: &str) -> u8 {
    let lower = name.trim().to_ascii_lowercase();
    if lower == "en0" || lower.starts_with("wlan") || lower.starts_with("wi-fi") || lower.starts_with("wl") {
        0
    } else if lower.starts_with("en") || lower.starts_with("eth") || lower.starts_with("ethernet") {
        1
    } else {
        2
    }
}

pub(crate) fn compute_broadcast(ip: Ipv4Addr, netmask: Ipv4Addr) -> Ipv4Addr {
    let mask_u32 = u32::from(netmask);
    let effective_mask = if mask_u32 == 0 {
        u32::from(Ipv4Addr::new(255, 255, 255, 0))
    } else {
        mask_u32
    };
    Ipv4Addr::from(u32::from(ip) | !effective_mask)
}

#[cfg(unix)]
fn enumerate_native_interfaces() -> Vec<LanInterface> {
    use std::ffi::CStr;

    let mut out = Vec::new();
    let mut ifap: *mut libc::ifaddrs = std::ptr::null_mut();
    // SAFETY: `getifaddrs` allocates a linked list freed unconditionally by `freeifaddrs` below.
    if unsafe { libc::getifaddrs(&mut ifap) } != 0 || ifap.is_null() {
        return out;
    }

    let mut cur = ifap;
    while !cur.is_null() {
        // SAFETY: `cur` walks the valid linked list returned by `getifaddrs`.
        let ifa = unsafe { &*cur };
        cur = ifa.ifa_next;

        let flags = ifa.ifa_flags as i64;
        let is_up = (flags & (libc::IFF_UP as i64)) != 0;
        let is_loopback = (flags & (libc::IFF_LOOPBACK as i64)) != 0;
        let has_broadcast = (flags & (libc::IFF_BROADCAST as i64)) != 0;
        let is_p2p = (flags & (libc::IFF_POINTOPOINT as i64)) != 0;
        if !is_up || is_loopback || !has_broadcast || is_p2p {
            continue;
        }
        if ifa.ifa_addr.is_null() || ifa.ifa_name.is_null() {
            continue;
        }
        // SAFETY: checked `ifa_addr != null`.
        let family = unsafe { (*ifa.ifa_addr).sa_family } as i32;
        if family != libc::AF_INET {
            continue;
        }
        // SAFETY: `ifa_name` is a NUL-terminated C string provided by the OS.
        let name = unsafe { CStr::from_ptr(ifa.ifa_name) }
            .to_string_lossy()
            .into_owned();
        if is_excluded_nic_name(&name) {
            continue;
        }

        // SAFETY: `sa_family == AF_INET`, so `ifa_addr` points to a `sockaddr_in`.
        let sa_in = unsafe { &*(ifa.ifa_addr as *const libc::sockaddr_in) };
        let ip = Ipv4Addr::from(u32::from_be(sa_in.sin_addr.s_addr));
        if !is_rfc1918_ipv4(ip) || is_fake_ip_v4(ip) || is_cgnat_v4(ip) || is_link_local_v4(ip) {
            continue;
        }

        let netmask = if !ifa.ifa_netmask.is_null()
            && (unsafe { (*ifa.ifa_netmask).sa_family } as i32) == libc::AF_INET
        {
            let nm_in = unsafe { &*(ifa.ifa_netmask as *const libc::sockaddr_in) };
            Ipv4Addr::from(u32::from_be(nm_in.sin_addr.s_addr))
        } else {
            Ipv4Addr::new(255, 255, 255, 0)
        };
        let broadcast = compute_broadcast(ip, netmask);
        out.push(LanInterface {
            name,
            ip,
            netmask,
            broadcast,
        });
    }

    // SAFETY: frees the linked list allocated by `getifaddrs`.
    unsafe { libc::freeifaddrs(ifap) };
    out
}

#[cfg(target_os = "windows")]
fn enumerate_native_interfaces() -> Vec<LanInterface> {
    use windows_sys::Win32::Foundation::{ERROR_BUFFER_OVERFLOW, ERROR_SUCCESS};
    use windows_sys::Win32::NetworkManagement::IpHelper::{
        GetAdaptersAddresses, GAA_FLAG_SKIP_ANYCAST, GAA_FLAG_SKIP_DNS_SERVER,
        GAA_FLAG_SKIP_MULTICAST, IF_TYPE_SOFTWARE_LOOPBACK, IF_TYPE_TUNNEL,
        IP_ADAPTER_ADDRESSES_LH,
    };
    use windows_sys::Win32::NetworkManagement::Ndis::IfOperStatusUp;
    use windows_sys::Win32::Networking::WinSock::{AF_INET, SOCKADDR_IN};

    unsafe fn wide_to_string(ptr: *const u16) -> String {
        if ptr.is_null() {
            return String::new();
        }
        let mut len = 0usize;
        while len < 512 && *ptr.add(len) != 0 {
            len += 1;
        }
        String::from_utf16_lossy(std::slice::from_raw_parts(ptr, len))
    }

    let mut out = Vec::new();
    let flags = GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER;
    let mut buf_len: u32 = 16 * 1024;
    let mut buf: Vec<u8> = vec![0u8; buf_len as usize];

    for _ in 0..3 {
        // SAFETY: `buf` is valid for `buf_len` bytes.
        let ret = unsafe {
            GetAdaptersAddresses(
                AF_INET as u32,
                flags,
                std::ptr::null(),
                buf.as_mut_ptr() as *mut IP_ADAPTER_ADDRESSES_LH,
                &mut buf_len,
            )
        };
        if ret == ERROR_BUFFER_OVERFLOW {
            buf.resize(buf_len as usize, 0);
            continue;
        }
        if ret != ERROR_SUCCESS {
            return out;
        }

        let mut cur = buf.as_ptr() as *const IP_ADAPTER_ADDRESSES_LH;
        while !cur.is_null() {
            // SAFETY: valid linked list inside `buf`.
            let adapter = unsafe { &*cur };
            cur = adapter.Next;

            if adapter.OperStatus != IfOperStatusUp {
                continue;
            }
            if adapter.IfType == IF_TYPE_SOFTWARE_LOOPBACK || adapter.IfType == IF_TYPE_TUNNEL {
                continue;
            }
            let friendly = unsafe { wide_to_string(adapter.FriendlyName) };
            let desc = unsafe { wide_to_string(adapter.Description) };
            if is_excluded_nic_name(&friendly) || is_excluded_nic_name(&desc) {
                continue;
            }

            let mut ua = adapter.FirstUnicastAddress;
            while !ua.is_null() {
                let addr = unsafe { &*ua };
                ua = addr.Next;
                let sa = addr.Address.lpSockaddr;
                if sa.is_null() {
                    continue;
                }
                if unsafe { (*sa).sa_family } != AF_INET {
                    continue;
                }
                let sa_in = unsafe { &*(sa as *const SOCKADDR_IN) };
                let ip = Ipv4Addr::from(u32::from_be(unsafe { sa_in.sin_addr.S_un.S_addr }));
                if !is_rfc1918_ipv4(ip)
                    || is_fake_ip_v4(ip)
                    || is_cgnat_v4(ip)
                    || is_link_local_v4(ip)
                {
                    continue;
                }
                let prefix = addr.OnLinkPrefixLength;
                let mask_u32 = if prefix == 0 || prefix > 32 {
                    u32::from(Ipv4Addr::new(255, 255, 255, 0))
                } else {
                    (!0u32).checked_shl(32 - prefix as u32).unwrap_or(0)
                };
                let netmask = Ipv4Addr::from(mask_u32);
                let broadcast = compute_broadcast(ip, netmask);
                out.push(LanInterface {
                    name: if friendly.is_empty() { desc.clone() } else { friendly.clone() },
                    ip,
                    netmask,
                    broadcast,
                });
            }
        }
        break;
    }
    out
}

#[cfg(not(any(unix, target_os = "windows")))]
fn enumerate_native_interfaces() -> Vec<LanInterface> {
    Vec::new()
}

fn fallback_rfc1918_interfaces() -> Vec<LanInterface> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for target in ["192.168.1.1:80", "192.168.0.1:80", "10.0.0.1:80", "172.16.0.1:80"] {
        if let Ok(sock) = StdUdpSocket::bind("0.0.0.0:0") {
            if sock.connect(target).is_ok() {
                if let Ok(addr) = sock.local_addr() {
                    if let IpAddr::V4(ip) = addr.ip() {
                        if is_rfc1918_ipv4(ip) && seen.insert(ip) {
                            let netmask = Ipv4Addr::new(255, 255, 255, 0);
                            out.push(LanInterface {
                                name: "lan".into(),
                                ip,
                                netmask,
                                broadcast: compute_broadcast(ip, netmask),
                            });
                        }
                    }
                }
            }
        }
    }
    out
}

pub(crate) fn enumerate_lan_interfaces() -> Vec<LanInterface> {
    let mut list = enumerate_native_interfaces();
    if list.is_empty() {
        list = fallback_rfc1918_interfaces();
    }
    filter_and_sort_interfaces(list)
}

pub(crate) fn filter_and_sort_interfaces(mut list: Vec<LanInterface>) -> Vec<LanInterface> {
    list.retain(|iface| {
        is_rfc1918_ipv4(iface.ip)
            && !is_fake_ip_v4(iface.ip)
            && !is_cgnat_v4(iface.ip)
            && !is_link_local_v4(iface.ip)
            && !is_excluded_nic_name(&iface.name)
    });
    list.sort_by(|a, b| {
        nic_priority(&a.name)
            .cmp(&nic_priority(&b.name))
            .then_with(|| a.ip.cmp(&b.ip))
    });
    let mut seen = HashSet::new();
    list.retain(|iface| seen.insert(iface.ip));
    list
}

pub(crate) fn detect_lan_ipv4s() -> Vec<String> {
    enumerate_lan_interfaces()
        .into_iter()
        .map(|i| i.ip.to_string())
        .collect()
}

pub(crate) fn detect_lan_ipv4() -> String {
    detect_lan_ipv4s()
        .into_iter()
        .next()
        .unwrap_or_else(|| Ipv4Addr::LOCALHOST.to_string())
}

pub(crate) fn encode_v2_beacon(packet: &LanBeaconPacket) -> Result<Vec<u8>, String> {
    let json = serde_json::to_vec(packet).map_err(|_| "编码局域网广播包失败".to_string())?;
    let mut out = Vec::with_capacity(DISCOVERY_V2_PREFIX.len() + json.len());
    out.extend_from_slice(DISCOVERY_V2_PREFIX);
    out.extend_from_slice(&json);
    Ok(out)
}

pub(crate) fn decode_v2_beacon(buf: &[u8]) -> Option<LanBeaconPacket> {
    let rest = buf.strip_prefix(DISCOVERY_V2_PREFIX)?;
    let pkt: LanBeaconPacket = serde_json::from_slice(rest).ok()?;
    if pkt.v != 2 || pkt.device_id.trim().is_empty() || pkt.device_id.len() > 64 {
        return None;
    }
    if pkt.msg_type != "bye" && pkt.port < 1024 {
        return None;
    }
    Some(pkt)
}

pub(crate) fn bind_udp_discovery_socket(preferred_port: u16) -> Result<TokioUdpSocket, String> {
    let try_bind = |port: u16| -> Result<TokioUdpSocket, std::io::Error> {
        let sock = Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::UDP))?;
        let _ = sock.set_reuse_address(true);
        let _ = sock.set_broadcast(true);
        let addr = SocketAddr::from((Ipv4Addr::UNSPECIFIED, port));
        sock.bind(&addr.into())?;
        sock.set_nonblocking(true)?;
        let std_sock: StdUdpSocket = sock.into();
        TokioUdpSocket::from_std(std_sock)
    };
    if preferred_port > 0 {
        if let Ok(sock) = try_bind(preferred_port) {
            return Ok(sock);
        }
    }
    try_bind(0).map_err(|e| format!("绑定局域网发现端口失败：{}", crate::net::redact_error_proxy_auth(&e.to_string())))
}

/// Checks whether a socket error indicates OS local-network permission denial (Apple macOS 15+ / iOS).
pub(crate) fn classify_local_network_error(err: &std::io::Error) -> Option<String> {
    let raw = err.raw_os_error();
    let denied = err.kind() == std::io::ErrorKind::PermissionDenied
        || matches!(raw, Some(1 | 13 | 65)); // EPERM(1), EACCES(13), EHOSTUNREACH(65 on Darwin)
    if denied {
        #[cfg(target_os = "macos")]
        return Some("系统已阻止本地网络访问，请在「系统设置 → 隐私与安全性 → 本地网络」中允许 HGhubX".into());
        #[cfg(target_os = "ios")]
        return Some("系统已阻止本地网络访问，请在「设置 → 隐私与安全性 → 本地网络」中允许 HGhubX".into());
        #[cfg(not(any(target_os = "macos", target_os = "ios")))]
        return Some("本地网络访问受限，请检查系统防火墙或局域网权限".into());
    }
    None
}

/// Sends a single discovery pulse across the 3-tier strategy:
/// - Non-iOS: per-NIC RFC1918 directed broadcast (bypassing VPN default route) + 255.255.255.255
/// - All platforms: unicast to known paired peers' `last_ip:17655`
/// - iOS: rate-limited `/24` unicast UDP sweep on active physical Wi-Fi interface (TN3179 compliant)
pub(crate) async fn send_discovery_pulse(
    udp: &TokioUdpSocket,
    v2_probe: &[u8],
    known_peer_ips: &[Ipv4Addr],
    include_v1_probe: bool,
) -> Option<String> {
    let nics = enumerate_lan_interfaces();
    let mut local_net_err: Option<String> = None;

    // Tier (a): Non-iOS per-NIC directed broadcast + limited broadcast.
    #[cfg(not(target_os = "ios"))]
    {
        let global_bcast = SocketAddr::from((Ipv4Addr::BROADCAST, DISCOVERY_UDP_PORT));
        if let Err(e) = udp.send_to(v2_probe, global_bcast).await {
            if local_net_err.is_none() {
                local_net_err = classify_local_network_error(&e);
            }
        }
        if include_v1_probe {
            let _ = udp.send_to(DISCOVERY_V1_MAGIC, global_bcast).await;
        }

        for nic in &nics {
            let dst = SocketAddr::from((nic.broadcast, DISCOVERY_UDP_PORT));
            // Bind source IP so OS routes broadcast onto the physical LAN NIC instead of VPN TUN.
            let per_nic_sent = match Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::UDP)) {
                Ok(s) => {
                    let _ = s.set_broadcast(true);
                    let src = SocketAddr::from((nic.ip, 0));
                    if s.bind(&src.into()).is_ok() && s.set_nonblocking(true).is_ok() {
                        if let Ok(tokio_s) = TokioUdpSocket::from_std(StdUdpSocket::from(s)) {
                            let r = tokio_s.send_to(v2_probe, dst).await;
                            if include_v1_probe {
                                let _ = tokio_s.send_to(DISCOVERY_V1_MAGIC, dst).await;
                            }
                            if let Err(e) = r {
                                if local_net_err.is_none() {
                                    local_net_err = classify_local_network_error(&e);
                                }
                            }
                            true
                        } else {
                            false
                        }
                    } else {
                        false
                    }
                }
                Err(_) => false,
            };
            if !per_nic_sent {
                let _ = udp.send_to(v2_probe, dst).await;
                if include_v1_probe {
                    let _ = udp.send_to(DISCOVERY_V1_MAGIC, dst).await;
                }
            }
        }
    }

    // Tier (b1): Symmetric unicast probe to all saved paired peers' `last_ip:17655`.
    let mut probed_ips: HashSet<Ipv4Addr> = HashSet::new();
    for &ip in known_peer_ips {
        if is_rfc1918_ipv4(ip) && probed_ips.insert(ip) {
            let dst = SocketAddr::from((ip, DISCOVERY_UDP_PORT));
            if let Err(e) = udp.send_to(v2_probe, dst).await {
                if local_net_err.is_none() {
                    local_net_err = classify_local_network_error(&e);
                }
            }
            if include_v1_probe {
                let _ = udp.send_to(DISCOVERY_V1_MAGIC, dst).await;
            }
        }
    }

    // Tier (b2): iOS rate-limited /24 unicast sweep on active physical Wi-Fi NIC (~300ms for 254 hosts).
    #[cfg(target_os = "ios")]
    {
        if let Some(primary) = nics.first() {
            let [a, b, c, self_d] = primary.ip.octets();
            let mut batch_count = 0u32;
            for host in 1u8..=254u8 {
                if host == self_d {
                    continue;
                }
                let target_ip = Ipv4Addr::new(a, b, c, host);
                if probed_ips.contains(&target_ip) {
                    continue;
                }
                let dst = SocketAddr::from((target_ip, DISCOVERY_UDP_PORT));
                if let Err(e) = udp.send_to(v2_probe, dst).await {
                    if let Some(msg) = classify_local_network_error(&e) {
                        local_net_err = Some(msg);
                        break;
                    }
                }
                batch_count += 1;
                if batch_count % 16 == 0 {
                    tokio::time::sleep(std::time::Duration::from_millis(18)).await;
                }
            }
        }
    }

    local_net_err
}

pub(crate) async fn send_bye_burst(udp: &TokioUdpSocket, bye_pkt: &[u8], peer_ips: &[Ipv4Addr]) {
    let nics = enumerate_lan_interfaces();
    for _ in 0..2 {
        #[cfg(not(target_os = "ios"))]
        {
            let _ = udp
                .send_to(bye_pkt, SocketAddr::from((Ipv4Addr::BROADCAST, DISCOVERY_UDP_PORT)))
                .await;
            for nic in &nics {
                let _ = udp
                    .send_to(bye_pkt, SocketAddr::from((nic.broadcast, DISCOVERY_UDP_PORT)))
                    .await;
            }
        }
        #[cfg(target_os = "ios")]
        let _ = &nics;

        for &ip in peer_ips {
            if is_rfc1918_ipv4(ip) {
                let _ = udp
                    .send_to(bye_pkt, SocketAddr::from((ip, DISCOVERY_UDP_PORT)))
                    .await;
            }
        }
        tokio::time::sleep(std::time::Duration::from_millis(30)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rfc1918_fakeip_and_virtual_nic_filtering() {
        // RFC1918 accepted
        assert!(is_rfc1918_ipv4(Ipv4Addr::new(10, 0, 0, 5)));
        assert!(is_rfc1918_ipv4(Ipv4Addr::new(172, 16, 1, 2)));
        assert!(is_rfc1918_ipv4(Ipv4Addr::new(172, 31, 255, 1)));
        assert!(is_rfc1918_ipv4(Ipv4Addr::new(192, 168, 1, 42)));

        // Non-RFC1918 / FakeIP / CGNAT / Link-local rejected
        assert!(!is_rfc1918_ipv4(Ipv4Addr::new(198, 18, 0, 1)));
        assert!(!is_rfc1918_ipv4(Ipv4Addr::new(198, 19, 10, 2)));
        assert!(is_fake_ip_v4(Ipv4Addr::new(198, 18, 0, 1)));
        assert!(!is_rfc1918_ipv4(Ipv4Addr::new(100, 64, 0, 1)));
        assert!(!is_rfc1918_ipv4(Ipv4Addr::new(169, 254, 1, 2)));
        assert!(!is_rfc1918_ipv4(Ipv4Addr::new(8, 8, 8, 8)));
        assert!(!is_rfc1918_ipv4(Ipv4Addr::new(172, 32, 0, 1)));

        // Virtual / VPN / cellular adapters excluded
        for bad in [
            "docker0",
            "br-a1b2c3",
            "veth1234",
            "virbr0",
            "vmnet8",
            "vboxnet0",
            "utun3",
            "tun0",
            "wg0",
            "rmnet_data0",
            "pdp_ip0",
            "vEthernet (WSL)",
            "Tailscale",
            "Clash Meta TUN",
        ] {
            assert!(is_excluded_nic_name(bad), "should exclude {bad}");
        }
        for good in ["en0", "wlan0", "eth0", "enp3s0", "Wi-Fi", "Ethernet"] {
            assert!(!is_excluded_nic_name(good), "should allow {good}");
        }

        // Interface filtering + sorting prioritizes physical Wi-Fi/Ethernet and drops FakeIP/Docker
        let filtered = filter_and_sort_interfaces(vec![
            LanInterface {
                name: "docker0".into(),
                ip: Ipv4Addr::new(172, 17, 0, 1),
                netmask: Ipv4Addr::new(255, 255, 0, 0),
                broadcast: Ipv4Addr::new(172, 17, 255, 255),
            },
            LanInterface {
                name: "utun2".into(),
                ip: Ipv4Addr::new(198, 18, 0, 1),
                netmask: Ipv4Addr::new(255, 254, 0, 0),
                broadcast: Ipv4Addr::new(198, 19, 255, 255),
            },
            LanInterface {
                name: "eth0".into(),
                ip: Ipv4Addr::new(192, 168, 50, 12),
                netmask: Ipv4Addr::new(255, 255, 255, 0),
                broadcast: Ipv4Addr::new(192, 168, 50, 255),
            },
            LanInterface {
                name: "en0".into(),
                ip: Ipv4Addr::new(192, 168, 1, 88),
                netmask: Ipv4Addr::new(255, 255, 255, 0),
                broadcast: Ipv4Addr::new(192, 168, 1, 255),
            },
        ]);
        assert_eq!(filtered.len(), 2);
        assert_eq!(filtered[0].name, "en0");
        assert_eq!(filtered[1].name, "eth0");
        assert_eq!(
            compute_broadcast(Ipv4Addr::new(10, 12, 3, 4), Ipv4Addr::new(255, 255, 0, 0)),
            Ipv4Addr::new(10, 12, 255, 255)
        );
    }

    #[test]
    fn inbound_peer_ip_rejects_public_fakeip_cgnat() {
        assert!(is_allowed_lan_peer_ip(IpAddr::V4(Ipv4Addr::new(192, 168, 1, 20))));
        assert!(is_allowed_lan_peer_ip(IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)))); // allowed under cfg(test)
        assert!(!is_allowed_lan_peer_ip(IpAddr::V4(Ipv4Addr::new(198, 18, 0, 1))));
        assert!(!is_allowed_lan_peer_ip(IpAddr::V4(Ipv4Addr::new(100, 64, 1, 1))));
        assert!(!is_allowed_lan_peer_ip(IpAddr::V4(Ipv4Addr::new(169, 254, 1, 1))));
        assert!(!is_allowed_lan_peer_ip(IpAddr::V4(Ipv4Addr::new(1, 1, 1, 1))));
    }
}
