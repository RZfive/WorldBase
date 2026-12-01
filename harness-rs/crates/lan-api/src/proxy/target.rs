//! Which addresses the resource proxy may fetch from, and how a target is parsed.

use std::net::{Ipv4Addr, Ipv6Addr};
use std::sync::Arc;

use url::Url;

use crate::qs;

/// Decides whether a host name is off limits to the resource proxy. It is a rule the
/// service carries rather than a fixed one only so that tests can fetch from the
/// loopback server they start, which the real rule keeps out.
pub(crate) type BlockPolicy = Arc<dyn Fn(&str) -> bool + Send + Sync>;

/// The rule the TypeScript server applied to the host name *after* the URL parser had
/// normalized it: four names, and the IPv4 ranges below. Whether a name that resolves to
/// a private address should be kept out as well was left to the host, and it is not: one
/// of the things the proxy is for is fetching from a private network.
///
/// Four things were added, each an address that is this machine or a private network by
/// another spelling:
///
/// - `localhost` with any number of dots at its end, which resolves to the same place;
/// - the IPv6 loopback and unspecified addresses, and the IPv6 spellings of the ranges
///   below. The TypeScript server had `::1` on its list, but the URL parser hands an IPv6
///   address over in brackets, so `[::1]` matched nothing;
/// - the unspecified IPv4 address in IPv6 dress, `[::ffff:0.0.0.0]`. Of the mapped
///   addresses only the private ranges were kept out, and `0.0.0.0` is in none; a socket
///   connects to it as it does to `0.0.0.0`, which reaches a server on the loopback
///   address;
/// - the IPv6 unique local and link-local ranges, which are what the private and the
///   link-local IPv4 ranges are on the other family.
pub(crate) fn is_off_limits(host: &str) -> bool {
    // Whatever came through the URL parser is in lower case already, and the parser kept
    // every dot the name ends with.
    if host.trim_end_matches('.').eq_ignore_ascii_case("localhost") {
        return true;
    }
    if matches!(host, "127.0.0.1" | "0.0.0.0") {
        return true;
    }
    // `net.isIP(hostname) === 4`: a parser writes an IPv4 address it accepted out in
    // full, so `127.1` and `0x7f000001` have become `127.0.0.1` by the time they are here.
    if let Ok(address) = host.parse::<Ipv4Addr>() {
        return is_private_v4(address);
    }
    match host.parse::<Ipv6Addr>() {
        Ok(address) => {
            address.is_loopback()
                || address.is_unspecified()
                || address
                    .to_ipv4_mapped()
                    .is_some_and(|mapped| mapped.is_unspecified() || is_private_v4(mapped))
                || is_private_v6(address)
        }
        Err(_) => false,
    }
}

/// `10.0.0.0/8`, `127.0.0.0/8`, `192.168.0.0/16`, `172.16.0.0/12` and `169.254.0.0/16`.
fn is_private_v4(address: Ipv4Addr) -> bool {
    let [a, b, _, _] = address.octets();
    a == 10
        || a == 127
        || (a == 192 && b == 168)
        || (a == 172 && (16..=31).contains(&b))
        || (a == 169 && b == 254)
}

/// `fc00::/7`, the unique local addresses, and `fe80::/10`, the link-local ones.
fn is_private_v6(address: Ipv6Addr) -> bool {
    let [first, _, ..] = address.segments();
    // Seven bits of the first segment say unique local, ten say link-local.
    (first & 0xfe00) == 0xfc00 || (first & 0xffc0) == 0xfe80
}

/// The query form, `?url=<absolute address>`: parsed as a URL and `http` or `https`, and
/// then judged by [`judge`].
pub(crate) fn parse_query_target(raw: &str, policy: &BlockPolicy) -> Result<Url, Refused> {
    let target = Url::parse(raw).map_err(|_| Refused::NotAnAddress)?;
    if !matches!(target.scheme(), "http" | "https") {
        return Err(Refused::NotAnAddress);
    }
    judge(target, policy)
}

/// The path form, `/<protocol>/<host>[/<resource>]`. The host is decoded once more here,
/// as the TypeScript server decoded it, and the whole address is assembled from the
/// parts instead of parsed from one string. It is judged by [`judge`] on the host alone,
/// before the resource is added.
pub(crate) fn parse_path_target(
    protocol: &str,
    host: &str,
    resource_path: &str,
    search: &str,
    policy: &BlockPolicy,
) -> Result<Url, Refused> {
    let scheme = protocol.to_ascii_lowercase();
    if scheme != "http" && scheme != "https" {
        return Err(Refused::NotAnAddress);
    }
    let host = qs::decode_uri_component(host).ok_or(Refused::NotAnAddress)?;
    let origin = format!("{scheme}://{host}");
    let address = Url::parse(&origin).map_err(|_| Refused::NotAnAddress)?;
    judge(address, policy)?;
    let pathname = if resource_path.is_empty() {
        "/".to_owned()
    } else {
        format!("/{resource_path}")
    };
    Url::parse(&format!("{origin}{pathname}{search}")).map_err(|_| Refused::NotAnAddress)
}

/// What every address goes past before anything is sent to it, the one the page asked for
/// and every one a redirect leads to alike: the rule first, and then what `fetch` refused
/// on its own.
fn judge(target: Url, policy: &BlockPolicy) -> Result<Url, Refused> {
    if is_blocked(&target, policy) {
        return Err(Refused::OffLimits);
    }
    if carries_credentials(&target) {
        return Err(Refused::Unfetchable);
    }
    Ok(target)
}

/// Whether the address says who is asking, `user:password@` in front of the host. The
/// client that fetches would turn that into an `Authorization` header, and send
/// credentials the page never gave to an address a redirect chose. `fetch` refused such
/// an address instead, and so does this.
fn carries_credentials(target: &Url) -> bool {
    !target.username().is_empty() || target.password().is_some()
}

/// Whether the target's host name is one the rule keeps out. An IPv6 address is handed
/// to the rule without its brackets, the way the TypeScript server's list spelled it. The
/// server compared it with the brackets on, which is why its `::1` never matched.
pub(crate) fn is_blocked(target: &Url, policy: &BlockPolicy) -> bool {
    match target.host() {
        Some(url::Host::Domain(domain)) => policy(domain),
        Some(url::Host::Ipv4(address)) => policy(&address.to_string()),
        Some(url::Host::Ipv6(address)) => policy(&address.to_string()),
        None => false,
    }
}

/// Why an address is no target.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Refused {
    /// Not an address that can be read, or not one of the two schemes the proxy fetches
    /// from. For the address the page asked for that was a refusal before anything was
    /// fetched. For a redirect, `fetch` made nothing of it either, and said the target
    /// could not be reached.
    NotAnAddress,
    /// One of the addresses the rule keeps out.
    OffLimits,
    /// An address with credentials in it. `fetch` would have nothing to do with one, so
    /// nothing was fetched, and it was reported as a target that could not be reached.
    Unfetchable,
}

/// The address a redirect led to: `location` as read against the address it came from,
/// and then judged exactly as the first target was. Nothing is sent to the address
/// before this says it may be.
pub(crate) fn redirect_target(
    current: &Url,
    location: &str,
    policy: &BlockPolicy,
) -> Result<Url, Refused> {
    let next = current.join(location).map_err(|_| Refused::NotAnAddress)?;
    if !matches!(next.scheme(), "http" | "https") {
        return Err(Refused::NotAnAddress);
    }
    judge(next, policy)
}
