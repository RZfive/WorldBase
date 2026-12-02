//! Which of this machine's addresses the other instances are most likely to
//! reach this one on.
//!
//! A machine has several: the loopback, a virtual machine's or a tunnel's,
//! and the one on the network that the people are on. The address announced is
//! the one most likely to be the last of these, picked the same way every
//! time, so that it does not change from one start to the next.

use std::collections::HashSet;
use std::net::{IpAddr, Ipv4Addr};

/// One address on one interface.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Interface {
    /// The interface's name, as the system gives it.
    pub name: String,
    /// An address on it.
    pub address: IpAddr,
}

/// The private IPv4 address the others are most likely to reach this machine
/// on, or `None` when it has none.
pub fn preferred_lan_ipv4() -> Option<Ipv4Addr> {
    preferred_of(&interfaces())
}

/// Every private IPv4 address this machine can be reached on, best first.
///
/// Discovery joins its multicast group and announces from each of these.
/// Windows needs that: joining on the wildcard address picks one adapter for
/// the whole machine, and a virtual adapter or a tunnel can be picked instead
/// of the card the other instances are on.
pub fn lan_ipv4_addresses() -> Vec<Ipv4Addr> {
    lan_of(&interfaces())
}

/// [`preferred_lan_ipv4`], on interfaces given rather than read off the
/// system.
pub fn preferred_of(interfaces: &[Interface]) -> Option<Ipv4Addr> {
    lan_of(interfaces).into_iter().next()
}

/// [`lan_ipv4_addresses`], on interfaces given rather than read off the
/// system.
pub fn lan_of(interfaces: &[Interface]) -> Vec<Ipv4Addr> {
    let mut candidates: Vec<(Ipv4Addr, i32)> = interfaces
        .iter()
        .filter_map(|interface| {
            let IpAddr::V4(address) = interface.address else {
                return None;
            };
            // Not the loopback, not link-local, and not one the others would have to be on the public internet to reach.
            if address.is_loopback() || address.is_link_local() || !is_private(address) {
                return None;
            }
            let name = interface.name.to_ascii_lowercase();
            let virtual_interface = is_virtual(&name);
            let mut score = 0;
            // A real network card over a tunnel or a virtual machine's, which is often where a VPN or a proxy tool lives.
            if !virtual_interface {
                score += 30;
            }
            // macOS names its Wi-Fi `en0` more often than not, and Windows and Linux say `wlan`.
            if ["wi-fi", "wlan", "en0"]
                .iter()
                .any(|part| name.contains(part))
            {
                score += 12;
            }
            if name.contains("ethernet") {
                score += 10;
            }
            if virtual_interface {
                score -= 50;
            }
            Some((address, score))
        })
        .collect();
    // Best first, and between equals the lowest address, so that it is the same one on every run.
    candidates.sort_by(|(left_address, left_score), (right_address, right_score)| {
        right_score
            .cmp(left_score)
            .then_with(|| left_address.to_string().cmp(&right_address.to_string()))
    });
    let mut seen = HashSet::new();
    candidates
        .into_iter()
        .filter_map(|(address, _)| seen.insert(address).then_some(address))
        .collect()
}

/// Interfaces that are a tunnel, a virtual machine's, a bridge's or the
/// loopback's, however good the address on them looks.
fn is_virtual(name: &str) -> bool {
    const PREFIXES: [&str; 12] = [
        "utun",
        "tun",
        "tap",
        "lo",
        "docker",
        "veth",
        "vmnet",
        "bridge",
        "awdl",
        "llw",
        "anpi",
        "vethernet",
    ];
    // Windows names adapters rather than devices, and the names are localised.
    const PARTS: [&str; 14] = [
        "hyper-v",
        "virtual",
        "vmware",
        "virtualbox",
        "tailscale",
        "zerotier",
        "wireguard",
        "openvpn",
        "npcap",
        "bluetooth",
        "wi-fi direct",
        "虚拟",
        "回环",
        "蓝牙",
    ];
    PREFIXES.iter().any(|prefix| name.starts_with(prefix))
        || PARTS.iter().any(|part| name.contains(part))
}

/// The same four ranges an address is accepted from, so that what is announced is always an address the others are allowed to dial.
fn is_private(address: Ipv4Addr) -> bool {
    let [a, b, _, _] = address.octets();
    a == 10 || a == 127 || (a == 172 && (16..=31).contains(&b)) || (a == 192 && b == 168)
}

