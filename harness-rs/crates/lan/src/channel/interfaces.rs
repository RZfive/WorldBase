//! Which of this machine's addresses the other instances are most likely to
//! reach this one on.
//!
//! A machine has several: the loopback, a virtual machine's or a tunnel's,
//! and the one on the network that the people are on. The address announced is
//! the one most likely to be the last of these, picked the same way every
//! time, so that it does not change from one start to the next.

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

/// [`preferred_lan_ipv4`], on interfaces given rather than read off the
/// system.
pub fn preferred_of(interfaces: &[Interface]) -> Option<Ipv4Addr> {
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
    candidates.first().map(|(address, _)| *address)
}

/// Interfaces that are a tunnel, a virtual machine's, a bridge's or the
/// loopback's, however good the address on them looks.
fn is_virtual(name: &str) -> bool {
    [
        "utun", "tun", "tap", "lo", "docker", "veth", "vmnet", "bridge", "awdl", "llw", "anpi",
    ]
    .iter()
    .any(|prefix| name.starts_with(prefix))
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

#[cfg(not(unix))]
fn interfaces() -> Vec<Interface> {
    // Without a way to list interfaces, ask the routing table which address it
    // would send from to reach each private range. A connected UDP socket
    // sends nothing.
    ["10.255.255.255:1", "172.31.255.255:1", "192.168.255.255:1"]
        .into_iter()
        .filter_map(|target| {
            let socket = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
            socket.connect(target).ok()?;
            match socket.local_addr().ok()?.ip() {
                IpAddr::V4(address) => Some(Interface {
                    name: String::new(),
                    address: IpAddr::V4(address),
                }),
                IpAddr::V6(_) => None,
            }
        })
        .collect()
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
