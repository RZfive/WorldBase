//! Which addresses an instance may reach another one on.
//!
//! Kept apart from the rest of the channel so that both ends of a connection
//! go by the same rule: the one dialing, and the one judging what an
//! announcement says. An instance is only ever reached over HTTPS on a
//! private address, so that a request carrying a group's access token cannot
//! be talked into leaving the LAN, or into travelling in the clear.

use std::fmt;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

use super::LanError;

/// An address that is not one at all, or is not one an instance may be at.
pub const INVALID_ADDRESS: &str = "无效的局域网地址。";
/// An address over plain HTTP.
pub const PLAINTEXT_ADDRESS: &str = "在线群组只能通过加密连接（HTTPS）访问，已拒绝明文地址。";
/// A link-local address, which is only reachable on one segment of the network.
pub const LINK_LOCAL_ADDRESS: &str = "Link-local addresses are not valid online-group peers.";
/// Any other address: a public one, a name that is not `localhost`.
pub const NOT_PRIVATE_ADDRESS: &str = "Online groups can only connect to private LAN addresses.";

/// Addresses are saved and announced as text, and nothing bounds how long a
/// piece of text from the network can be. This is far more than any address.
const MAX_URL_CHARS: usize = 2048;

/// Where an instance is, once its address has been found to be one that may
/// be used.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LanUrl {
    host: Host,
    port: u16,
}

/// The host an address names.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Host {
    /// `localhost`: the one name that is taken for an address, since it can
    /// only ever mean this machine.
    Localhost,
    /// A literal IP address.
    Address(IpAddr),
}

impl LanUrl {
    /// The host.
    pub fn host(&self) -> Host {
        self.host
    }

    /// The port.
    pub fn port(&self) -> u16 {
        self.port
    }

    /// `https://<host>:<port>`, with nothing after it.
    pub fn origin(&self) -> String {
        let host = match self.host {
            Host::Localhost => "localhost".to_string(),
            Host::Address(IpAddr::V6(address)) => format!("[{address}]"),
            Host::Address(address) => address.to_string(),
        };
        format!("https://{host}:{}", self.port)
    }
}

/// An address an instance may be reached at, or why it may not.
///
/// Only `https:`. No user name or password in it. The host is `localhost`, a
/// private IPv4 address (10/8, 127/8, 172.16/12, 192.168/16), `::1` or an
/// address in `fc00::/7`. Refused: link-local addresses (169.254/16, and the
/// whole of `fe80::/10`), public addresses, IPv4-mapped IPv6, and every name
/// but `localhost`. The words of a refusal are the ones the window shows.
pub fn assert_lan_url(raw: &str) -> Result<LanUrl, LanError> {
    let invalid = || LanError::InvalidAddress {
        message: INVALID_ADDRESS.to_string(),
    };
    if raw.len() > MAX_URL_CHARS {
        return Err(invalid());
    }
    let trimmed = raw.trim();
    let Some((scheme, after_scheme)) = trimmed.split_once("://") else {
        return Err(invalid());
    };
    if !scheme.eq_ignore_ascii_case("https") {
        // Said apart from the rest: a plain HTTP address is a peer that has not been upgraded to TLS, which is worth telling apart.
        return Err(LanError::InvalidAddress {
            message: if scheme.eq_ignore_ascii_case("http") {
                PLAINTEXT_ADDRESS
            } else {
                INVALID_ADDRESS
            }
            .to_string(),
        });
    }
    // The authority ends at the first path, query or fragment, none of which say where an instance is.
    let authority = after_scheme
        .split(['/', '?', '#'])
        .next()
        .unwrap_or_default();
    // A user name or a password in the address is refused whatever it says: no instance needs one, and an address that only looks like `https://10.0.0.5@somewhere-else` must not be read as 10.0.0.5.
    if authority.is_empty() || authority.contains('@') {
        return Err(invalid());
    }
    let (host_text, port_text) = split_authority(authority).ok_or_else(invalid)?;
    let host = parse_host(host_text).ok_or_else(invalid)?;
    let port = match port_text {
        Some(text) => text.parse().map_err(|_| invalid())?,
        None => 443,
    };
    check_host(host)?;
    Ok(LanUrl { host, port })
}