#[cfg(unix)]
fn interfaces() -> Vec<Interface> {
    // The list belongs to the system and has to be given back, however this
    // function returns.
    struct Release(*mut libc::ifaddrs);

    impl Drop for Release {
        fn drop(&mut self) {
            // SAFETY: `freeifaddrs` takes back exactly what `getifaddrs` handed out, and this runs once.
            unsafe { libc::freeifaddrs(self.0) };
        }
    }

    // SAFETY: `head` is written by `getifaddrs` on success, and only then read. Every pointer followed is one the system put in that list, and each is read only as the family of address it says it is.
    unsafe {
        let mut head: *mut libc::ifaddrs = std::ptr::null_mut();
        if libc::getifaddrs(&mut head) != 0 {
            tracing::warn!("the network interfaces could not be listed");
            return Vec::new();
        }
        let _release = Release(head);
        let mut interfaces = Vec::new();
        let mut entry = head;
        while !entry.is_null() {
            let current = &*entry;
            entry = current.ifa_next;
            // An interface that is down has an address nobody can reach.
            if current.ifa_flags & libc::IFF_UP as libc::c_uint == 0 {
                continue;
            }
            // The name is the system's, kept for as long as the list lives.
            let name = std::ffi::CStr::from_ptr(current.ifa_name).to_str().ok();
            let (Some(address), Some(name)) = (address_of(current.ifa_addr), name) else {
                continue;
            };
            interfaces.push(Interface {
                name: name.to_string(),
                address,
            });
        }
        interfaces
    }
}

#[cfg(unix)]
unsafe fn address_of(sockaddr: *const libc::sockaddr) -> Option<IpAddr> {
    if sockaddr.is_null() {
        return None;
    }
    // SAFETY: the caller passes an address the system put in the interface list, which is a `sockaddr` followed by as much as its family says.
    unsafe {
        match (*sockaddr).sa_family as libc::c_int {
            libc::AF_INET => {
                let address = &*(sockaddr as *const libc::sockaddr_in);
                Some(IpAddr::V4(Ipv4Addr::from(u32::from_be(
                    address.sin_addr.s_addr,
                ))))
            }
            libc::AF_INET6 => {
                let address = &*(sockaddr as *const libc::sockaddr_in6);
                Some(IpAddr::V6(std::net::Ipv6Addr::from(
                    address.sin6_addr.s6_addr,
                )))
            }
            _ => None,
        }
    }
}

#[cfg(windows)]
fn interfaces() -> Vec<Interface> {
    windows::interfaces()
}

#[cfg(windows)]
mod windows {
    use super::Interface;
    use std::ffi::c_void;
    use std::net::{IpAddr, Ipv4Addr};
    use windows_sys::Win32::NetworkManagement::IpHelper::{
        GetAdaptersAddresses, GAA_FLAG_SKIP_ANYCAST, GAA_FLAG_SKIP_DNS_SERVER,
        GAA_FLAG_SKIP_MULTICAST, IF_TYPE_SOFTWARE_LOOPBACK, IP_ADAPTER_ADDRESSES_LH,
    };
    use windows_sys::Win32::NetworkManagement::Ndis::IfOperStatusUp;
    use windows_sys::Win32::Networking::WinSock::{AF_INET, AF_UNSPEC, SOCKADDR, SOCKADDR_IN};

    const ERROR_BUFFER_OVERFLOW: u32 = 111;
    const MAX_BUFFER_BYTES: u32 = 1024 * 1024;
    const MAX_NAME_CHARS: usize = 1024;

