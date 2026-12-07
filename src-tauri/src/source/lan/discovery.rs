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

fn is_false(value: &bool) -> bool {
    !*value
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
    #[serde(default, skip_serializing_if = "is_false")]
    pub(crate) background_only: bool,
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
        "vpn",
        "ipsec",
        "xfrm",
        "iwlan",
        "epdg",
        "p2p",
        "clat",
        "v4-",
        "sit",
        "gre",
        "ip6tnl",
        "vti",
        "rmnet",
        "seth_lte",
        "pdp_ip",
        "ccmni",
        "tailscale",
        "zt",
        "awdl",
        "llw",
        "anpi",
        "bridge",
        "lo",
        "ppp",
        "dummy",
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
        "vpn",
        "rmnet",
        "ccmni",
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

fn rfc1918_priority(ip: Ipv4Addr) -> u8 {
    match ip.octets() {
        [192, 168, ..] => 0,
        [10, ..] => 1,
        _ => 2,
    }
}

/// Rejects `/30` (`255.255.255.252`), `/31` (`255.255.255.254`), and `/32` (`255.255.255.255`)
/// subnets: a `/30` only holds 2 host addresses (gateway + 1 client, impossible for a multi-device
/// LAN) and `/30`–`/32` is the standard signature of Android/desktop VPN TUN interfaces
/// (e.g. `172.17.1.1/30`, `172.19.0.1/30`, `10.0.0.2/32`).
pub(crate) fn is_point_to_point_netmask(netmask: Ipv4Addr) -> bool {
    u32::from(netmask) >= 0xffff_fffc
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
fn iface_flags_allow_lan(flags: i64) -> bool {
    // On Android 11+ (targetSdk >= 30), SELinux denies `RTM_GETLINK`, so Bionic's
    // `getifaddrs()` may return `AF_INET` entries with `ifa_flags == 0`. When flags
    // are unavailable even after `SIOCGIFFLAGS`, keep the entry and rely on RFC1918
    // + loopback + virtual-NIC name filtering instead of dropping `wlan0`/`eth0`.
    if flags == 0 {
        return true;
    }
    let is_up = (flags & (libc::IFF_UP as i64)) != 0;
    let is_loopback = (flags & (libc::IFF_LOOPBACK as i64)) != 0;
    let is_p2p = (flags & (libc::IFF_POINTOPOINT as i64)) != 0;
    is_up && !is_loopback && !is_p2p
}

#[cfg(any(target_os = "linux", target_os = "android"))]
struct OwnedRawFd(libc::c_int);

#[cfg(any(target_os = "linux", target_os = "android"))]
impl OwnedRawFd {
    fn open_inet_dgram() -> Option<Self> {
        // SAFETY: creating an AF_INET UDP socket for read-only interface ioctls.
        let fd = unsafe { libc::socket(libc::AF_INET, libc::SOCK_DGRAM | libc::SOCK_CLOEXEC, 0) };
        if fd >= 0 {
            Some(Self(fd))
        } else {
            None
        }
    }

    fn as_raw(&self) -> libc::c_int {
        self.0
    }
}

#[cfg(any(target_os = "linux", target_os = "android"))]
impl Drop for OwnedRawFd {
    fn drop(&mut self) {
        if self.0 >= 0 {
            // SAFETY: `self.0` is an owned file descriptor.
            unsafe {
                libc::close(self.0);
            }
        }
    }
}

#[cfg(any(target_os = "linux", target_os = "android"))]
#[allow(clippy::unnecessary_cast)]
fn make_ifreq(name: &str) -> Option<libc::ifreq> {
    let bytes = name.as_bytes();
    if bytes.is_empty() || bytes.len() >= libc::IFNAMSIZ {
        return None;
    }
    // SAFETY: `libc::ifreq` is a plain C struct; zero-initialization is valid.
    let mut ifr: libc::ifreq = unsafe { std::mem::zeroed() };
    for (idx, &b) in bytes.iter().enumerate() {
        ifr.ifr_name[idx] = b as libc::c_char;
    }
    Some(ifr)
}

#[cfg(any(target_os = "linux", target_os = "android"))]
#[allow(clippy::unnecessary_cast)]
fn query_iface_flags(fd: libc::c_int, name: &str) -> Option<i64> {
    let mut ifr = make_ifreq(name)?;
    // SAFETY: `fd` is a valid AF_INET socket and `ifr` is a NUL-terminated `ifreq`.
    if unsafe { libc::ioctl(fd, libc::SIOCGIFFLAGS as libc::Ioctl, &mut ifr) } == 0 {
        // SAFETY: kernel wrote `ifru_flags` on `SIOCGIFFLAGS` success.
        Some(unsafe { ifr.ifr_ifru.ifru_flags as i64 })
    } else {
        None
    }
}

#[cfg(any(target_os = "linux", target_os = "android"))]
#[allow(clippy::unnecessary_cast)]
fn query_iface_netmask(fd: libc::c_int, name: &str) -> Option<Ipv4Addr> {
    let mut ifr = make_ifreq(name)?;
    // SAFETY: `fd` is a valid AF_INET socket and `ifr` is a NUL-terminated `ifreq`.
    if unsafe { libc::ioctl(fd, libc::SIOCGIFNETMASK as libc::Ioctl, &mut ifr) } != 0 {
        return None;
    }
    // SAFETY: kernel wrote `ifru_netmask` on `SIOCGIFNETMASK` success.
    let sa = unsafe { ifr.ifr_ifru.ifru_netmask };
    if sa.sa_family as i32 != libc::AF_INET {
        return None;
    }
    // SAFETY: `sa_family == AF_INET`, so `sa` holds a `sockaddr_in`.
    let sa_in = unsafe { *(&sa as *const libc::sockaddr as *const libc::sockaddr_in) };
    Some(Ipv4Addr::from(u32::from_be(sa_in.sin_addr.s_addr)))
}

#[cfg(any(target_os = "linux", target_os = "android"))]
fn prefix_len_to_netmask(prefix: u8) -> Ipv4Addr {
    if prefix == 0 || prefix > 32 {
        Ipv4Addr::new(255, 255, 255, 0)
    } else {
        Ipv4Addr::from((!0u32).checked_shl(32 - prefix as u32).unwrap_or(0))
    }
}

#[cfg(unix)]
fn enumerate_getifaddrs_interfaces(excluded_ips: &mut HashSet<Ipv4Addr>) -> Vec<LanInterface> {
    use std::ffi::CStr;

    let mut out = Vec::new();
    let mut ifap: *mut libc::ifaddrs = std::ptr::null_mut();
    // SAFETY: `getifaddrs` allocates a linked list freed unconditionally by `freeifaddrs` below.
    if unsafe { libc::getifaddrs(&mut ifap) } != 0 || ifap.is_null() {
        return out;
    }

    #[cfg(any(target_os = "linux", target_os = "android"))]
    let mut ioctl_sock: Option<OwnedRawFd> = None;

    let mut cur = ifap;
    while !cur.is_null() {
        // SAFETY: `cur` walks the valid linked list returned by `getifaddrs`.
        let ifa = unsafe { &*cur };
        cur = ifa.ifa_next;

        if ifa.ifa_addr.is_null() || ifa.ifa_name.is_null() {
            continue;
        }
        // SAFETY: checked `ifa_addr != null`.
        let family = unsafe { (*ifa.ifa_addr).sa_family } as i32;
        if family != libc::AF_INET {
            continue;
        }
        // SAFETY: `sa_family == AF_INET`, so `ifa_addr` points to a `sockaddr_in`.
        let sa_in = unsafe { &*(ifa.ifa_addr as *const libc::sockaddr_in) };
        let ip = Ipv4Addr::from(u32::from_be(sa_in.sin_addr.s_addr));
        if ip.is_loopback()
            || !is_rfc1918_ipv4(ip)
            || is_fake_ip_v4(ip)
            || is_cgnat_v4(ip)
            || is_link_local_v4(ip)
        {
            continue;
        }
        // SAFETY: `ifa_name` is a NUL-terminated C string provided by the OS.
        let name = unsafe { CStr::from_ptr(ifa.ifa_name) }
            .to_string_lossy()
            .into_owned();
        if is_excluded_nic_name(&name) {
            excluded_ips.insert(ip);
            continue;
        }

        #[cfg(any(target_os = "linux", target_os = "android"))]
        let flags = {
            let raw_flags = ifa.ifa_flags as i64;
            if raw_flags == 0 {
                if ioctl_sock.is_none() {
                    ioctl_sock = OwnedRawFd::open_inet_dgram();
                }
                ioctl_sock
                    .as_ref()
                    .and_then(|sock| query_iface_flags(sock.as_raw(), &name))
                    .unwrap_or(0)
            } else {
                raw_flags
            }
        };
        #[cfg(not(any(target_os = "linux", target_os = "android")))]
        let flags = ifa.ifa_flags as i64;
        if !iface_flags_allow_lan(flags) {
            excluded_ips.insert(ip);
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
        if is_point_to_point_netmask(netmask) {
            excluded_ips.insert(ip);
            continue;
        }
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

#[cfg(any(target_os = "linux", target_os = "android"))]
#[allow(clippy::unnecessary_cast)]
fn enumerate_siocgifconf_interfaces(excluded_ips: &mut HashSet<Ipv4Addr>) -> Vec<LanInterface> {
    let mut out = Vec::new();
    let Some(sock) = OwnedRawFd::open_inet_dgram() else {
        return out;
    };
    let mut cap = 32usize;
    let ifreq_size = std::mem::size_of::<libc::ifreq>();
    if ifreq_size == 0 {
        return out;
    }
    let (buf, count) = loop {
        // SAFETY: zeroed `libc::ifreq` elements are valid for kernel writes.
        let mut buf: Vec<libc::ifreq> = (0..cap).map(|_| unsafe { std::mem::zeroed() }).collect();
        let byte_len = (cap * ifreq_size).min(libc::c_int::MAX as usize) as libc::c_int;
        let mut ifc = libc::ifconf {
            ifc_len: byte_len,
            ifc_ifcu: libc::__c_anonymous_ifc_ifcu {
                ifcu_req: buf.as_mut_ptr(),
            },
        };
        // SAFETY: `buf` is valid for `byte_len` bytes.
        if unsafe { libc::ioctl(sock.as_raw(), libc::SIOCGIFCONF as libc::Ioctl, &mut ifc) } != 0 {
            return out;
        }
        let written = ifc.ifc_len.max(0) as usize;
        if written + ifreq_size >= byte_len as usize && cap < 512 {
            cap *= 2;
            continue;
        }
        let count = (written / ifreq_size).min(buf.len());
        break (buf, count);
    };

    for ifr in &buf[..count] {
        // SAFETY: kernel populated `ifru_addr` for each returned entry.
        let sa = unsafe { ifr.ifr_ifru.ifru_addr };
        if sa.sa_family as i32 != libc::AF_INET {
            continue;
        }
        // SAFETY: `sa_family == AF_INET`, so `sa` holds a `sockaddr_in`.
        let sa_in = unsafe { *(&sa as *const libc::sockaddr as *const libc::sockaddr_in) };
        let ip = Ipv4Addr::from(u32::from_be(sa_in.sin_addr.s_addr));
        if ip.is_loopback()
            || !is_rfc1918_ipv4(ip)
            || is_fake_ip_v4(ip)
            || is_cgnat_v4(ip)
            || is_link_local_v4(ip)
        {
            continue;
        }
        let raw_name = &ifr.ifr_name;
        let name_len = raw_name.iter().position(|&c| c == 0).unwrap_or(raw_name.len());
        let name_bytes: Vec<u8> = raw_name[..name_len].iter().map(|&c| c as u8).collect();
        let name = String::from_utf8_lossy(&name_bytes).into_owned();
        if name.is_empty() {
            continue;
        }
        if is_excluded_nic_name(&name) {
            excluded_ips.insert(ip);
            continue;
        }
        let flags = query_iface_flags(sock.as_raw(), &name).unwrap_or(0);
        if !iface_flags_allow_lan(flags) {
            excluded_ips.insert(ip);
            continue;
        }
        let netmask =
            query_iface_netmask(sock.as_raw(), &name).unwrap_or(Ipv4Addr::new(255, 255, 255, 0));
        if is_point_to_point_netmask(netmask) {
            excluded_ips.insert(ip);
            continue;
        }
        let broadcast = compute_broadcast(ip, netmask);
        out.push(LanInterface {
            name,
            ip,
            netmask,
            broadcast,
        });
    }
    out
}

/// Netlink `RTM_GETADDR`-only IPv4 fallback: avoids `RTM_GETLINK` (blocked by Android 11+
/// SELinux for `targetSdk >= 30`) so physical Wi-Fi/Ethernet addresses remain discoverable
/// even on ROMs where both `getifaddrs()` and `SIOCGIFCONF` are restricted.
#[cfg(any(target_os = "linux", target_os = "android"))]
fn enumerate_netlink_rtm_getaddr_interfaces(
    excluded_ips: &mut HashSet<Ipv4Addr>,
) -> Vec<LanInterface> {
    #[repr(C)]
    struct NlAddrReq {
        nlmsg_len: u32,
        nlmsg_type: u16,
        nlmsg_flags: u16,
        nlmsg_seq: u32,
        nlmsg_pid: u32,
        ifa_family: u8,
        ifa_prefixlen: u8,
        ifa_flags: u8,
        ifa_scope: u8,
        ifa_index: u32,
    }

    #[repr(C)]
    struct SockAddrNl {
        nl_family: u16,
        nl_pad: u16,
        nl_pid: u32,
        nl_groups: u32,
    }

    const NETLINK_ROUTE_PROTO: libc::c_int = 0;
    const NLM_F_REQUEST_FLAG: u16 = 0x0001;
    const NLM_F_DUMP_FLAG: u16 = 0x0100 | 0x0200;
    const RTM_NEWADDR_TYPE: u16 = 20;
    const RTM_GETADDR_TYPE: u16 = 22;
    const NLMSG_ERROR_TYPE: u16 = 2;
    const NLMSG_DONE_TYPE: u16 = 3;
    const IFA_ADDRESS_TYPE: u16 = 1;
    const IFA_LOCAL_TYPE: u16 = 2;
    const IFA_LABEL_TYPE: u16 = 3;

    let mut out = Vec::new();
    // SAFETY: creating a NETLINK_ROUTE socket for read-only `RTM_GETADDR`.
    let raw_fd = unsafe {
        libc::socket(
            libc::AF_NETLINK,
            libc::SOCK_DGRAM | libc::SOCK_CLOEXEC,
            NETLINK_ROUTE_PROTO,
        )
    };
    if raw_fd < 0 {
        return out;
    }
    let nl_sock = OwnedRawFd(raw_fd);
    let tv = libc::timeval {
        tv_sec: 0,
        tv_usec: 150_000,
    };
    // SAFETY: setting a bounded receive timeout on our owned socket.
    unsafe {
        libc::setsockopt(
            nl_sock.as_raw(),
            libc::SOL_SOCKET,
            libc::SO_RCVTIMEO,
            &tv as *const libc::timeval as *const libc::c_void,
            std::mem::size_of::<libc::timeval>() as libc::socklen_t,
        );
    }

    let req = NlAddrReq {
        nlmsg_len: std::mem::size_of::<NlAddrReq>() as u32,
        nlmsg_type: RTM_GETADDR_TYPE,
        nlmsg_flags: NLM_F_REQUEST_FLAG | NLM_F_DUMP_FLAG,
        nlmsg_seq: 1,
        nlmsg_pid: 0,
        ifa_family: libc::AF_INET as u8,
        ifa_prefixlen: 0,
        ifa_flags: 0,
        ifa_scope: 0,
        ifa_index: 0,
    };
    let dst = SockAddrNl {
        nl_family: libc::AF_NETLINK as u16,
        nl_pad: 0,
        nl_pid: 0,
        nl_groups: 0,
    };
    // SAFETY: `req` and `dst` are valid C-layout structs with matching lengths.
    let sent = unsafe {
        libc::sendto(
            nl_sock.as_raw(),
            &req as *const NlAddrReq as *const libc::c_void,
            std::mem::size_of::<NlAddrReq>(),
            0,
            &dst as *const SockAddrNl as *const libc::sockaddr,
            std::mem::size_of::<SockAddrNl>() as libc::socklen_t,
        )
    };
    if sent < 0 {
        return out;
    }

    let ioctl_sock = OwnedRawFd::open_inet_dgram();
    let mut buf = [0u8; 8192];
    for _ in 0..32 {
        // SAFETY: `buf` is a valid writable byte array of length 8192.
        let n = unsafe {
            libc::recv(
                nl_sock.as_raw(),
                buf.as_mut_ptr() as *mut libc::c_void,
                buf.len(),
                0,
            )
        };
        if n <= 0 {
            break;
        }
        let data = &buf[..(n as usize).min(buf.len())];
        let mut offset = 0usize;
        let mut done = false;
        while offset + 16 <= data.len() {
            let nlmsg_len = u32::from_ne_bytes([
                data[offset],
                data[offset + 1],
                data[offset + 2],
                data[offset + 3],
            ]) as usize;
            let nlmsg_type = u16::from_ne_bytes([data[offset + 4], data[offset + 5]]);
            if nlmsg_len < 16 || offset + nlmsg_len > data.len() {
                done = true;
                break;
            }
            if nlmsg_type == NLMSG_DONE_TYPE || nlmsg_type == NLMSG_ERROR_TYPE {
                done = true;
                break;
            }
            if nlmsg_type == RTM_NEWADDR_TYPE && nlmsg_len >= 24 {
                let payload = &data[offset + 16..offset + nlmsg_len];
                let ifa_family = payload[0] as i32;
                let ifa_prefixlen = payload[1];
                let ifa_index = u32::from_ne_bytes([payload[4], payload[5], payload[6], payload[7]]);
                if ifa_family == libc::AF_INET {
                    let mut local_ip: Option<Ipv4Addr> = None;
                    let mut addr_ip: Option<Ipv4Addr> = None;
                    let mut label: Option<String> = None;
                    let mut attr_off = 8usize;
                    while attr_off + 4 <= payload.len() {
                        let rta_len = u16::from_ne_bytes([payload[attr_off], payload[attr_off + 1]]) as usize;
                        let rta_type = u16::from_ne_bytes([payload[attr_off + 2], payload[attr_off + 3]]) & 0x3fff;
                        if rta_len < 4 || attr_off + rta_len > payload.len() {
                            break;
                        }
                        let val = &payload[attr_off + 4..attr_off + rta_len];
                        match rta_type {
                            IFA_LOCAL_TYPE if val.len() >= 4 => {
                                local_ip = Some(Ipv4Addr::new(val[0], val[1], val[2], val[3]));
                            }
                            IFA_ADDRESS_TYPE if val.len() >= 4 => {
                                addr_ip = Some(Ipv4Addr::new(val[0], val[1], val[2], val[3]));
                            }
                            IFA_LABEL_TYPE => {
                                let nul = val.iter().position(|&b| b == 0).unwrap_or(val.len());
                                let s = String::from_utf8_lossy(&val[..nul]).into_owned();
                                if !s.is_empty() {
                                    label = Some(s);
                                }
                            }
                            _ => {}
                        }
                        let aligned = (rta_len + 3) & !3;
                        if aligned == 0 {
                            break;
                        }
                        attr_off = attr_off.saturating_add(aligned);
                    }

                    if let Some(ip) = local_ip.or(addr_ip) {
                        if !ip.is_loopback()
                            && is_rfc1918_ipv4(ip)
                            && !is_fake_ip_v4(ip)
                            && !is_cgnat_v4(ip)
                            && !is_link_local_v4(ip)
                        {
                            let name = label.unwrap_or_else(|| {
                                let mut name_buf = [0; libc::IFNAMSIZ];
                                // SAFETY: `name_buf` has size `IFNAMSIZ` as required by `if_indextoname`.
                                let ptr = unsafe {
                                    libc::if_indextoname(ifa_index, name_buf.as_mut_ptr())
                                };
                                if ptr.is_null() {
                                    String::new()
                                } else {
                                    // SAFETY: `if_indextoname` NUL-terminates `name_buf` on success.
                                    unsafe { std::ffi::CStr::from_ptr(ptr) }
                                        .to_string_lossy()
                                        .into_owned()
                                }
                            });
                            if is_excluded_nic_name(&name) {
                                excluded_ips.insert(ip);
                            } else {
                                let flags = ioctl_sock
                                    .as_ref()
                                    .and_then(|s| query_iface_flags(s.as_raw(), &name))
                                    .unwrap_or(0);
                                let netmask = prefix_len_to_netmask(ifa_prefixlen);
                                if !iface_flags_allow_lan(flags)
                                    || is_point_to_point_netmask(netmask)
                                {
                                    excluded_ips.insert(ip);
                                } else {
                                    let broadcast = compute_broadcast(ip, netmask);
                                    out.push(LanInterface {
                                        name: if name.is_empty() { "lan".into() } else { name },
                                        ip,
                                        netmask,
                                        broadcast,
                                    });
                                }
                            }
                        }
                    }
                }
            }
            let aligned = (nlmsg_len + 3) & !3;
            if aligned == 0 {
                break;
            }
            offset = offset.saturating_add(aligned);
        }
        if done {
            break;
        }
    }
    out
}

#[cfg(unix)]
fn enumerate_native_interfaces() -> (Vec<LanInterface>, HashSet<Ipv4Addr>) {
    let mut excluded_ips = HashSet::new();
    let list = enumerate_getifaddrs_interfaces(&mut excluded_ips);
    if !list.is_empty() {
        return (list, excluded_ips);
    }
    #[cfg(any(target_os = "linux", target_os = "android"))]
    {
        let list = enumerate_siocgifconf_interfaces(&mut excluded_ips);
        if !list.is_empty() {
            return (list, excluded_ips);
        }
        let list = enumerate_netlink_rtm_getaddr_interfaces(&mut excluded_ips);
        if !list.is_empty() {
            return (list, excluded_ips);
        }
    }
    (Vec::new(), excluded_ips)
}

#[cfg(target_os = "windows")]
fn enumerate_native_interfaces() -> (Vec<LanInterface>, HashSet<Ipv4Addr>) {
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
    let mut excluded_ips = HashSet::new();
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
            return (out, excluded_ips);
        }

        let mut cur = buf.as_ptr() as *const IP_ADAPTER_ADDRESSES_LH;
        while !cur.is_null() {
            // SAFETY: valid linked list inside `buf`.
            let adapter = unsafe { &*cur };
            cur = adapter.Next;

            let friendly = unsafe { wide_to_string(adapter.FriendlyName) };
            let desc = unsafe { wide_to_string(adapter.Description) };
            let adapter_excluded = adapter.OperStatus != IfOperStatusUp
                || adapter.IfType == IF_TYPE_SOFTWARE_LOOPBACK
                || adapter.IfType == IF_TYPE_TUNNEL
                || is_excluded_nic_name(&friendly)
                || is_excluded_nic_name(&desc);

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
                if adapter_excluded || is_point_to_point_netmask(netmask) {
                    excluded_ips.insert(ip);
                    continue;
                }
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
    (out, excluded_ips)
}

#[cfg(not(any(unix, target_os = "windows")))]
fn enumerate_native_interfaces() -> (Vec<LanInterface>, HashSet<Ipv4Addr>) {
    (Vec::new(), HashSet::new())
}

fn probe_udp_local_ipv4(target: &str) -> Option<Ipv4Addr> {
    let sock = StdUdpSocket::bind("0.0.0.0:0").ok()?;
    sock.connect(target).ok()?;
    match sock.local_addr().ok()?.ip() {
        IpAddr::V4(ip) => Some(ip),
        IpAddr::V6(_) => None,
    }
}

fn is_same_probe_subnet(ip: Ipv4Addr, target: &str) -> bool {
    let Ok(sock_addr) = target.parse::<SocketAddr>() else {
        return false;
    };
    let IpAddr::V4(dst) = sock_addr.ip() else {
        return false;
    };
    let [ia, ib, ic, _] = ip.octets();
    let [da, db, dc, _] = dst.octets();
    if da == 192 && db == 168 {
        ia == da && ib == db && ic == dc
    } else if da == 172 && (16..=31).contains(&db) {
        ia == da && ib == db
    } else if da == 10 {
        ia == da
    } else {
        false
    }
}

fn fallback_rfc1918_interfaces(excluded_ips: &HashSet<Ipv4Addr>) -> Vec<LanInterface> {
    // Pure local kernel route lookup (UDP connect sends zero packets) to identify which
    // local IP carries the default internet route (e.g. a VPN TUN IP such as 172.17.1.1).
    let default_route_ip = probe_udp_local_ipv4("1.1.1.1:80");
    let mut on_link = Vec::new();
    let mut routed = Vec::new();
    let mut seen_on_link = HashSet::new();
    let mut seen_routed = HashSet::new();
    for target in [
        "192.168.1.1:80",
        "192.168.0.1:80",
        "192.168.31.1:80",
        "192.168.50.1:80",
        "192.168.2.1:80",
        "192.168.10.1:80",
        "192.168.100.1:80",
        "192.168.123.1:80",
        "10.0.0.1:80",
        "172.16.0.1:80",
    ] {
        let Some(ip) = probe_udp_local_ipv4(target) else {
            continue;
        };
        if !is_rfc1918_ipv4(ip)
            || is_fake_ip_v4(ip)
            || is_cgnat_v4(ip)
            || is_link_local_v4(ip)
            || excluded_ips.contains(&ip)
        {
            continue;
        }
        let netmask = Ipv4Addr::new(255, 255, 255, 0);
        let iface = LanInterface {
            name: "lan".into(),
            ip,
            netmask,
            broadcast: compute_broadcast(ip, netmask),
        };
        if is_same_probe_subnet(ip, target) {
            if seen_on_link.insert(ip) {
                on_link.push(iface);
            }
        } else if seen_routed.insert(ip) {
            routed.push(iface);
        }
    }
    if !on_link.is_empty() {
        let non_default_on_link: Vec<LanInterface> = on_link
            .iter()
            .filter(|i| default_route_ip != Some(i.ip))
            .cloned()
            .collect();
        if !non_default_on_link.is_empty() {
            return non_default_on_link;
        }
        return on_link;
    }
    routed
}

pub(crate) fn enumerate_lan_interfaces() -> Vec<LanInterface> {
    let (mut list, excluded_ips) = enumerate_native_interfaces();
    if list.is_empty() {
        list = fallback_rfc1918_interfaces(&excluded_ips);
    }
    filter_and_sort_interfaces(list)
}

pub(crate) fn filter_and_sort_interfaces(mut list: Vec<LanInterface>) -> Vec<LanInterface> {
    list.retain(|iface| {
        is_rfc1918_ipv4(iface.ip)
            && !is_fake_ip_v4(iface.ip)
            && !is_cgnat_v4(iface.ip)
            && !is_link_local_v4(iface.ip)
            && !is_point_to_point_netmask(iface.netmask)
            && !is_excluded_nic_name(&iface.name)
    });
    list.sort_by(|a, b| {
        nic_priority(&a.name)
            .cmp(&nic_priority(&b.name))
            .then_with(|| rfc1918_priority(a.ip).cmp(&rfc1918_priority(b.ip)))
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
    detect_lan_ipv4s().into_iter().next().unwrap_or_default()
}

pub(crate) fn encode_v2_beacon(packet: &LanBeaconPacket) -> Result<Vec<u8>, String> {
    let json = serde_json::to_vec(packet)
        .map_err(|_| crate::i18n_err::key("error.lanBeaconEncodeFailed"))?;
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
    if pkt.msg_type != "bye" && pkt.msg_type != "probe" && pkt.port < 1024 {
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
    try_bind(0).map_err(|e| {
        crate::i18n_err::fmt1(
            "error.lanDiscoverFailed",
            crate::net::redact_error_proxy_auth(&e.to_string()),
        )
    })
}

/// Checks whether a socket error indicates OS local-network permission denial (Apple macOS 15+ / iOS).
pub(crate) fn classify_local_network_error(err: &std::io::Error) -> Option<String> {
    let raw = err.raw_os_error();
    let denied = err.kind() == std::io::ErrorKind::PermissionDenied
        || matches!(raw, Some(1 | 13 | 65)); // EPERM(1), EACCES(13), EHOSTUNREACH(65 on Darwin)
    if denied {
        #[cfg(target_os = "macos")]
        return Some(crate::i18n_err::key("error.lanLocalNetworkDeniedMac"));
        #[cfg(target_os = "ios")]
        return Some(crate::i18n_err::key("error.lanLocalNetworkDeniedIos"));
        #[cfg(not(any(target_os = "macos", target_os = "ios")))]
        return Some(crate::i18n_err::key("error.lanLocalNetworkDeniedOther"));
    }
    None
}

/// Sends a single discovery pulse across the 3-tier strategy:
/// - Non-iOS: per-NIC RFC1918 directed broadcast (bypassing VPN default route) + 255.255.255.255
/// - All platforms: unicast to known paired peers' `last_ip:17655`
/// - iOS: rate-limited `/24` unicast UDP sweep on active physical Wi-Fi interface (TN3179 compliant)
///   when `ios_subnet_sweep` is true (skipped on rapid follow-up bursts to avoid back-to-back 253-host sweeps).
pub(crate) async fn send_discovery_pulse(
    udp: &TokioUdpSocket,
    v2_probe: &[u8],
    known_peer_ips: &[Ipv4Addr],
    include_v1_probe: bool,
    ios_subnet_sweep: bool,
) -> Option<String> {
    #[cfg(not(target_os = "ios"))]
    let _ = ios_subnet_sweep;
    let nics = enumerate_lan_interfaces();
    let mut local_net_err: Option<String> = None;
    let mut any_sent = false;

    // Tier (a): Non-iOS per-NIC directed broadcast + limited broadcast.
    #[cfg(not(target_os = "ios"))]
    {
        let global_bcast = SocketAddr::from((Ipv4Addr::BROADCAST, DISCOVERY_UDP_PORT));
        match udp.send_to(v2_probe, global_bcast).await {
            Ok(_) => any_sent = true,
            Err(e) => {
                if local_net_err.is_none() {
                    local_net_err = classify_local_network_error(&e);
                }
            }
        }
        if include_v1_probe {
            let _ = udp.send_to(DISCOVERY_V1_MAGIC, global_bcast).await;
        }

        // Send per-NIC directed subnet broadcasts directly from the listening `udp` socket
        // so the OS routes via each NIC's on-link subnet route (bypassing VPN default routes)
        // while keeping `src_addr` bound to our listening port so replies are never dropped.
        let mut sent_bcasts: HashSet<Ipv4Addr> = HashSet::new();
        for nic in &nics {
            if !sent_bcasts.insert(nic.broadcast) {
                continue;
            }
            let dst = SocketAddr::from((nic.broadcast, DISCOVERY_UDP_PORT));
            match udp.send_to(v2_probe, dst).await {
                Ok(_) => any_sent = true,
                Err(e) => {
                    if local_net_err.is_none() {
                        local_net_err = classify_local_network_error(&e);
                    }
                }
            }
            if include_v1_probe {
                let _ = udp.send_to(DISCOVERY_V1_MAGIC, dst).await;
            }
        }
    }

    // Tier (b1): Symmetric unicast probe to all saved paired peers' `last_ip:17655`.
    let mut probed_ips: HashSet<Ipv4Addr> = HashSet::new();
    for &ip in known_peer_ips {
        if is_rfc1918_ipv4(ip) && probed_ips.insert(ip) {
            let dst = SocketAddr::from((ip, DISCOVERY_UDP_PORT));
            match udp.send_to(v2_probe, dst).await {
                Ok(_) => any_sent = true,
                Err(e) => {
                    if local_net_err.is_none() {
                        local_net_err = classify_local_network_error(&e);
                    }
                }
            }
            if include_v1_probe {
                let _ = udp.send_to(DISCOVERY_V1_MAGIC, dst).await;
            }
        }
    }

    // Tier (b2): iOS rate-limited /24 unicast sweep on active physical Wi-Fi NIC (~300ms for 254 hosts).
    #[cfg(target_os = "ios")]
    if ios_subnet_sweep {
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
                match udp.send_to(v2_probe, dst).await {
                    Ok(_) => any_sent = true,
                    Err(e) => {
                        if let Some(msg) = classify_local_network_error(&e) {
                            local_net_err = Some(msg);
                            break;
                        }
                    }
                }
                batch_count += 1;
                if batch_count % 16 == 0 {
                    tokio::time::sleep(std::time::Duration::from_millis(18)).await;
                }
            }
        }
    }

    if any_sent {
        None
    } else {
        local_net_err
    }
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