/// Whether an address is one an instance may be reached at.
pub fn is_lan_https_url(raw: &str) -> bool {
    assert_lan_url(raw).is_ok()
}

/// Whether `path` can be the path of a request to another instance.
///
/// It has to be absolute on that instance's server, `/api/...`, with the
/// query if there is one. Anything else could take the request to another
/// host (`//host/...`), or is not something to send at all.
pub fn assert_request_path(path: &str) -> Result<(), LanError> {
    let well_formed = path.len() <= MAX_URL_CHARS
        && path.starts_with('/')
        && !path.starts_with("//")
        // A separator in the way other things read a path, and no route of ours has one.
        && !path.contains('\\')
        && !path.contains('#')
        // Printable ASCII, which leaves out space, controls and anything a header or a request line could be confused by.
        && path.bytes().all(|byte| (0x21..=0x7e).contains(&byte));
    if well_formed {
        Ok(())
    } else {
        Err(LanError::InvalidAddress {
            message: "无效的请求路径。".to_string(),
        })
    }
}

/// The host and the port of an authority, as `host`, `host:port`, `[v6]` or
/// `[v6]:port`.
fn split_authority(authority: &str) -> Option<(&str, Option<&str>)> {
    if let Some(after_bracket) = authority.strip_prefix('[') {
        let end = after_bracket.find(']')?;
        let host = &after_bracket[..end];
        let rest = &after_bracket[end + 1..];
        let port = match rest {
            "" => None,
            rest => Some(rest.strip_prefix(':')?),
        };
        return Some((host, port));
    }
    match authority.split_once(':') {
        Some((host, port)) => Some((host, Some(port))),
        None => Some((authority, None)),
    }
}

/// Only `localhost` and literal addresses. A name would have to be looked up,
/// and where a name points is not this machine's to say.
fn parse_host(text: &str) -> Option<Host> {
    if text.eq_ignore_ascii_case("localhost") {
        return Some(Host::Localhost);
    }
    if let Ok(address) = text.parse::<Ipv4Addr>() {
        return Some(Host::Address(IpAddr::V4(address)));
    }
    text.parse::<Ipv6Addr>()
        .ok()
        .map(|address| Host::Address(IpAddr::V6(address)))
}

fn check_host(host: Host) -> Result<(), LanError> {
    let refusal = |message: &str| LanError::InvalidAddress {
        message: message.to_string(),
    };
    match host {
        Host::Localhost => Ok(()),
        Host::Address(IpAddr::V4(address)) => {
            let [a, b, _, _] = address.octets();
            if a == 169 && b == 254 {
                Err(refusal(LINK_LOCAL_ADDRESS))
            } else if a == 10
                || a == 127
                || (a == 172 && (16..=31).contains(&b))
                || (a == 192 && b == 168)
            {
                Ok(())
            } else {
                Err(refusal(NOT_PRIVATE_ADDRESS))
            }
        }
        Host::Address(IpAddr::V6(address)) => {
            let first = address.segments()[0];
            // fe80::/10 is fe80 to febf. Written as the top seven bits and not as the first group: fe81:: is as link-local as fe80::.
            if first & 0xffc0 == 0xfe80 {
                Err(refusal(LINK_LOCAL_ADDRESS))
            } else if address == Ipv6Addr::LOCALHOST || first & 0xfe00 == 0xfc00 {
                Ok(())
            } else {
                Err(refusal(NOT_PRIVATE_ADDRESS))
            }
        }
    }
}

