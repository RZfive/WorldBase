//! Search listings are data, not requests. Validate their syntax without DNS.
//! Resolve and check the actual destination only when opening a page, on every
//! hop, and give the HTTP client those same addresses.

use anyhow::{ensure, Result};
use reqwest::Url;
use std::net::{IpAddr, SocketAddr};

fn is_benchmark_address(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => matches!(ip.octets(), [198, 18..=19, _, _]),
        IpAddr::V6(ip) => ip.segments()[..3] == [0x2001, 2, 0],
    }
}

pub(super) fn is_private_ip(ip: IpAddr) -> bool {
    if is_benchmark_address(ip) {
        return true;
    }
    match ip {
        IpAddr::V4(ip) => {
            ip.is_private()
                || ip.is_loopback()
                || ip.is_link_local()
                || ip.is_unspecified()
                || ip.is_documentation()
                || matches!(
                    ip.octets(),
                    [0 | 224..=255, ..] | [100, 64..=127, ..] | [192, 0, 0, _]
                )
        }
        IpAddr::V6(ip) => {
            if let Some(mapped) = ip.to_ipv4() {
                return is_private_ip(IpAddr::V4(mapped));
            }
            let segments = ip.segments();
            ip.is_loopback()
                || ip.is_unspecified()
                || ip.is_multicast()
                || (segments[0] & 0xfe00) == 0xfc00
                || (segments[0] & 0xffc0) == 0xfe80
                || segments[..2] == [0x2001, 0xdb8]
                || (segments[..6] == [0x64, 0xff9b, 0, 0, 0, 0]
                    && is_private_ip(IpAddr::V4((ip.to_bits() as u32).into())))
        }
    }
}

pub(super) fn public_host(url: &Url) -> Result<&str> {
    ensure!(
        matches!(url.scheme(), "http" | "https"),
        "Only http and https URLs are allowed"
    );
    ensure!(
        url.username().is_empty() && url.password().is_none(),
        "Blocked target host"
    );
    let host = url
        .host_str()
        .ok_or_else(|| anyhow::anyhow!("URL has no host"))?
        .trim_matches(['[', ']'])
        .trim_end_matches('.');
    if let Ok(ip) = host.parse::<IpAddr>() {
        ensure!(!is_private_ip(ip), "Blocked target host");
    } else {
        ensure!(
            host.contains('.')
                && host.split('.').all(|label| !label.is_empty()
                    && label.len() <= 63
                    && label
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'-'))
                && !matches!(
                    host.rsplit('.').next(),
                    Some(
                        "localhost"
                            | "local"
                            | "localdomain"
                            | "lan"
                            | "internal"
                            | "home"
                            | "arpa"
                            | "test"
                            | "invalid"
                            | "onion"
                    )
                ),
            "Blocked target host"
        );
    }
    Ok(host)
}

// Some local TUN resolvers allocate distinct synthetic addresses even for
// nonexistent names. Never infer this mode just from an untrusted DNS answer.
// A canary must be mapped by the system resolver into the same synthetic pool,
// to different addresses. Only TLS on the standard port can use that route.
fn can_check_synthetic_route(url: &Url, addresses: &[SocketAddr]) -> bool {
    url.scheme() == "https"
        && url.port_or_known_default() == Some(443)
        && url.domain().is_some()
        && !addresses.is_empty()
        && addresses.iter().all(|a| is_benchmark_address(a.ip()))
}

fn synthetic_route_matches(addresses: &[SocketAddr], canary: &[SocketAddr]) -> bool {
    !addresses.is_empty()
        && !canary.is_empty()
        && canary.iter().all(|c| is_benchmark_address(c.ip()))
        && addresses.iter().all(|a| {
            is_benchmark_address(a.ip())
                && canary.iter().any(|c| a.is_ipv4() == c.is_ipv4())
                && canary.iter().all(|c| a.ip() != c.ip())
        })
}

pub(super) async fn validate_public_target(url: &Url) -> Result<Vec<SocketAddr>> {
    let host = public_host(url)?;
    let port = url.port_or_known_default().unwrap_or(80);
    if let Ok(ip) = host.parse::<IpAddr>() {
        return Ok(vec![SocketAddr::new(ip, port)]);
    }

    let addresses: Vec<_> = tokio::net::lookup_host((host, port)).await?.collect();
    ensure!(!addresses.is_empty(), "No addresses for target host");
    if addresses.iter().all(|addr| !is_private_ip(addr.ip())) {
        return Ok(addresses);
    }
    ensure!(
        can_check_synthetic_route(url, &addresses),
        "Blocked target host"
    );
    let probe = format!("worldbase-{}.invalid.", uuid::Uuid::new_v4().simple());
    let canary: Vec<_> = tokio::net::lookup_host((probe.as_str(), port))
        .await
        .map_err(|_| anyhow::anyhow!("Blocked target host"))?
        .collect();
    ensure!(
        synthetic_route_matches(&addresses, &canary),
        "Blocked target host"
    );
    Ok(addresses)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_standard_tls_to_named_hosts_can_use_local_synthetic_dns() {
        let addr = |ip: &str| SocketAddr::new(ip.parse().unwrap(), 443);
        let synthetic = [addr("198.18.1.8")];
        let page = Url::parse("https://docs.example.com/").unwrap();
        assert!(can_check_synthetic_route(&page, &synthetic));
        for url in [
            "http://docs.example.com/",
            "http://docs.example.com:443/",
            "https://docs.example.com:8443/",
            "https://198.18.1.8/",
        ] {
            assert!(!can_check_synthetic_route(
                &Url::parse(url).unwrap(),
                &synthetic
            ));
        }
        assert!(!can_check_synthetic_route(
            &page,
            &[synthetic[0], addr("10.1.2.3")]
        ));
    }

    #[test]
    fn synthetic_dns_requires_distinct_consistent_mappings() {
        let addr = |ip: &str| SocketAddr::new(ip.parse().unwrap(), 443);
        let synthetic = [addr("198.18.1.8"), addr("2001:2::8")];
        let canary = [addr("198.18.1.9"), addr("2001:2::9")];
        assert!(synthetic_route_matches(&synthetic, &canary));
        assert!(synthetic_route_matches(&synthetic[..1], &canary[..1]));
        assert!(!synthetic_route_matches(&synthetic, &[]));
        assert!(!synthetic_route_matches(&synthetic, &synthetic));
        assert!(!synthetic_route_matches(&synthetic, &canary[..1]));
        for ip in [
            "127.0.0.1",
            "10.0.0.2",
            "fd00::1",
            "8.8.8.8",
            "169.254.169.254",
        ] {
            assert!(!synthetic_route_matches(&[synthetic[0], addr(ip)], &canary));
            assert!(!synthetic_route_matches(&synthetic, &[canary[0], addr(ip)]));
        }
    }

    #[test]
    fn never_use_an_ip_literal_as_a_synthetic_route() {
        for url in [
            "http://127.1",
            "http://0x7f000001",
            "http://[::ffff:127.0.0.1]",
            "https://[64:ff9b::a00:1]",
            "https://198.18.1.8/",
            "https://[2001:2::8]",
            "https://user@www.example.com/",
            "http://printer/",
            "http://device.local/",
            "https://a.localhost./",
            "http://service.internal/",
            "http://100.64.0.1",
        ] {
            assert!(public_host(&Url::parse(url).unwrap()).is_err(), "{url}");
        }
    }
}
