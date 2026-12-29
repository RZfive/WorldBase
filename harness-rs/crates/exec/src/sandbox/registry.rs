//! Fixed HTTPS destinations for an explicitly approved dependency operation.
//! A request never supplies a URL, a proxy address, or a new sandbox profile.
use super::*;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Registry {
    Go,
    Npm,
    Cargo,
    Python,
    Maven,
    Nuget,
    Dart,
}

impl Registry {
    pub const ALL: [Self; 7] = [
        Self::Go,
        Self::Npm,
        Self::Cargo,
        Self::Python,
        Self::Maven,
        Self::Nuget,
        Self::Dart,
    ];

    pub fn id(self) -> &'static str {
        match self {
            Self::Go => "go",
            Self::Npm => "npm",
            Self::Cargo => "cargo",
            Self::Python => "pypi",
            Self::Maven => "maven",
            Self::Nuget => "nuget",
            Self::Dart => "pub",
        }
    }

    pub fn parse(id: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|r| r.id() == id)
    }

    pub fn hosts(self) -> &'static [&'static str] {
        match self {
            Self::Go => &[
                "proxy.golang.org",
                "sum.golang.org",
                "storage.googleapis.com",
            ],
            Self::Npm => &["registry.npmjs.org", "registry.yarnpkg.com"],
            Self::Cargo => &["index.crates.io", "static.crates.io", "crates.io"],
            Self::Python => &["pypi.org", "files.pythonhosted.org"],
            Self::Maven => &[
                "repo.maven.apache.org",
                "repo1.maven.org",
                "plugins.gradle.org",
                "dl.google.com",
            ],
            Self::Nuget => &["api.nuget.org", "globalcdn.nuget.org"],
            Self::Dart => &["pub.dev", "storage.googleapis.com"],
        }
    }

    pub(super) fn configure(self, vars: &mut BTreeMap<OsString, OsString>, port: u16) {
        let proxy = format!("http://127.0.0.1:{port}");
        match self {
            Self::Go => {
                let mut urls = vars
                    .get(OsStr::new("GOPROXY"))
                    .and_then(|s| s.to_str())
                    .filter(|s| s.starts_with("file://"))
                    .map(|s| format!("{s},"))
                    .unwrap_or_default();
                urls.push_str("https://proxy.golang.org");
                vars.insert("GOPROXY".into(), urls.into());
                vars.insert("GOSUMDB".into(), "sum.golang.org".into());
                vars.insert("GOVCS".into(), "*:off".into());
            }
            Self::Npm => {
                vars.insert(
                    "npm_config_registry".into(),
                    "https://registry.npmjs.org/".into(),
                );
                vars.insert("npm_config_https_proxy".into(), proxy.into());
            }
            Self::Cargo => {
                vars.insert("CARGO_HTTP_PROXY".into(), proxy.into());
                vars.insert(
                    "CARGO_REGISTRIES_CRATES_IO_PROTOCOL".into(),
                    "sparse".into(),
                );
            }
            Self::Python => {
                vars.insert("PIP_INDEX_URL".into(), "https://pypi.org/simple/".into());
                vars.insert("PIP_DISABLE_PIP_VERSION_CHECK".into(), "1".into());
                #[cfg(target_os = "macos")]
                if Path::new("/private/etc/ssl/cert.pem").is_file() {
                    for key in ["PIP_CERT", "SSL_CERT_FILE", "REQUESTS_CA_BUNDLE"] {
                        vars.insert(key.into(), "/private/etc/ssl/cert.pem".into());
                    }
                }
            }
            Self::Maven => {
                let options = format!("-Dhttps.proxyHost=127.0.0.1 -Dhttps.proxyPort={port}");
                for key in ["MAVEN_OPTS", "GRADLE_OPTS"] {
                    let current = vars.entry(key.into()).or_default();
                    current.push(" ");
                    current.push(&options);
                }
            }
            Self::Dart => {
                vars.insert("PUB_HOSTED_URL".into(), "https://pub.dev".into());
            }
            Self::Nuget => {}
        }
    }
}