impl fmt::Display for Host {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Host::Localhost => f.write_str("localhost"),
            Host::Address(address) => write!(f, "{address}"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::Ipv4Addr;

    fn v4(a: u8, b: u8, c: u8, d: u8) -> Host {
        Host::Address(IpAddr::V4(Ipv4Addr::new(a, b, c, d)))
    }

    fn v6(text: &str) -> Host {
        Host::Address(IpAddr::V6(text.parse().expect("an IPv6 address")))
    }

    /// The address, and the test fails unless it is one an instance may be at.
    fn allowed(raw: &str) -> LanUrl {
        let url = assert_lan_url(raw)
            .unwrap_or_else(|error| panic!("{raw:?} should be allowed: {error}"));
        assert!(is_lan_https_url(raw));
        url
    }

    /// The words of the refusal, and the test fails unless it is refused.
    fn refused(raw: &str) -> String {
        match assert_lan_url(raw) {
            Err(LanError::InvalidAddress { message }) => {
                assert!(!is_lan_https_url(raw));
                message
            }
            Ok(url) => panic!("{raw:?} should be refused, not read as {url:?}"),
            Err(other) => panic!("{raw:?} is refused in the wrong way: {other}"),
        }
    }

    #[test]
    fn an_instance_is_reached_over_https_on_a_private_address() {
        let addresses: &[(&str, Host, u16)] = &[
            ("https://192.168.1.2", v4(192, 168, 1, 2), 443),
            ("https://192.168.1.2:19529", v4(192, 168, 1, 2), 19529),
            ("https://192.168.0.0:1", v4(192, 168, 0, 0), 1),
            (
                "https://192.168.255.255:65535",
                v4(192, 168, 255, 255),
                65535,
            ),
            ("https://10.0.0.5:19529", v4(10, 0, 0, 5), 19529),
            ("https://10.255.255.255", v4(10, 255, 255, 255), 443),
            ("https://172.16.0.1:19529", v4(172, 16, 0, 1), 19529),
            ("https://172.31.255.254:1", v4(172, 31, 255, 254), 1),
            ("https://127.0.0.1:1", v4(127, 0, 0, 1), 1),
            ("https://127.255.0.9", v4(127, 255, 0, 9), 443),
            ("https://localhost", Host::Localhost, 443),
            ("https://localhost:19529", Host::Localhost, 19529),
            ("https://LOCALHOST:19529", Host::Localhost, 19529),
            ("https://[::1]", v6("::1"), 443),
            ("https://[::1]:19529", v6("::1"), 19529),
            ("https://[fd00::1]:19529", v6("fd00::1"), 19529),
            ("https://[fc00::]", v6("fc00::"), 443),
            ("https://[fdff:ffff::1]", v6("fdff:ffff::1"), 443),
            ("https://192.168.1.2:0", v4(192, 168, 1, 2), 0),
            ("HTTPS://192.168.1.2:19529", v4(192, 168, 1, 2), 19529),
            ("  https://192.168.1.2:19529\n", v4(192, 168, 1, 2), 19529),
        ];
        for (raw, host, port) in addresses.iter().copied() {
            let url = allowed(raw);
            assert_eq!(url.host(), host, "{raw}");
            assert_eq!(url.port(), port, "{raw}");
        }
        // What a request is sent to, with an IPv6 address in brackets.
        assert_eq!(
            allowed("https://192.168.1.2").origin(),
            "https://192.168.1.2:443"
        );
        assert_eq!(
            allowed("https://192.168.1.2:19529").origin(),
            "https://192.168.1.2:19529"
        );
        assert_eq!(
            allowed("https://[fd00::1]:19529").origin(),
            "https://[fd00::1]:19529"
        );
        assert_eq!(allowed("https://[::1]").origin(), "https://[::1]:443");
        assert_eq!(
            allowed("https://localhost").origin(),
            "https://localhost:443"
        );
        assert_eq!(
            allowed("https://localhost:19529").origin(),
            "https://localhost:19529"
        );
        assert_eq!(v4(10, 1, 2, 3).to_string(), "10.1.2.3");
        assert_eq!(v6("fd00::1").to_string(), "fd00::1");
        assert_eq!(Host::Localhost.to_string(), "localhost");

        // What comes after the authority says nothing about where an instance is.
        for raw in [
            "https://192.168.1.2:19529/",
            "https://192.168.1.2:19529/api/online-groups/profile",
            "https://192.168.1.2:19529?x=1",
            "https://192.168.1.2:19529#fragment",
            "https://[::1]/x?y=1#z",
        ] {
            allowed(raw);
        }
        // As long as an address is allowed to be, and no longer.
        let full = format!(
            "https://127.0.0.1/{}",
            "a".repeat(2048 - "https://127.0.0.1/".len())
        );
        assert_eq!(full.len(), 2048);
        allowed(&full);
        refused(&format!("{full}a"));
    }

    #[test]
    fn a_plain_http_address_is_refused_and_said_apart() {
        for raw in [
            "http://127.0.0.1:19529",
            "http://192.168.1.2",
            "HTTP://192.168.1.2",
            "http://[::1]:19529",
            "http://localhost",
        ] {
            assert_eq!(refused(raw), PLAINTEXT_ADDRESS, "{raw}");
        }
    }

    #[test]
    fn a_link_local_address_is_refused() {
        for raw in [
            "https://169.254.1.1",
            "https://169.254.1.1:19529",
            "https://169.254.255.255:1",
            "https://[fe80::1]",
            "https://[fe80::1]:19529",
            "https://[fe81::]",
            "https://[febf:ffff::1]:19529",
            "https://[fe80::ffff:192.168.1.2]",
        ] {
            assert_eq!(refused(raw), LINK_LOCAL_ADDRESS, "{raw}");
        }
        // Just outside it on either side.
        assert_eq!(refused("https://169.255.0.1"), NOT_PRIVATE_ADDRESS);
        assert_eq!(refused("https://[fec0::1]"), NOT_PRIVATE_ADDRESS);
        assert_eq!(refused("https://[fbff::1]"), NOT_PRIVATE_ADDRESS);
        allowed("https://[fd00::1]");
        allowed("https://[fd7f::1]");
    }

    #[test]
    fn an_address_that_is_not_private_is_refused() {
        for raw in [
            "https://8.8.8.8",
            "https://8.8.8.8:19529",
            "https://1.1.1.1:19529",
            "https://172.15.255.255",
            "https://172.32.0.1",
            "https://192.169.0.1",
            "https://192.167.1.1",
            "https://11.0.0.1",
            "https://9.255.255.255",
            "https://126.255.255.255",
            "https://128.0.0.1",
            "https://0.0.0.0",
            "https://100.64.0.1",
            "https://224.0.0.1",
            "https://239.255.255.255",
            "https://255.255.255.255",
            "https://[2001:db8::1]:19529",
            "https://[::]",
            "https://[::2]",
            // IPv4 written inside IPv6: not a way around the rule.
            "https://[::ffff:127.0.0.1]",
            "https://[::ffff:127.0.0.1]:19529",
            "https://[::ffff:192.168.1.2]:19529",
            "https://[0:0:0:0:0:ffff:c0a8:102]:19529",
            "https://[fbff::1]",
            "https://[feff::1]",
        ] {
            assert_eq!(refused(raw), NOT_PRIVATE_ADDRESS, "{raw}");
        }
    }

    #[test]
    fn what_is_not_an_address_an_instance_could_be_at_is_refused() {
        let too_long = format!("https://192.168.1.2/{}", "a".repeat(2048));
        for raw in [
            // A name that would have to be looked up, or only looks like the one that is allowed.
            "https://example.com",
            "https://example.com:19529",
            "https://localhost.example.com",
            "https://localhost.evil:19529",
            "https://localhosts",
            "https://ip6-localhost",
            "https://%31%32%37.0.0.1",
            "https://127%2e0%2e0%2e1",
            "https://127.0.0.1.",
            "https://127.0.0.1.nip.io",
            // A user name or a password, whatever it says: `https://10.0.0.5@somewhere-else` must not be read as 10.0.0.5.
            "https://user:pw@127.0.0.1",
            "https://user@192.168.1.2",
            "https://@192.168.1.2",
            "https://192.168.1.2@evil.example",
            "https://192.168.1.2:19529@evil.example",
            "https://192.168.1.2@127.0.0.1",
            "https://127.0.0.1\\@evil.example",
            // No address in it.
            "https://",
            "https:///path",
            "https://?",
            "https://#",
            "https://:19529",
            "https://[]",
            "https://[]:19529",
            // Not HTTPS at all.
            "ftp://192.168.1.2",
            "wss://192.168.1.2",
            "file:///etc/passwd",
            "192.168.1.2:19529",
            "//192.168.1.2",
            "/api/online-groups",
            "",
            "    ",
            "https",
            "https:/192.168.1.2",
            "https //192.168.1.2",
            "https ://127.0.0.1",
            "ht tps://127.0.0.1",
            // A port or an address that does not read.
            "https://127.0.0.1:65536",
            "https://127.0.0.1:-1",
            "https://127.0.0.1:abc",
            "https://127.0.0.1:",
            "https://127.0.0.1:19529x",
            "https://127.0.0.1:0x1",
            "https://127.0.0.1 :19529",
            "https://127.0.0.1: 19529",
            "https://127.0.0.1:19529:1",
            "https://[::1",
            "https://[::1]x",
            "https://[::1]:",
            "https://[fd00::1]:19529:1",
            "https://[fd00::1]19529",
            "https://::1",
            "https://127.0.0.\\1",
            "https://１２７.０.０.１",
            // More than any address is long.
            too_long.as_str(),
        ] {
            assert_eq!(refused(raw), INVALID_ADDRESS, "{raw:?}");
        }
    }

    #[test]
    fn a_request_path_is_absolute_and_cannot_take_the_request_somewhere_else() {
        for path in [
            "/api/online-groups",
            "/api/online-groups/",
            "/api/online-groups/profile",
            "/api/online-groups/profile?instance=alice",
            "/api/online-groups/x?y=%20&z=1",
            "/",
            "/a",
            "/a~b;c=1,2'()*!$&+:@=-._",
            "/api/online-groups/%E4%B8%AD%E6%96%87",
            "/x?y=a%2Fb",
            "/x?y=a#".replace('#', "%23").as_str(),
        ] {
            assert_eq!(assert_request_path(path), Ok(()), "{path:?}");
        }
        let too_long = format!("/{}", "a".repeat(2048));
        for path in [
            "api/online-groups",
            "",
            " ",
            "/ api",
            "/api/online groups",
            "//192.168.1.2/api/online-groups",
            "/\\192.168.1.2/api",
            "http://192.168.1.2/api/online-groups",
            "/api/online-groups#fragment",
            "/api/online-groups/x#",
            "/api/online-groups?\r\nHost: evil",
            "/api/online-groups\r\n\r\nGET /",
            "/api/online-groups\n",
            "/api/online-groups\t",
            "/api/\0",
            "/api/online-groups/中文",
            "/api/online-groups/é",
            too_long.as_str(),
        ] {
            let refused = assert_request_path(path).expect_err("it is refused");
            assert!(
                matches!(refused, LanError::InvalidAddress { message } if message == "无效的请求路径。"),
                "{path:?}"
            );
        }
        // As long as a path is allowed to be, and no longer.
        let full = format!("/{}", "a".repeat(2047));
        assert_eq!(assert_request_path(&full), Ok(()));
        assert!(assert_request_path(&format!("{full}a")).is_err());
    }
}