    pub(super) fn interfaces() -> Vec<Interface> {
        let flags = GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER;
        let mut size: u32 = 16 * 1024;
        let mut storage: Vec<u64> = Vec::new();
        loop {
            if size > MAX_BUFFER_BYTES {
                tracing::warn!(
                    "the network interfaces could not be listed: the table is too large"
                );
                return Vec::new();
            }
            storage.resize(size.div_ceil(8) as usize, 0);
            let code = unsafe {
                GetAdaptersAddresses(
                    AF_UNSPEC as u32,
                    flags,
                    std::ptr::null::<c_void>(),
                    storage.as_mut_ptr() as *mut IP_ADAPTER_ADDRESSES_LH,
                    &mut size,
                )
            };
            match code {
                0 => break,
                ERROR_BUFFER_OVERFLOW => continue,
                _ => {
                    tracing::warn!(code, "the network interfaces could not be listed");
                    return Vec::new();
                }
            }
        }

        let mut found = Vec::new();
        let mut adapter = storage.as_ptr() as *const IP_ADAPTER_ADDRESSES_LH;
        while !adapter.is_null() {
            // SAFETY: every adapter and address followed here is one the system put in the buffer that was just filled, and the buffer does not move until this walk ends.
            unsafe {
                let current = &*adapter;
                if current.OperStatus == IfOperStatusUp
                    && current.IfType != IF_TYPE_SOFTWARE_LOOPBACK
                {
                    let name = wide_string(current.FriendlyName)
                        .filter(|name| !name.is_empty())
                        .or_else(|| narrow_string(current.AdapterName))
                        .unwrap_or_default();
                    let mut unicast = current.FirstUnicastAddress;
                    while !unicast.is_null() {
                        let entry = &*unicast;
                        if let Some(address) =
                            address_of(entry.Address.lpSockaddr, entry.Address.iSockaddrLength)
                        {
                            found.push(Interface {
                                name: name.clone(),
                                address,
                            });
                        }
                        unicast = entry.Next;
                    }
                }
                adapter = current.Next;
            }
        }
        found
    }

    /// The text `pointer` names, up to `MAX_NAME_CHARS`: the system's own
    /// text is trusted to be terminated, and the bound only keeps a mistaken
    /// read from running away.
    unsafe fn wide_string(pointer: *const u16) -> Option<String> {
        if pointer.is_null() {
            return None;
        }
        let mut length = 0;
        while length < MAX_NAME_CHARS {
            if unsafe { *pointer.add(length) } == 0 {
                break;
            }
            length += 1;
        }
        Some(String::from_utf16_lossy(unsafe {
            std::slice::from_raw_parts(pointer, length)
        }))
    }

    unsafe fn narrow_string(pointer: *const u8) -> Option<String> {
        if pointer.is_null() {
            return None;
        }
        let mut length = 0;
        while length < MAX_NAME_CHARS {
            if unsafe { *pointer.add(length) } == 0 {
                break;
            }
            length += 1;
        }
        Some(
            String::from_utf8_lossy(unsafe { std::slice::from_raw_parts(pointer, length) })
                .into_owned(),
        )
    }

    unsafe fn address_of(pointer: *const SOCKADDR, length: i32) -> Option<IpAddr> {
        if pointer.is_null() || length < std::mem::size_of::<SOCKADDR_IN>() as i32 {
            return None;
        }
        let sockaddr = unsafe { &*pointer };
        if sockaddr.sa_family != AF_INET {
            return None;
        }
        let address = unsafe { &*(pointer as *const SOCKADDR_IN) };
        // The bytes are in network order, as they are on the wire.
        Some(IpAddr::V4(Ipv4Addr::from(u32::from_be(unsafe {
            address.sin_addr.S_un.S_addr
        }))))
    }
}

#[cfg(not(any(unix, windows)))]
fn interfaces() -> Vec<Interface> {
    // Without a way to list interfaces, ask the routing table which address it
    // would send from to reach each private range. The targets are ordinary
    // unicast addresses: Winsock refuses to connect a datagram socket to a
    // broadcast address unless `SO_BROADCAST` is set, and `.255` targets made
    // this list empty on Windows before the adapter API was used there.
    let mut found = Vec::new();
    for target in [
        "10.255.255.254:1",
        "172.31.255.254:1",
        "192.168.255.254:1",
        "1.1.1.1:53",
    ] {
        let Some(socket) = std::net::UdpSocket::bind("0.0.0.0:0").ok() else {
            continue;
        };
        if socket.connect(target).is_err() {
            continue;
        }
        let Ok(local) = socket.local_addr() else {
            continue;
        };
        let IpAddr::V4(address) = local.ip() else {
            continue;
        };
        if !found
            .iter()
            .any(|interface| interface.address == IpAddr::V4(address))
        {
            found.push(Interface {
                name: String::new(),
                address: IpAddr::V4(address),
            });
        }
    }
    found
}

#[cfg(test)]
mod tests {
    use super::super::address;
    use super::*;
    use std::net::Ipv6Addr;

    /// An interface called `name`, with the IPv4 address `text`.
    fn card(name: &str, text: &str) -> Interface {
        Interface {
            name: name.to_string(),
            address: IpAddr::V4(text.parse().expect("an IPv4 address")),
        }
    }

