//! Shared resolver check for hosts using TUN-based synthetic DNS.
//! Only use after validating a named HTTPS destination on port 443.
//! Never resolve the target again between validation and connection.
use anyhow::{ensure, Result};
use std::net::{IpAddr, SocketAddr};

pub fn is_benchmark_address(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => matches!(ip.octets(), [198, 18..=19, _, _]),
        IpAddr::V6(ip) => ip.segments()[..3] == [0x2001, 2, 0],
    }
}

pub fn synthetic_route_matches(addresses: &[SocketAddr], canary: &[SocketAddr]) -> bool {
    !addresses.is_empty()
        && !canary.is_empty()
        && canary.iter().all(|c| is_benchmark_address(c.ip()))
        && addresses.iter().all(|a| {
            is_benchmark_address(a.ip())
                && canary.iter().any(|c| a.is_ipv4() == c.is_ipv4())
                && canary.iter().all(|c| a.ip() != c.ip())
        })
}

pub async fn validate(addresses: &[SocketAddr]) -> Result<()> {
    ensure!(
        !addresses.is_empty()
            && addresses
                .iter()
                .all(|a| a.port() == 443 && is_benchmark_address(a.ip())),
        "Blocked target host"
    );
    let probe = format!("worldbase-{}.invalid.", uuid::Uuid::new_v4().simple());
    let canary: Vec<_> = tokio::net::lookup_host((probe.as_str(), 443))
        .await
        .map_err(|_| anyhow::anyhow!("Blocked target host"))?
        .collect();
    ensure!(
        synthetic_route_matches(addresses, &canary),
        "Blocked target host"
    );
    Ok(())
}