    /// A machine as a test has it: the loopback, both ways, a link-local one,
    /// a VPN's tunnel, a virtual machine's network, a Wi-Fi card and one more.
    fn machine() -> Vec<Interface> {
        vec![
            card("lo0", "127.0.0.1"),
            Interface {
                name: "lo0".to_string(),
                address: IpAddr::V6(Ipv6Addr::LOCALHOST),
            },
            card("awdl0", "169.254.7.9"),
            card("utun3", "10.8.0.2"),
            card("bridge100", "192.168.64.1"),
            card("vmnet8", "192.168.66.1"),
            card("en0", "192.168.1.20"),
            card("en7", "10.20.30.40"),
        ]
    }

    /// What would be announced for `interfaces`, as text.
    fn announced(interfaces: &[Interface]) -> Option<String> {
        preferred_of(interfaces).map(|address| address.to_string())
    }

    #[test]
    fn a_real_card_is_announced_over_a_tunnel_s_or_a_virtual_machine_s() {
        // The order the system lists them in says nothing.
        let mut listed = machine();
        assert_eq!(announced(&listed).as_deref(), Some("192.168.1.20"));
        listed.reverse();
        assert_eq!(announced(&listed).as_deref(), Some("192.168.1.20"));
    }

    #[test]
    fn without_a_wi_fi_card_the_other_card_is_announced() {
        let listed: Vec<_> = machine()
            .into_iter()
            .filter(|interface| interface.name != "en0")
            .collect();
        assert_eq!(announced(&listed).as_deref(), Some("10.20.30.40"));
    }

    #[test]
    fn a_wi_fi_card_is_known_by_what_each_system_calls_it() {
        for name in ["en0", "wlan0", "Wi-Fi"] {
            let listed = [card(name, "192.168.1.20"), card("eth0", "10.1.1.1")];
            assert_eq!(
                announced(&listed).as_deref(),
                Some("192.168.1.20"),
                "{name}"
            );
        }
    }

    #[test]
    fn only_what_another_instance_is_allowed_to_dial_is_announced() {
        // The four ranges an address is accepted from, each on a card of its own.
        for text in ["10.1.2.3", "172.16.0.1", "172.31.255.254", "192.168.0.1"] {
            assert_eq!(announced(&[card("en0", text)]).as_deref(), Some(text));
            assert!(address::is_lan_https_url(&format!("https://{text}:19529")));
        }
        // Nothing else is: the loopback, link-local, the rest of 172, carrier-grade NAT, the public internet.
        for text in [
            "127.0.0.1",
            "169.254.1.1",
            "172.15.0.1",
            "172.32.0.1",
            "100.64.0.1",
            "8.8.8.8",
            "0.0.0.0",
        ] {
            assert_eq!(announced(&[card("en0", text)]), None, "{text}");
        }
        assert_eq!(announced(&[]), None);
    }

    #[test]
    fn every_private_address_is_kept_once_with_the_best_first() {
        let mut listed = machine();
        // The same address on a second interface is still one place to reach
        // this machine.
        listed.push(card("en0-alias", "192.168.1.20"));
        let addresses: Vec<_> = lan_of(&listed)
            .into_iter()
            .map(|address| address.to_string())
            .collect();
        assert_eq!(
            addresses,
            [
                "192.168.1.20",
                "10.20.30.40",
                "10.8.0.2",
                "192.168.64.1",
                "192.168.66.1",
            ]
        );
    }

    #[test]
    fn windows_names_are_read_for_what_kind_of_adapter_they_are() {
        let listed = [
            card("vEthernet (WSL (Hyper-V firewall))", "172.28.0.1"),
            card("Tailscale", "10.8.0.2"),
            card("Ethernet", "10.0.0.5"),
            card("WLAN", "192.168.1.20"),
        ];
        let addresses: Vec<_> = lan_of(&listed)
            .into_iter()
            .map(|address| address.to_string())
            .collect();
        assert_eq!(
            addresses,
            ["192.168.1.20", "10.0.0.5", "172.28.0.1", "10.8.0.2"]
        );
    }

    #[test]
    fn a_tunnel_s_address_is_better_than_none_and_between_equals_it_is_the_same_one() {
        assert_eq!(
            announced(&[card("utun3", "10.8.0.2")]).as_deref(),
            Some("10.8.0.2")
        );
        // Two cards that nothing tells apart: the lower address, whichever way round they are listed.
        let (first, second) = (card("en5", "192.168.1.30"), card("en6", "192.168.1.10"));
        assert_eq!(
            announced(&[first.clone(), second.clone()]).as_deref(),
            Some("192.168.1.10")
        );
        assert_eq!(announced(&[second, first]).as_deref(), Some("192.168.1.10"));
    }
}
