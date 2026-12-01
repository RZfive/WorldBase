//! This instance's TLS identity: the certificate it shows the other instances
//! and the key behind it.
//!
//! Nothing else in the workspace makes or reads X.509, and there is exactly
//! one shape of certificate that is an instance's, so the DER is written and
//! read here. Reading is the half that matters. A certificate arrives from the
//! network, so the reader takes nothing on trust and gives up on the first
//! byte that is not where the shape says it should be: it never panics and
//! never looks past what it has been given.
//!
//! A certificate is not checked against a chain of trust. There is nobody on a
//! LAN that both instances already trust to vouch for one of them; what makes
//! a certificate an instance's is that it signs itself and names one instance,
//! and that it is the one the instance is known by here (see
//! [`super::pins`]).

use anyhow::{bail, Context, Result};
use base64::Engine as _;
use chrono::{DateTime, Datelike, Utc};
use ring::rand::{SecureRandom, SystemRandom};
use ring::signature::{
    EcdsaKeyPair, KeyPair, UnparsedPublicKey, ECDSA_P256_SHA256_FIXED,
    ECDSA_P256_SHA256_FIXED_SIGNING,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fmt;
use std::path::Path;

use super::api::LanIdentity;
use super::storage;
use super::util;

/// The file the identity is kept in, under the data directory.
pub const IDENTITY_FILE: &str = "tls-identity.json";

/// Ten years, with a day of slack for a clock that is a little off.
const LIFETIME: chrono::Duration = chrono::Duration::days(10 * 365);
const BACKDATE: chrono::Duration = chrono::Duration::days(1);

/// How long past its expiry a saved identity is still kept. A certificate
/// that ran out days ago is almost always a clock that is wrong, not a
/// certificate that is: kept, the identity is the same one again once the
/// clock is fixed, and the fingerprints other instances recorded still match.
pub const EXPIRY_GRACE: chrono::Duration = chrono::Duration::days(30);

/// The most certificate, in DER form, that is looked at. An announcement
/// carries at most 4 KiB of PEM, so nothing longer can have been announced.
pub const MAX_CERTIFICATE_BYTES: usize = 4096;
/// The most PEM, in characters, that is looked at.
const MAX_PEM_CHARS: usize = 4096;

const CERTIFICATE_BEGIN: &str = "-----BEGIN CERTIFICATE-----";
const CERTIFICATE_END: &str = "-----END CERTIFICATE-----";
const PRIVATE_KEY_BEGIN: &str = "-----BEGIN PRIVATE KEY-----";
const PRIVATE_KEY_END: &str = "-----END PRIVATE KEY-----";

// Object identifiers, already in their DER form.
const OID_ECDSA_WITH_SHA256: &[u8] = &[0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02];
const OID_COMMON_NAME: &[u8] = &[0x55, 0x04, 0x03];
const OID_EC_PUBLIC_KEY: &[u8] = &[0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01];
const OID_PRIME256V1: &[u8] = &[0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07];
const OID_BASIC_CONSTRAINTS: &[u8] = &[0x55, 0x1d, 0x13];
const OID_EXTENDED_KEY_USAGE: &[u8] = &[0x55, 0x1d, 0x25];
const OID_SERVER_AUTH: &[u8] = &[0x2b, 0x06, 0x01, 0x05, 0x05, 0x07, 0x03, 0x01];
const OID_CLIENT_AUTH: &[u8] = &[0x2b, 0x06, 0x01, 0x05, 0x05, 0x07, 0x03, 0x02];

// DER tags, by the name of what they carry.
const SEQUENCE: u8 = 0x30;
const SET: u8 = 0x31;
const INTEGER: u8 = 0x02;
const BOOLEAN: u8 = 0x01;
const BIT_STRING: u8 = 0x03;
const OCTET_STRING: u8 = 0x04;
const OID: u8 = 0x06;
const UTF8_STRING: u8 = 0x0c;
const PRINTABLE_STRING: u8 = 0x13;
const UTC_TIME: u8 = 0x17;
const GENERALIZED_TIME: u8 = 0x18;
const EXPLICIT: u8 = 0xa0;

/// Whether `instance_id` can be the name in a certificate: one to 64 of the
/// letters, digits, `_` and `-`. Every instance id is made to fit; one that
/// does not is no identity.
pub fn is_valid_instance_id(instance_id: &str) -> bool {
    !instance_id.is_empty()
        && instance_id.len() <= 64
        && instance_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

/// A certificate from the network that is an instance's: it reads, it signs
/// itself and it names one instance. Whether it holds at a given moment is
/// [`valid_at`](Self::valid_at)'s to say.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LanCertificate {
    instance_id: String,
    fingerprint: String,
    /// The public key as an uncompressed P-256 point. It is what the
    /// self-signature is checked against, and what a handshake proves the
    /// other side holds the key to.
    public_point: Vec<u8>,
    not_before: DateTime<Utc>,
    not_after: DateTime<Utc>,
}

impl LanCertificate {
    /// The instance the certificate names.
    pub fn instance_id(&self) -> &str {
        &self.instance_id
    }

    /// Lower-case hex SHA-256 of the certificate in DER form: the one number
    /// an instance is known by.
    pub fn fingerprint(&self) -> &str {
        &self.fingerprint
    }

    /// When the certificate starts to hold.
    pub fn not_before(&self) -> DateTime<Utc> {
        self.not_before
    }

    /// When the certificate stops holding.
    pub fn not_after(&self) -> DateTime<Utc> {
        self.not_after
    }

    /// Whether the certificate holds at `now`, ends included.
    pub fn valid_at(&self, now: DateTime<Utc>) -> bool {
        self.not_before <= now && now <= self.not_after
    }

    /// Whether the certificate holds at the system's idea of now.
    pub fn valid_now(&self) -> bool {
        self.valid_at(Utc::now())
    }
}

/// This instance's identity: the certificate, the key that made it and what
/// the two come to on the network.
///
/// The key never leaves this machine, so this type does not print it and has
/// no serialization: [`load_or_create`] is what writes the file it is kept in.
#[derive(Clone)]
pub struct TlsIdentity {
    instance_id: String,
    certificate_pem: String,
    certificate_der: Vec<u8>,
    /// PKCS#8. It never leaves this machine.
    private_key_der: Vec<u8>,
    certificate: LanCertificate,
}

impl fmt::Debug for TlsIdentity {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        // Not the key, whatever a caller does with the output.
        f.debug_struct("TlsIdentity")
            .field("instance_id", &self.instance_id)
            .field("fingerprint", &self.certificate.fingerprint)
            .finish_non_exhaustive()
    }
}

impl TlsIdentity {
    /// A new key pair and the certificate for it, naming `instance_id`, taken
    /// to have been made at `now`.
    pub fn make(instance_id: &str, now: DateTime<Utc>) -> Result<Self> {
        if !is_valid_instance_id(instance_id) {
            bail!("an instance id is needed to make a LAN certificate");
        }
        // Read back before it is an identity, and made again if it does not
        // read back. Nothing in the making should fail twice, so the second
        // failure is the error: an instance that cannot get a certificate
        // cannot talk to anybody, and the caller has to hear why.
        Self::checked(|| Self::fresh(instance_id, now))
    }

    /// A certificate made by `make`, and made once more if the first does not
    /// read back. Two that do not read back is the error, and it says so.
    fn checked(mut make: impl FnMut() -> Result<Self>) -> Result<Self> {
        make().or_else(|first| {
            tracing::warn!(
                %first,
                "a LAN certificate just made does not read back; making another"
            );
            make()
                .with_context(|| format!("two certificates in a row did not read back: {first:#}"))
        })
    }

    /// A new key and a serial number nobody chose, and the certificate for
    /// them.
    fn fresh(instance_id: &str, now: DateTime<Utc>) -> Result<Self> {
        let rng = SystemRandom::new();
        let private_key = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng)
            .map_err(|_| anyhow::anyhow!("the system's random source would not make a key"))?;
        let mut serial = [0u8; 16];
        rng.fill(&mut serial).map_err(|_| {
            anyhow::anyhow!("the system's random source would not draw a serial number")
        })?;
        Self::certify(instance_id, private_key.as_ref(), serial, now)
    }

    /// The instance the identity names.
    pub fn instance_id(&self) -> &str {
        &self.instance_id
    }

    /// The certificate, as read back.
    pub fn certificate(&self) -> &LanCertificate {
        &self.certificate
    }

    /// The certificate as PEM. Public: it goes out with every announcement.
    pub fn certificate_pem(&self) -> &str {
        &self.certificate_pem
    }

    /// The certificate in DER form, for the TLS stack.
    pub fn certificate_der(&self) -> &[u8] {
        &self.certificate_der
    }

    /// The private key in DER form, PKCS#8, for the TLS stack.
    pub fn private_key_der(&self) -> &[u8] {
        &self.private_key_der
    }

    /// Lower-case hex SHA-256 of the certificate in DER form.
    pub fn fingerprint(&self) -> &str {
        self.certificate.fingerprint()
    }

    /// Whether the certificate holds at `now`.
    pub fn valid_at(&self, now: DateTime<Utc>) -> bool {
        self.certificate.valid_at(now)
    }

    /// Why nothing will talk to this instance, if its certificate does not
    /// hold at `now`. Meant for the person to read: the cause is nearly always
    /// the system clock, and nothing short of fixing it helps.
    pub fn problem_at(&self, now: DateTime<Utc>) -> Option<String> {
        if self.valid_at(now) {
            return None;
        }
        let shown = |at: DateTime<Utc>| at.to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
        Some(format!(
            "本实例的证书在当前系统时间下无效（有效期 {} 至 {}），其他实例发来的加密连接会被拒绝，本实例也连不上别人。请检查系统时间。",
            shown(self.certificate.not_before()),
            shown(self.certificate.not_after())
        ))
    }

    /// The same identity as the online-group service sees it, at `base_url`.
    pub fn lan_identity(&self, base_url: &str) -> LanIdentity {
        LanIdentity {
            instance_id: self.instance_id.clone(),
            certificate: self.certificate_pem.clone(),
            fingerprint: self.certificate.fingerprint.clone(),
            base_url: base_url.to_string(),
        }
    }

    /// What the TLS stack is given to prove this instance with: the
    /// certificate, and the key that answers for it.
    pub fn tls_pair(
        &self,
    ) -> (
        Vec<rustls::pki_types::CertificateDer<'static>>,
        rustls::pki_types::PrivateKeyDer<'static>,
    ) {
        (
            vec![rustls::pki_types::CertificateDer::from(
                self.certificate_der.clone(),
            )],
            rustls::pki_types::PrivateKeyDer::Pkcs8(rustls::pki_types::PrivatePkcs8KeyDer::from(
                self.private_key_der.clone(),
            )),
        )
    }

    /// A saved identity read back, or `None` unless the certificate reads and
    /// the key is the one it was made for. Validity is not looked at: that
    /// depends on the clock, which [`load_or_create`] judges.
    pub(crate) fn from_saved(certificate_pem: &str, private_key_pem: &str) -> Option<Self> {
        let certificate_der = der_from_pem(certificate_pem, CERTIFICATE_BEGIN, CERTIFICATE_END)?;
        let private_key_der = der_from_pem(private_key_pem, PRIVATE_KEY_BEGIN, PRIVATE_KEY_END)?;
        let key = EcdsaKeyPair::from_pkcs8(
            &ECDSA_P256_SHA256_FIXED_SIGNING,
            &private_key_der,
            &SystemRandom::new(),
        )
        .ok()?;
        let certificate = read_certificate(&certificate_der)?;
        Self::assemble(
            certificate.instance_id.clone(),
            key,
            private_key_der,
            certificate_der,
        )
    }

    /// The private key as PEM, for the identity file and nothing else.
    fn private_key_pem(&self) -> String {
        pem(PRIVATE_KEY_BEGIN, PRIVATE_KEY_END, &self.private_key_der)
    }

    /// The certificate for `key` with the serial number `serial`, taken to
    /// have been made at `now`.
    ///
    /// `instance_id` is checked by [`make`](Self::make), which is the only way
    /// in with a key nobody has chosen. If the key and the name do not make a
    /// certificate that reads back under that name, this fails rather than
    /// return an identity nobody would accept.
    fn certify(
        instance_id: &str,
        private_key: &[u8],
        serial: [u8; 16],
        now: DateTime<Utc>,
    ) -> Result<Self> {
        let rng = SystemRandom::new();
        let key = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, private_key, &rng)
            .map_err(|_| anyhow::anyhow!("the key just made does not read back"))?;
        let private_key_der = private_key.to_vec();
        let not_before = now
            .checked_sub_signed(BACKDATE)
            .context("a date too far from now for a certificate")?;
        let not_after = now
            .checked_add_signed(LIFETIME)
            .context("a date too far from now for a certificate")?;
        let name = name(instance_id);
        let signature_algorithm = signature_algorithm();
        let signed = sequence(&[
            context(0, &[integer(&[2])]),
            integer(&positive(&serial)),
            signature_algorithm.clone(),
            name.clone(),
            sequence(&[time(not_before), time(not_after)]),
            name,
            public_key_info(key.public_key().as_ref()),
            extensions(),
        ]);
        let signature = key
            .sign(&rng, &signed)
            .map_err(|_| anyhow::anyhow!("the certificate's signature could not be made"))?;
        let certificate_der = sequence(&[
            signed,
            signature_algorithm,
            bit_string(&ecdsa_signature(signature.as_ref())),
        ]);

        Self::assemble(
            instance_id.to_string(),
            key,
            private_key_der,
            certificate_der,
        )
        .context("the certificate just made does not read back")
    }

    /// The one constructor. Nothing is an identity whose certificate does not
    /// read back under the name asked for, whose key is not the one in it, or
    /// which the TLS stack will not load.
    fn assemble(
        instance_id: String,
        key: EcdsaKeyPair,
        private_key_der: Vec<u8>,
        certificate_der: Vec<u8>,
    ) -> Option<Self> {
        let certificate = read_certificate(&certificate_der)?;
        // The TLS stack reads the certificate with a reader of its own, and it
        // is the stack that proves this instance with it. A certificate it
        // will not load is no identity, however well it reads here: the two
        // readers agreed on one shape once, and it was not X.509's.
        rustls::server::ParsedCertificate::try_from(&rustls::pki_types::CertificateDer::from(
            certificate_der.as_slice(),
        ))
        .ok()?;
        if certificate.instance_id != instance_id
            || key.public_key().as_ref() != certificate.public_point.as_slice()
        {
            return None;
        }
        Some(Self {
            certificate_pem: pem(CERTIFICATE_BEGIN, CERTIFICATE_END, &certificate_der),
            instance_id,
            certificate_der,
            private_key_der,
            certificate,
        })
    }
}

/// An identity for this instance, and what was the matter with the file it was
/// kept in, when anything was.
#[derive(Debug, Clone)]
pub struct Loaded {
    pub identity: TlsIdentity,
    /// Said of a file that was there and was no identity, and so was set
    /// aside for a new one. `None` when nothing was the matter, and after a
    /// change of identity that is nobody's fault.
    pub said: Option<String>,
}

/// A new identity for `instance_id`, or the one saved under `data_dir` if it
/// can still be this instance.
///
/// The saved identity is kept when its certificate reads, its key is the one
/// the certificate was made for, it names `instance_id`, and by `now` it has
/// not been expired for more than [`EXPIRY_GRACE`]. One that has not taken
/// effect yet, or ran out only days ago, is kept: that is a clock that is
/// wrong, and regenerating would make this instance a stranger to everybody
/// who recorded its certificate. Only one long expired is replaced.
///
/// The file is never written over unread. One that cannot be read at all is an
/// error and nothing is made: the fault may well last a moment (a file held by
/// a synchronising client, a permission put right in a moment), and a new
/// identity made over it would make this instance a stranger to everybody who
/// recorded its certificate, for good. One that reads and is no identity is
/// set aside rather than written over, and [`Loaded::said`] says so.
///
/// The identity file is written when a new identity is made, and never else.
pub fn load_or_create(data_dir: &Path, instance_id: &str, now: DateTime<Utc>) -> Result<Loaded> {
    let path = data_dir.join(IDENTITY_FILE);
    let mut said = None;
    match saved(&path)? {
        Saved::Absent => {}
        Saved::Unusable(why) => said = Some(set_aside(&path, &why)?),
        Saved::Identity(identity) => {
            let expired_for = now.signed_duration_since(identity.certificate.not_after());
            if identity.instance_id == instance_id && expired_for <= EXPIRY_GRACE {
                return Ok(Loaded {
                    identity,
                    said: None,
                });
            }
            tracing::info!(
                instance = %identity.instance_id,
                "the saved LAN identity cannot be this instance any more; making a new one"
            );
        }
    }

    let identity = TlsIdentity::make(instance_id, now)?;
    let file = SavedIdentity {
        instance_id: identity.instance_id.clone(),
        certificate: identity.certificate_pem.clone(),
        private_key: identity.private_key_pem(),
        fingerprint: identity.certificate.fingerprint.clone(),
    };
    let json = serde_json::to_string_pretty(&file).context("encode the identity file")?;
    storage::write_private(&path, json.as_bytes())
        .with_context(|| format!("write the identity file {}", path.display()))?;
    Ok(Loaded { identity, said })
}

/// What the identity file holds, when there is one.
enum Saved {
    /// There is no file: as far as this directory knows, a first start.
    Absent,
    /// The file is there and reads, and is no identity: not the shape, or a
    /// key that does not answer for the certificate.
    Unusable(String),
    Identity(TlsIdentity),
}

/// The file as it was left.
///
/// A file that cannot be read at all is the error. Nobody can tell a damaged
/// file from one that is only out of reach for the moment, and the two ask for
/// opposite things: the first to be set aside, the second to be left alone
/// until it can be read.
fn saved(path: &Path) -> Result<Saved> {
    let bytes = match storage::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Saved::Absent),
        Err(error) => {
            tracing::warn!(path = %path.display(), %error, "the saved LAN identity cannot be read");
            bail!(
                "身份文件 {} 读不出来（{}）：没有生成新的身份，也没有改动这个文件。请检查它的读取权限，或稍后重启再试。",
                path.display(),
                util::root_cause(&error)
            );
        }
    };
    let why = match serde_json::from_slice::<SavedIdentity>(&bytes) {
        Err(error) => format!("不是有效的身份文件（{error}）"),
        Ok(saved) => match TlsIdentity::from_saved(&saved.certificate, &saved.private_key) {
            Some(identity) => return Ok(Saved::Identity(identity)),
            None => "证书和私钥对不上，或证书不是一份能用的实例证书".to_string(),
        },
    };
    tracing::warn!(path = %path.display(), %why, "the saved LAN identity is not one");
    Ok(Saved::Unusable(why))
}

/// A file that is not an identity: moved out of the way, and said of. What is
/// said of it is meant for the person, and says what it will cost them.
///
/// When it cannot be moved, that is the error and nothing is made in its
/// place. An identity made and not written would be another one at every
/// start, and one written over a file that could not be moved aside is what
/// this is here to keep from happening.
fn set_aside(path: &Path, why: &str) -> Result<String> {
    let kept = storage::set_aside(path).map_err(|error| {
        anyhow::anyhow!(
            "身份文件 {} {why}，也挪不开（{}）：没有生成新的身份，也没有改动这个文件。",
            path.display(),
            util::root_cause(&error)
        )
    })?;
    let kept = kept
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    tracing::warn!(
        path = %path.display(),
        %kept,
        %why,
        "the saved LAN identity is not one; it is set aside and a new identity is made"
    );
    Ok(format!(
        "本机的身份文件 {IDENTITY_FILE} {why}，已不再使用：原文件改名为 {kept} 保留，并生成了新的身份。其他设备上本机会显示为身份已变更，需要点「信任新身份」重新确认。"
    ))
}

/// What the identity file holds, in the order it is written in.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SavedIdentity {
    instance_id: String,
    certificate: String,
    private_key: String,
    fingerprint: String,
}

// ---- Reading ---------------------------------------------------------------

/// Why a certificate from the network is not one to go by.
///
/// It is for the log, and for whoever asks in code. Of it, the window is only
/// ever shown that the peer cannot be talked to: the reason is for finding out
/// what happened afterwards, and needs the certificate to mean something.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CertificateProblem {
    /// Not DER, not the shape an instance's certificate has, or not signed by
    /// its own key.
    Unreadable,
    /// It names something that is not an instance id.
    InvalidName,
    /// Its key is not a P-256 key. An RSA key or another curve is refused
    /// whatever its strength: the one key there is, is the one every instance
    /// already has.
    WrongKeyType,
    /// It has not taken effect by the moment asked of.
    NotYetValid,
    /// It has run out by the moment asked of.
    Expired,
}

impl CertificateProblem {
    /// What it comes to, in words.
    fn reported(self) -> &'static str {
        match self {
            Self::Unreadable => "it does not read as an instance's certificate",
            Self::InvalidName => "it does not name an instance",
            Self::WrongKeyType => "its key is not a P-256 key",
            Self::NotYetValid => "it has not taken effect yet",
            Self::Expired => "it has run out",
        }
    }
}

/// Read a certificate out of its DER form and say whether it holds at `now`,
/// or why it is not one to go by.
///
/// The reasons are apart here and put together again for whoever looks: a
/// certificate that does not read, one that has not taken effect and one that
/// has run out are all one thing to the window, and three different things to
/// somebody finding out why an instance cannot be talked to. They are logged,
/// and no more than logged.
pub fn examine(der: &[u8], now: DateTime<Utc>) -> Result<LanCertificate, CertificateProblem> {
    let certificate = parse(der).inspect_err(|problem| say(*problem))?;
    let problem = if now < certificate.not_before {
        CertificateProblem::NotYetValid
    } else if now > certificate.not_after {
        CertificateProblem::Expired
    } else {
        return Ok(certificate);
    };
    say(problem);
    Err(problem)
}

/// [`examine`] on a PEM, which is how a certificate is announced. A PEM that
/// is not one whole certificate does not read.
pub fn examine_pem(pem: &str, now: DateTime<Utc>) -> Result<LanCertificate, CertificateProblem> {
    examine(
        &der_from_certificate_pem(pem).ok_or(CertificateProblem::Unreadable)?,
        now,
    )
}

/// Read a certificate out of its DER form, or `None` for anything that is not
/// exactly an instance's certificate. Says nothing of why not: it is for a
/// certificate of this instance's own, and for whoever has
/// [`examine`]'s word already.
///
/// What is accepted is one shape and no other: an X.509 v3 certificate,
/// well-formed DER throughout, self-signed with ECDSA P-256 and SHA-256,
/// whose issuer and subject are the same name and that name is one `CN` that
/// is an instance id, with a P-256 public key and exactly the two extensions
/// an instance's certificate carries. Everything else is `None`, and nothing
/// here panics or reads out of bounds on whatever `der` is.
///
/// Validity in time is left to [`LanCertificate::valid_at`]: a certificate
/// that has run out is still the certificate it was. Why one is `None` is
/// [`examine`]'s to say.
pub fn read_certificate(der: &[u8]) -> Option<LanCertificate> {
    parse(der).ok()
}

/// The instance a certificate says it is, read as far as its name and no
/// further.
///
/// For a certificate that [`examine`] refuses after it has read that far: one
/// that has run out or not taken effect yet, or that is written with another
/// key than a P-256 one, still says whose it is, and that is worth knowing
/// when what to do next depends on whether it is the instance looked for.
///
/// Nothing is gone by here. Whether the certificate signs itself, whether its
/// key is one anything can be checked against, whether it holds: not asked.
/// Up to its name the certificate has to read as an instance's does, and it
/// has to name one instance. One that does not read that far names nobody,
/// and so is `None`.
pub fn names(der: &[u8]) -> Option<&str> {
    if der.is_empty() || der.len() > MAX_CERTIFICATE_BYTES {
        return None;
    }
    // As far as the signed part, and no further: what comes after it is the
    // signature, which is not looked at here.
    let inside = Reader::new(der).expect(SEQUENCE)?;
    let signed = Reader::new(inside).whole(SEQUENCE)?;
    read_named(signed, false)
        .ok()
        .map(|named| named.instance_id)
}

/// The DER of a PEM that holds exactly one certificate, or `None` for anything
/// else: more than one, anything before or after, characters that are not
/// base64, more than 4 KiB of it.
pub fn der_from_certificate_pem(pem: &str) -> Option<Vec<u8>> {
    der_from_pem(pem, CERTIFICATE_BEGIN, CERTIFICATE_END)
}

/// A certificate in DER form as the PEM it is announced and saved in.
pub fn certificate_to_pem(der: &[u8]) -> String {
    pem(CERTIFICATE_BEGIN, CERTIFICATE_END, der)
}

const UNREADABLE: CertificateProblem = CertificateProblem::Unreadable;

/// Debug and no more: anybody on the LAN can announce a certificate, and one
/// that does not read is cheap to make.
fn say(problem: CertificateProblem) {
    tracing::debug!(
        problem = ?problem,
        said = problem.reported(),
        "a certificate from the network is not one to go by"
    );
}

/// The reading itself, without a word said about what does not read.
fn parse(der: &[u8]) -> Result<LanCertificate, CertificateProblem> {
    if der.is_empty() || der.len() > MAX_CERTIFICATE_BYTES {
        return Err(UNREADABLE);
    }
    let mut reader = Reader::new(der);
    let mut certificate = Reader::new(reader.expect(SEQUENCE).ok_or(UNREADABLE)?);
    // The signed part as it is written, its tag and length included: those are
    // signed too, and were signed.
    let signed = certificate.whole(SEQUENCE).ok_or(UNREADABLE)?;
    if certificate.expect(SEQUENCE) != Some(signature_algorithm_inside().as_slice()) {
        return Err(UNREADABLE);
    }
    let signature = certificate.expect(BIT_STRING).ok_or(UNREADABLE)?;
    if !certificate.is_empty() || !reader.is_empty() {
        return Err(UNREADABLE);
    }

    let parts = read_signed(signed)?;
    let signature = read_signature(signature).ok_or(UNREADABLE)?;
    // Signed with its own key, or it is not the instance's word about itself.
    UnparsedPublicKey::new(&ECDSA_P256_SHA256_FIXED, parts.public_point)
        .verify(signed, &signature)
        .map_err(|_| UNREADABLE)?;

    Ok(LanCertificate {
        instance_id: parts.instance_id.to_string(),
        fingerprint: fingerprint(der),
        public_point: parts.public_point.to_vec(),
        not_before: parts.not_before,
        not_after: parts.not_after,
    })
}

struct Signed<'a> {
    instance_id: &'a str,
    public_point: &'a [u8],
    not_before: DateTime<Utc>,
    not_after: DateTime<Utc>,
}

/// What there is of a certificate before its public key.
struct Named<'a> {
    instance_id: &'a str,
    not_before: DateTime<Utc>,
    not_after: DateTime<Utc>,
    /// What is left of the signed part, from the public key on.
    rest: Reader<'a>,
}

/// The part of a certificate that is signed, which is everything it says
/// about the instance: version, serial, algorithms, names, validity and key.
/// Given as it is written, tag and length first.
fn read_signed(signed: &[u8]) -> Result<Signed<'_>, CertificateProblem> {
    let mut named = read_named(signed, true)?;
    let mut key_info = Reader::new(named.rest.expect(SEQUENCE).ok_or(UNREADABLE)?);
    let public_point = read_public_point(&mut key_info)?;
    if !key_info.is_empty() {
        return Err(UNREADABLE);
    }
    // `[3]` holds the list, and the list holds the extensions: one inside the other, the way X.509 writes them.
    let mut rest = named.rest;
    rest.within(EXPLICIT | 3, |list| list.within(SEQUENCE, read_extensions))
        .ok_or(UNREADABLE)?;
    if !rest.is_empty() {
        return Err(UNREADABLE);
    }
    Ok(Signed {
        instance_id: named.instance_id,
        public_point,
        not_before: named.not_before,
        not_after: named.not_after,
    })
}

/// The signed part of a certificate as far as the instance it names, with
/// nothing after the name read.
///
/// `signed_as_an_instance_s` says whether the certificate has to say it is
/// signed the way an instance's certificate is. One that is read to be gone
/// by has to: nothing else is one. One that is only asked whose it is does
/// not: a certificate signed another way still says so, and it is exactly the
/// ones written with another key or signature that [`examine`] refuses after
/// their name has been read.
fn read_named<'a>(
    signed: &'a [u8],
    signed_as_an_instance_s: bool,
) -> Result<Named<'a>, CertificateProblem> {
    let mut reader = Reader::new(signed);
    let mut reader = Reader::new(reader.expect(SEQUENCE).ok_or(UNREADABLE)?);
    // X.509 v3, and only v3: a version is written in from v3 on.
    let version = reader
        .within(EXPLICIT, |version| version.expect(INTEGER))
        .ok_or(UNREADABLE)?;
    if version != [2] {
        return Err(UNREADABLE);
    }
    let serial = reader.expect(INTEGER).ok_or(UNREADABLE)?;
    if serial.is_empty() || serial.len() > 20 {
        return Err(UNREADABLE);
    }
    let algorithm = reader.expect(SEQUENCE).ok_or(UNREADABLE)?;
    if signed_as_an_instance_s && algorithm != signature_algorithm_inside() {
        return Err(UNREADABLE);
    }
    let issuer = reader.expect(SEQUENCE).ok_or(UNREADABLE)?;
    let (not_before, not_after) = reader.within(SEQUENCE, read_validity).ok_or(UNREADABLE)?;
    let subject = reader.expect(SEQUENCE).ok_or(UNREADABLE)?;
    // A certificate that somebody issued is not an identity here, whoever the
    // issuer says it is.
    if issuer != subject {
        return Err(UNREADABLE);
    }
    let instance_id = common_name(subject)?;
    Ok(Named {
        instance_id,
        not_before,
        not_after,
        rest: reader,
    })
}

/// The one name in a certificate: one `CN`, and nothing else in the name.
fn common_name(name: &[u8]) -> Result<&str, CertificateProblem> {
    let mut reader = Reader::new(name);
    let value = reader
        .within(SET, |set| {
            set.within(SEQUENCE, |attribute| {
                if attribute.expect(OID)? != OID_COMMON_NAME {
                    return None;
                }
                let (tag, text) = attribute.any()?;
                // Both carry the same bytes for the characters an instance id is made of.
                if tag != UTF8_STRING && tag != PRINTABLE_STRING {
                    return None;
                }
                std::str::from_utf8(text).ok()
            })
        })
        .ok_or(UNREADABLE)?;
    if !reader.is_empty() {
        return Err(UNREADABLE);
    }
    // Well written, and naming something that is no instance: a different fault from not being written right.
    if !is_valid_instance_id(value) {
        return Err(CertificateProblem::InvalidName);
    }
    Ok(value)
}

fn read_validity(validity: &mut Reader<'_>) -> Option<(DateTime<Utc>, DateTime<Utc>)> {
    let not_before = read_time(validity)?;
    let not_after = read_time(validity)?;
    (not_before < not_after).then_some((not_before, not_after))
}

/// A `Time`, which X.509 writes as UTCTime to 2049 and GeneralizedTime from
/// 2050 on: whole seconds, UTC, and no other form.
fn read_time(reader: &mut Reader<'_>) -> Option<DateTime<Utc>> {
    let (tag, text) = reader.any()?;
    let year_digits = match tag {
        UTC_TIME => 2,
        GENERALIZED_TIME => 4,
        _ => return None,
    };
    // YYMMDDHHMMSSZ, or the same with four digits for the year.
    let digits = text.strip_suffix(b"Z")?;
    if digits.len() != year_digits + 10 || !digits.iter().all(u8::is_ascii_digit) {
        return None;
    }
    let pair = |at: usize| -> u32 {
        digits[at..at + 2]
            .iter()
            .fold(0, |value, digit| value * 10 + u32::from(digit - b'0'))
    };
    let year = match year_digits {
        2 => {
            let two = pair(0) as i32;
            if two < 50 {
                2000 + two
            } else {
                1900 + two
            }
        }
        _ => (pair(0) * 100 + pair(2)) as i32,
    };
    // Whether the day, hour, minute and second exist is the calendar's to say.
    let date = chrono::NaiveDate::from_ymd_opt(year, pair(year_digits), pair(year_digits + 2))?;
    let time = date.and_hms_opt(
        pair(year_digits + 4),
        pair(year_digits + 6),
        pair(year_digits + 8),
    )?;
    Some(DateTime::from_naive_utc_and_offset(time, Utc))
}

/// The public key, which has to be a P-256 key written as an uncompressed
/// point: the one kind every instance's certificate has.
fn read_public_point<'a>(info: &mut Reader<'a>) -> Result<&'a [u8], CertificateProblem> {
    let algorithm = info.expect(SEQUENCE).ok_or(UNREADABLE)?;
    // Anything but the one key an instance has is refused for what it is, before a byte of it is looked at.
    if algorithm != key_algorithm_inside() {
        return Err(CertificateProblem::WrongKeyType);
    }
    let bits = info.expect(BIT_STRING).ok_or(UNREADABLE)?;
    let (&unused, point) = bits.split_first().ok_or(UNREADABLE)?;
    // 0x04 says uncompressed; X and Y follow, 32 bytes each.
    if unused != 0 || point.len() != 65 || point[0] != 0x04 {
        return Err(UNREADABLE);
    }
    Ok(point)
}

/// The two extensions an instance's certificate carries and no others: that
/// it may vouch for itself, and that it is good for both ends of a connection.
fn read_extensions(extensions: &mut Reader<'_>) -> Option<()> {
    let mut constraints = false;
    let mut usage = false;
    for _ in 0..2 {
        let mut extension = Reader::new(extensions.expect(SEQUENCE)?);
        let kind = extension.expect(OID)?;
        let mut critical = false;
        if extension.next_tag() == Some(BOOLEAN) {
            critical = extension.expect(BOOLEAN)? == [0xff];
        }
        let value = extension.expect(OCTET_STRING)?;
        extension.is_empty().then_some(())?;
        if kind == OID_BASIC_CONSTRAINTS {
            // Marked critical, as one that changes what a certificate means has to be.
            if !critical || value != sequence(&[boolean(true)]) {
                return None;
            }
            constraints = true;
        } else if kind == OID_EXTENDED_KEY_USAGE {
            if critical || value != sequence(&[oid(OID_SERVER_AUTH), oid(OID_CLIENT_AUTH)]) {
                return None;
            }
            usage = true;
        } else {
            return None;
        }
    }
    extensions.is_empty().then_some(())?;
    (constraints && usage).then_some(())
}

/// The signature, as the 64 bytes ring wants: `r` and `s`, left-padded.
fn read_signature(bits: &[u8]) -> Option<[u8; 64]> {
    let (&unused, body) = bits.split_first()?;
    if unused != 0 {
        return None;
    }
    let mut outer = Reader::new(body);
    let mut pair = Reader::new(outer.expect(SEQUENCE)?);
    outer.is_empty().then_some(())?;
    let mut signature = [0u8; 64];
    left_pad(pair.expect(INTEGER)?, &mut signature[..32])?;
    left_pad(pair.expect(INTEGER)?, &mut signature[32..])?;
    pair.is_empty().then_some(signature)
}

/// A positive integer out of its DER form, right-aligned in `into`.
fn left_pad(integer: &[u8], into: &mut [u8]) -> Option<()> {
    // DER keeps the sign bit clear of the value with a zero in front that is
    // not a digit.
    let digits = if integer.len() > 1 && integer[0] == 0 {
        &integer[1..]
    } else {
        integer
    };
    if digits.is_empty() || digits.len() > into.len() {
        return None;
    }
    let start = into.len() - digits.len();
    into[start..].copy_from_slice(digits);
    Some(())
}

/// What is left to be read of a well-formed certificate.
#[derive(Clone, Copy)]
struct Reader<'a> {
    rest: &'a [u8],
}

impl<'a> Reader<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        Self { rest: bytes }
    }

    fn is_empty(&self) -> bool {
        self.rest.is_empty()
    }

    fn take(&mut self, count: usize) -> Option<&'a [u8]> {
        let (head, tail) = self.rest.split_at_checked(count)?;
        self.rest = tail;
        Some(head)
    }

    fn next_tag(&self) -> Option<u8> {
        self.rest.first().copied()
    }

    /// The length of the next thing, in the one form DER allows: definite,
    /// and in as few bytes as fit.
    fn length(&mut self) -> Option<usize> {
        let first = self.take(1)?[0];
        if first < 0x80 {
            return Some(usize::from(first));
        }
        let count = usize::from(first & 0x7f);
        // 0x80 is the indefinite form, which DER does not have, and nothing
        // this small needs more than two bytes to say how long it is.
        if !(1..=2).contains(&count) {
            return None;
        }
        let mut length = 0usize;
        for &byte in self.take(count)? {
            length = length * 256 + usize::from(byte);
        }
        let smallest = if count == 1 { 0x80 } else { 0x100 };
        (length >= smallest).then_some(length)
    }

    /// The next thing in the certificate, as its tag and its content.
    fn any(&mut self) -> Option<(u8, &'a [u8])> {
        let tag = self.take(1)?[0];
        let length = self.length()?;
        Some((tag, self.take(length)?))
    }

    /// The next thing, provided it is tagged `tag`.
    fn expect(&mut self, tag: u8) -> Option<&'a [u8]> {
        let (found, content) = self.any()?;
        (found == tag).then_some(content)
    }

    /// The next thing, provided it is tagged `tag`, as it is written: its tag
    /// and length too. A signature is over exactly these bytes.
    fn whole(&mut self, tag: u8) -> Option<&'a [u8]> {
        let as_it_came = self.rest;
        let content = self.expect(tag)?;
        let header = as_it_came.len() - content.len() - self.rest.len();
        // Both are slices of one longer slice, and `content` begins `header` bytes in.
        Some(&as_it_came[..header + content.len()])
    }

    /// The next thing, provided it is tagged `tag`, with `parse` reading its
    /// content and using all of it.
    fn within<T>(
        &mut self,
        tag: u8,
        parse: impl FnOnce(&mut Reader<'a>) -> Option<T>,
    ) -> Option<T> {
        let mut inner = Reader::new(self.expect(tag)?);
        let value = parse(&mut inner)?;
        inner.is_empty().then_some(value)
    }
}

// ---- Writing ---------------------------------------------------------------

fn tlv(tag: u8, content: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(content.len() + 4);
    out.push(tag);
    let length = content.len();
    if length < 0x80 {
        out.push(length as u8);
    } else if length < 0x100 {
        out.push(0x81);
        out.push(length as u8);
    } else {
        // Nothing written here comes near 64 KiB.
        out.push(0x82);
        out.push((length >> 8) as u8);
        out.push(length as u8);
    }
    out.extend_from_slice(content);
    out
}

fn sequence(parts: &[Vec<u8>]) -> Vec<u8> {
    tlv(SEQUENCE, &parts.concat())
}

fn oid(oid: &[u8]) -> Vec<u8> {
    tlv(OID, oid)
}

fn integer(digits: &[u8]) -> Vec<u8> {
    tlv(INTEGER, digits)
}

/// A positive integer in the one form DER allows: no zero in front of it
/// unless the sign bit needs keeping clear.
fn positive(value: &[u8]) -> Vec<u8> {
    let first = value
        .iter()
        .position(|&byte| byte != 0)
        .unwrap_or(value.len() - 1);
    let digits = &value[first..];
    let mut out = Vec::with_capacity(digits.len() + 1);
    if digits[0] & 0x80 != 0 {
        out.push(0);
    }
    out.extend_from_slice(digits);
    out
}

fn boolean(value: bool) -> Vec<u8> {
    tlv(BOOLEAN, &[u8::from(value) * 0xff])
}

fn bit_string(bytes: &[u8]) -> Vec<u8> {
    // The first content byte is the count of unused bits at the end, of which there are none.
    let mut content = Vec::with_capacity(bytes.len() + 1);
    content.push(0);
    content.extend_from_slice(bytes);
    tlv(BIT_STRING, &content)
}

fn octet_string(bytes: &[u8]) -> Vec<u8> {
    tlv(OCTET_STRING, bytes)
}

/// A constructed, context-specific tag: `[tag] EXPLICIT` around `parts`.
fn context(tag: u8, parts: &[Vec<u8>]) -> Vec<u8> {
    tlv(EXPLICIT | tag, &parts.concat())
}

/// The extensions of an instance's certificate: `[3] EXPLICIT SEQUENCE OF
/// Extension`, and the two there are. One certificate serves at both ends of
/// a connection, so it has to be allowed to vouch for itself, and to be used
/// for a server and for a client alike.
///
/// The list is a thing of its own around them. Without it the certificate
/// still read with this module's own reader, and with nobody else's: the TLS
/// library, which is handed the certificate to prove this instance with,
/// refused it as badly encoded.
fn extensions() -> Vec<u8> {
    context(
        3,
        &[sequence(&[
            sequence(&[
                oid(OID_BASIC_CONSTRAINTS),
                boolean(true),
                octet_string(&sequence(&[boolean(true)])),
            ]),
            sequence(&[
                oid(OID_EXTENDED_KEY_USAGE),
                octet_string(&sequence(&[oid(OID_SERVER_AUTH), oid(OID_CLIENT_AUTH)])),
            ]),
        ])],
    )
}

/// A name with exactly one value in it, the common name.
fn name(instance_id: &str) -> Vec<u8> {
    sequence(&[tlv(
        SET,
        &sequence(&[
            oid(OID_COMMON_NAME),
            tlv(UTF8_STRING, instance_id.as_bytes()),
        ]),
    )])
}

/// The signature algorithm, the same in both places a certificate names it.
fn signature_algorithm() -> Vec<u8> {
    tlv(SEQUENCE, &signature_algorithm_inside())
}

/// What a reader is given of the signature algorithm: the inside of it,
/// without its tag and length. A reader hands out what a tag holds, so this
/// is what its content is compared with, and never the whole thing.
fn signature_algorithm_inside() -> Vec<u8> {
    oid(OID_ECDSA_WITH_SHA256)
}

/// What a reader is given of the algorithm of a P-256 key.
fn key_algorithm_inside() -> Vec<u8> {
    [oid(OID_EC_PUBLIC_KEY), oid(OID_PRIME256V1)].concat()
}

fn public_key_info(point: &[u8]) -> Vec<u8> {
    sequence(&[tlv(SEQUENCE, &key_algorithm_inside()), bit_string(point)])
}

/// UTCTime to 2049 and GeneralizedTime from 2050, as X.509 requires.
fn time(at: DateTime<Utc>) -> Vec<u8> {
    if at.year() < 2050 {
        tlv(UTC_TIME, at.format("%y%m%d%H%M%SZ").to_string().as_bytes())
    } else {
        tlv(
            GENERALIZED_TIME,
            at.format("%Y%m%d%H%M%SZ").to_string().as_bytes(),
        )
    }
}

/// An ECDSA signature as ring gives it, `r` and `s` 32 bytes each, as the DER
/// a certificate carries it in.
fn ecdsa_signature(signature: &[u8]) -> Vec<u8> {
    let (r, s) = signature.split_at(32);
    sequence(&[integer(&positive(r)), integer(&positive(s))])
}

fn fingerprint(der: &[u8]) -> String {
    use std::fmt::Write as _;
    Sha256::digest(der)
        .iter()
        .fold(String::with_capacity(64), |mut hex, byte| {
            // Writing to a String cannot fail.
            let _ = write!(hex, "{byte:02x}");
            hex
        })
}

fn pem(begin: &str, end: &str, der: &[u8]) -> String {
    let body = base64::engine::general_purpose::STANDARD.encode(der);
    let mut pem = String::with_capacity(body.len() + body.len() / 64 + begin.len() + end.len() + 2);
    pem.push_str(begin);
    pem.push('\n');
    for line in body.as_bytes().chunks(64) {
        // base64 of anything is ASCII.
        pem.push_str(std::str::from_utf8(line).unwrap_or_default());
        pem.push('\n');
    }
    pem.push_str(end);
    pem.push('\n');
    pem
}

/// The DER inside one PEM block and nothing more: no second block, nothing
/// around it, no character that is not base64 or a line break.
fn der_from_pem(pem: &str, begin: &str, end: &str) -> Option<Vec<u8>> {
    if pem.len() > MAX_PEM_CHARS {
        return None;
    }
    let pem = pem.trim();
    let after_begin = pem.strip_prefix(begin)?;
    let after_newline = after_begin
        .strip_prefix("\r\n")
        .or_else(|| after_begin.strip_prefix('\n'))?;
    let before_end = after_newline.strip_suffix(end)?;
    let body = before_end
        .strip_suffix("\r\n")
        .or_else(|| before_end.strip_suffix('\n'))?;
    let compact: String = body
        .chars()
        .filter(|character| !matches!(character, '\r' | '\n'))
        .collect();
    // At most the two `=` that close base64, and only at the end.
    let digits = compact.trim_end_matches('=');
    let padding = compact.len() - digits.len();
    let well_formed = padding <= 2
        && !compact.is_empty()
        && digits
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'+' || byte == b'/');
    if !well_formed {
        return None;
    }
    base64::engine::general_purpose::STANDARD
        .decode(compact.as_bytes())
        .ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::{SubsecRound, TimeDelta, TimeZone};
    use serde_json::json;
    use std::collections::HashSet;

    use super::super::testing::Scratch;

    /// Now, to the second: a certificate says no more of a moment than that.
    fn now() -> DateTime<Utc> {
        Utc::now().trunc_subsecs(0)
    }

    /// Days, as `chrono` counts them.
    fn days(count: i64) -> TimeDelta {
        TimeDelta::days(count)
    }

    /// The identity [`load_or_create`] came to, in tests that care for
    /// nothing else of what it says.
    fn identity_of(loaded: Result<Loaded>) -> TlsIdentity {
        loaded.expect("an identity").identity
    }

    /// The names in `dir`, in order.
    fn entries(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(dir)
            .expect("the directory")
            .map(|entry| {
                entry
                    .expect("an entry")
                    .file_name()
                    .to_string_lossy()
                    .into_owned()
            })
            .collect();
        names.sort();
        names
    }

    /// A directory closed to writing: nothing in it can be moved or renamed
    /// while this is held.
    #[cfg(unix)]
    struct Closed(std::path::PathBuf);

    #[cfg(unix)]
    impl Closed {
        fn close(dir: &Path) -> Self {
            use std::os::unix::fs::PermissionsExt;
            let mut closed = std::fs::metadata(dir).expect("the directory").permissions();
            closed.set_mode(0o500);
            std::fs::set_permissions(dir, closed).expect("close the directory");
            Self(dir.to_path_buf())
        }
    }

    #[cfg(unix)]
    impl Drop for Closed {
        fn drop(&mut self) {
            use std::os::unix::fs::PermissionsExt;
            let mut open = std::fs::metadata(&self.0)
                .expect("the directory")
                .permissions();
            open.set_mode(0o700);
            let _ = std::fs::set_permissions(&self.0, open);
        }
    }

    /// What anybody computing the fingerprint of `der` would get.
    fn sha256_hex(der: &[u8]) -> String {
        der.iter()
            .fold(Sha256::new(), |hash, byte| hash.chain_update([*byte]))
            .finalize()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect()
    }

    /// The serial number as it is written in a certificate.
    fn serial_of(der: &[u8]) -> Vec<u8> {
        let mut certificate = Reader::new(der);
        let mut inside = Reader::new(certificate.expect(SEQUENCE).expect("a certificate"));
        let signed = inside.whole(SEQUENCE).expect("the signed part");
        let mut tbs = Reader::new(
            Reader::new(signed)
                .expect(SEQUENCE)
                .expect("the signed part"),
        );
        let version = tbs
            .within(EXPLICIT, |version| version.expect(INTEGER))
            .expect("a version");
        assert_eq!(version, [2]);
        tbs.expect(INTEGER)
            .map(<[u8]>::to_vec)
            .expect("a serial number")
    }

    /// Whether a positive integer is written as DER says it must be: a zero
    /// in front only where the sign bit needs keeping clear, and never all
    /// zeros.
    fn is_shortest(integer: &[u8]) -> bool {
        !integer.is_empty()
            && integer.iter().any(|&byte| byte != 0)
            && !(integer.len() > 1 && integer[0] == 0 && integer[1] & 0x80 == 0)
    }

    /// A key nobody has chosen.
    fn a_key() -> EcdsaKeyPair {
        let rng = SystemRandom::new();
        let pkcs8 = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng)
            .expect("the system's random source makes a key");
        EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, pkcs8.as_ref(), &rng)
            .expect("the key reads back")
    }

    /// A certificate read back, with the reader of this module.
    fn read(der: &[u8]) -> LanCertificate {
        read_certificate(der)
            .unwrap_or_else(|| panic!("it does not read: {:02x?}", &der[..der.len().min(48)]))
    }

    /// A certificate put together out of the parts a test chooses, and signed
    /// with `signer`. For saying what a certificate is refused for when all
    /// but one thing about it is right.
    #[allow(clippy::too_many_arguments)]
    fn hand_made(
        signer: &EcdsaKeyPair,
        issued_by: &str,
        who: &str,
        key_info: Vec<u8>,
        version: u8,
        extensions: Vec<Vec<u8>>,
        at: DateTime<Utc>,
    ) -> Vec<u8> {
        let signed = sequence(&[
            context(0, &[integer(&[version])]),
            integer(&[0x5a]),
            signature_algorithm(),
            name(issued_by),
            sequence(&[time(at - BACKDATE), time(at + LIFETIME)]),
            name(who),
            key_info,
            context(3, &[sequence(&extensions)]),
        ]);
        let signature = signer
            .sign(&SystemRandom::new(), &signed)
            .expect("a signature");
        sequence(&[
            signed,
            signature_algorithm(),
            bit_string(&ecdsa_signature(signature.as_ref())),
        ])
    }

    /// The two extensions an instance's certificate carries.
    fn the_extensions() -> Vec<Vec<u8>> {
        vec![
            sequence(&[
                oid(OID_BASIC_CONSTRAINTS),
                boolean(true),
                octet_string(&sequence(&[boolean(true)])),
            ]),
            sequence(&[
                oid(OID_EXTENDED_KEY_USAGE),
                octet_string(&sequence(&[oid(OID_SERVER_AUTH), oid(OID_CLIENT_AUTH)])),
            ]),
        ]
    }

    /// A public key written the way one is, for each kind of key that is not
    /// the one an instance has.
    fn keys_that_are_not_p256() -> Vec<(&'static str, Vec<u8>)> {
        vec![
            (
                "RSA",
                sequence(&[
                    sequence(&[
                        oid(&[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01]),
                        tlv(0x05, &[]),
                    ]),
                    bit_string(&[0x30, 0x03, 0x02, 0x01, 0x7f]),
                ]),
            ),
            (
                "P-384",
                sequence(&[
                    sequence(&[oid(OID_EC_PUBLIC_KEY), oid(&[0x2b, 0x81, 0x04, 0x00, 0x22])]),
                    bit_string(&[0x04; 97]),
                ]),
            ),
            (
                "P-521",
                sequence(&[
                    sequence(&[oid(OID_EC_PUBLIC_KEY), oid(&[0x2b, 0x81, 0x04, 0x00, 0x23])]),
                    bit_string(&[0x04; 133]),
                ]),
            ),
            (
                "Ed25519",
                sequence(&[
                    sequence(&[oid(&[0x2b, 0x65, 0x70])]),
                    bit_string(&[0x42; 32]),
                ]),
            ),
        ]
    }

    /// A certificate made on 2026-11-30 by the version of this channel that
    /// ran under Node, for an instance called `ts-made`. The key behind it
    /// was thrown away with the making of it, so it is nobody's.
    const MADE_BY_THE_VERSION_BEFORE: &str = "-----BEGIN CERTIFICATE-----\nMIIBUzCB+qADAgECAhATaReyzzvWgeWZbPxC2PPUMAoGCCqGSM49BAMCMBIxEDAO\nBgNVBAMMB3RzLW1hZGUwHhcNMjYxMTI5MTU0MTA4WhcNMzYxMTI3MTU0MTA4WjAS\nMRAwDgYDVQQDDAd0cy1tYWRlMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAESeXv\nLCb/LrwrrEeTw2afzlZTdUW1pHwaFhkJp9j7kgKmyboOkG779RS4yKccXnFAk5Bc\nX9czrAWWgC7wZ/55lqMyMDAwDwYDVR0TAQH/BAUwAwEB/zAdBgNVHSUEFjAUBggr\nBgEFBQcDAQYIKwYBBQUHAwIwCgYIKoZIzj0EAwIDSAAwRQIhANcnCufIFcDa6SY+\ne6M8zur1DFA0Nwclf2bOai3Y+OoqAiAEkLBICX+YcrvkChNm1VKzkja1FORlqBnn\n/Ky3kOgdew==\n-----END CERTIFICATE-----\n";

    /// A certificate that is an instance's in every way, for the key of
    /// `signer`.
    fn proper(signer: &EcdsaKeyPair, who: &str, at: DateTime<Utc>) -> Vec<u8> {
        hand_made(
            signer,
            who,
            who,
            public_key_info(signer.public_key().as_ref()),
            2,
            the_extensions(),
            at,
        )
    }

    #[test]
    fn a_made_certificate_is_the_one_shape_every_instance_reads() {
        let at = now();
        let identity = TlsIdentity::make("alice", at).expect("an identity");
        let der = identity.certificate_der();

        let certificate = read(der);
        assert_eq!(certificate.instance_id(), "alice");
        assert_eq!(identity.instance_id(), "alice");
        assert_eq!(identity.certificate(), &certificate);

        // The fingerprint is of the whole certificate exactly as it is
        // written, and is what anybody computing it would get.
        assert_eq!(certificate.fingerprint(), sha256_hex(der));
        assert_eq!(identity.fingerprint(), certificate.fingerprint());
        assert_eq!(certificate.fingerprint().len(), 64);
        assert!(certificate
            .fingerprint()
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)));

        // From a day before it was made to ten years after.
        assert_eq!(certificate.not_before(), at - BACKDATE);
        assert_eq!(certificate.not_after(), at + LIFETIME);
        assert!(certificate.valid_at(at));
        assert!(certificate.valid_at(at + LIFETIME));
        assert!(!certificate.valid_at(at - BACKDATE - days(1)));
        assert!(!certificate.valid_at(at + LIFETIME + days(1)));
        assert_eq!(identity.problem_at(at), None);

        // PEM, there and back: how a certificate is announced and saved.
        let pem = identity.certificate_pem();
        assert!(pem.starts_with("-----BEGIN CERTIFICATE-----\n"));
        assert!(pem.ends_with("-----END CERTIFICATE-----\n"));
        assert_eq!(der_from_certificate_pem(pem).as_deref(), Some(der));
        assert_eq!(certificate_to_pem(der), pem);
        assert_eq!(examine_pem(pem, at), Ok(certificate.clone()));

        // What is announced.
        let announced = identity.lan_identity("https://192.168.1.2:19529");
        assert_eq!(announced.instance_id, "alice");
        assert_eq!(announced.certificate, pem);
        assert_eq!(announced.fingerprint, certificate.fingerprint());
        assert_eq!(announced.base_url, "https://192.168.1.2:19529");

        // The key is this instance's alone: it is in nothing the identity prints.
        let printed = format!("{identity:?}");
        assert!(printed.contains(identity.fingerprint()));
        assert!(printed.contains("alice"));
        assert!(!printed.contains("PRIVATE KEY"));
        let key = base64::engine::general_purpose::STANDARD.encode(identity.private_key_der());
        assert!(!printed.contains(&key));
        assert!(!identity.certificate_pem().contains(&key));

        // Every instance id there can be.
        for id in [
            "a".to_string(),
            "_".to_string(),
            "-".to_string(),
            "A0_-".repeat(16),
            "0".repeat(64),
        ] {
            let identity = TlsIdentity::make(&id, at).expect("an identity");
            let certificate = read(identity.certificate_der());
            assert_eq!(certificate.instance_id(), id);
            assert_eq!(
                certificate.fingerprint(),
                sha256_hex(identity.certificate_der())
            );
        }
        for not_an_id in [
            "".to_string(),
            "a b".to_string(),
            "alice/bob".to_string(),
            "a.b".to_string(),
            "alice:bob".to_string(),
            "阿".to_string(),
            "a".repeat(65),
        ] {
            assert!(!is_valid_instance_id(&not_an_id), "{not_an_id:?}");
            assert!(TlsIdentity::make(&not_an_id, at).is_err(), "{not_an_id:?}");
        }
    }

    #[test]
    fn a_certificate_made_here_is_what_the_tls_library_loads() {
        // The library is handed the certificate to prove this instance with, and reads it with a reader of its own. Reading here is not reading there.
        let identity = TlsIdentity::make("alice", now()).expect("an identity");
        let der = rustls::pki_types::CertificateDer::from(identity.certificate_der().to_vec());
        assert!(
            rustls::server::ParsedCertificate::try_from(&der).is_ok(),
            "the TLS library does not read the certificate made here"
        );
        assert!(super::super::server::config(&identity).is_ok());
    }

    #[test]
    fn a_certificate_made_by_the_version_before_is_read_here() {
        // An instance that already has a certificate keeps it across the change of implementation, and so keeps its fingerprint: nobody has to trust it again.
        let der =
            der_from_certificate_pem(MADE_BY_THE_VERSION_BEFORE).expect("one certificate in PEM");
        let certificate = read(&der);
        assert_eq!(certificate.instance_id(), "ts-made");
        assert_eq!(
            certificate.fingerprint(),
            "4b681e2c013d8d6558871bc2ecc0f1fc4854fa408a3187750e76ad5055413107"
        );
        assert_eq!(certificate.fingerprint(), sha256_hex(&der));
        let at = |text: &str| text.parse::<DateTime<Utc>>().expect("a date");
        assert_eq!(certificate.not_before(), at("2026-11-29T15:41:08Z"));
        assert_eq!(certificate.not_after(), at("2036-11-27T15:41:08Z"));
        assert_eq!(
            certificate_to_pem(&der),
            MADE_BY_THE_VERSION_BEFORE,
            "the PEM this writes is the PEM that was saved"
        );

        // What is made here is the same certificate everywhere but in the key, the serial number and the time.
        let here = TlsIdentity::make("ts-made", now()).expect("an identity");
        let made_here = here.certificate_der();
        assert_eq!(
            read_certificate(made_here)
                .map(|read| read.instance_id().to_string())
                .as_deref(),
            Some("ts-made")
        );
        let part = |hex: &str| -> Vec<u8> {
            assert_eq!(hex.len() % 2, 0, "an odd number of hex digits");
            (0..hex.len() / 2)
                .map(|at| u8::from_str_radix(&hex[at * 2..at * 2 + 2], 16).expect("hex"))
                .collect()
        };
        let algorithm = part("300a06082a8648ce3d040302");
        // The same length everywhere but in the serial number and the
        // signature. Those two are the numbers that were drawn, each written
        // with or without the byte that keeps its sign bit clear, and so
        // each a byte longer or shorter than the other certificate's.
        let outside = |der: &[u8]| {
            // The version, and then the serial number: the second field of the certificate's body.
            let version = [EXPLICIT, 0x03, INTEGER, 0x01, 0x02, INTEGER];
            let at = der[1..]
                .windows(version.len())
                .position(|window| window == version)
                .expect("the version, with the serial number after it")
                + 1;
            let serial = usize::from(der[at + version.len()]);
            // The signature is what the certificate ends with, after its algorithm.
            let at = der
                .windows(algorithm.len())
                .rposition(|window| window == algorithm)
                .expect("the signature's algorithm");
            let bits = at + algorithm.len();
            assert_eq!(der[bits], BIT_STRING);
            der.len() - serial - (der.len() - bits - 2)
        };
        assert_eq!(outside(made_here), outside(&der));
        let parts: [(&str, Vec<u8>, usize); 4] = [
            ("the extensions", part("a3323030300f0603551d130101ff040530030101ff301d0603551d250416301406082b0601050507030106082b06010505070302"), 1),
            ("the name", part("30123110300e06035504030c0774732d6d616465"), 2),
            ("the signature algorithm", part("300a06082a8648ce3d040302"), 2),
            ("the key's algorithm", part("301306072a8648ce3d020106082a8648ce3d03010703420004"), 1),
        ];
        for (said, part, times) in parts {
            let count = |der: &[u8]| {
                der.windows(part.len())
                    .filter(|window| *window == part)
                    .count()
            };
            assert_eq!(count(&der), times, "there: {said}");
            assert_eq!(count(made_here), times, "here: {said}");
        }
    }

    #[test]
    fn a_certificate_with_one_byte_different_is_not_read() {
        let der = TlsIdentity::make("alice", now())
            .expect("an identity")
            .certificate_der()
            .to_vec();
        assert!(read_certificate(&der).is_some());
        for at in 0..der.len() {
            for bit in [0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80] {
                let mut changed = der.clone();
                changed[at] ^= bit;
                assert!(
                    read_certificate(&changed).is_none(),
                    "byte {at} with {bit:#04x} flipped"
                );
            }
            for cut in [&der[..at], &der[at + 1..]] {
                assert!(read_certificate(cut).is_none(), "without byte {at}");
            }
        }
        let mut longer = der;
        longer.push(0);
        assert!(read_certificate(&longer).is_none());
    }

    #[test]
    fn nothing_that_is_not_a_certificate_reads_back_or_makes_the_reader_fail() {
        let identity = TlsIdentity::make("alice", now()).expect("an identity");
        let der = identity.certificate_der().to_vec();
        let at = now();

        // Noise that is the same each time, so that a failure can be spoken of.
        let mut seed = 0x9e37_79b9_7f4a_7c15u64;
        let mut next = move || {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed
        };
        let noise: Vec<u8> = (0..5000).map(|_| next() as u8).collect();

        let mut not_certificates: Vec<Vec<u8>> = vec![
            Vec::new(),
            vec![0x30],
            vec![0x30, 0x00],
            vec![0x30, 0x03, 0x02, 0x01],
            vec![0x30, 0x80],
            vec![0x30, 0xff],
            vec![0x30, 0x81, 0x00],
            vec![0x30, 0x82, 0x00, 0x01],
            vec![0x30, 0x81, 0x7f],
            vec![0x30, 0x03, 0x30, 0x01, 0x30],
            vec![0x00; 4096],
            vec![0xff; 4096],
            noise[..4096].to_vec(),
            noise[..4097].to_vec(),
            noise[..5000].to_vec(),
        ];
        // A certificate with its outer length written the indefinite way, and
        // one that says it is longer than it is.
        let mut indefinite = der.clone();
        indefinite.splice(1..4, [0x80]);
        indefinite.extend_from_slice(&[0x00, 0x00]);
        not_certificates.push(indefinite);
        let mut overrunning = der.clone();
        overrunning[3] = 0xff;
        not_certificates.push(overrunning);
        // A certificate inside something, something after a certificate, and
        // a certificate under another tag.
        not_certificates.push(sequence(std::slice::from_ref(&der)));
        let mut followed = der.clone();
        followed.push(0);
        not_certificates.push(followed);
        not_certificates.push(tlv(0x31, &der));
        // Every byte value alone, after a SEQUENCE tag, and with a length said.
        for byte in 0..=255u8 {
            not_certificates.push(vec![byte]);
            not_certificates.push(vec![0x30, byte]);
            not_certificates.push(vec![0x30, byte, 0]);
        }
        for candidate in &not_certificates {
            let shown = &candidate[..candidate.len().min(48)];
            assert!(read_certificate(candidate).is_none(), "{shown:02x?}");
            assert_eq!(
                examine(candidate, at),
                Err(CertificateProblem::Unreadable),
                "{shown:02x?}"
            );
        }
        // The noise at every length it could be cut to.
        for length in (0..=noise.len()).step_by(37) {
            assert!(
                read_certificate(&noise[..length]).is_none(),
                "{length} bytes of noise"
            );
        }

        // PEM that is not one whole certificate.
        let pem = identity.certificate_pem();
        let not_pem = vec![
            String::new(),
            "-----BEGIN CERTIFICATE-----\n".to_string(),
            "-----BEGIN CERTIFICATE-----".to_string(),
            format!("{pem}{pem}"),
            format!("hello\n{pem}"),
            format!("{pem}\nworld"),
            "x".repeat(4097),
            pem.replace("-----END CERTIFICATE-----", ""),
            pem.replace('\n', " "),
            pem.replace(
                "-----BEGIN CERTIFICATE-----",
                "-----BEGIN TRUSTED CERTIFICATE-----",
            ),
            pem.replace(
                "-----BEGIN CERTIFICATE-----\n",
                "-----BEGIN CERTIFICATE-----",
            ),
            pem.replace("-----END CERTIFICATE-----", "=-----END CERTIFICATE-----"),
            pem.replace('A', "="),
            "-----BEGIN CERTIFICATE-----\n!!!!\n-----END CERTIFICATE-----\n".to_string(),
        ];
        for candidate in &not_pem {
            assert!(
                der_from_certificate_pem(candidate).is_none(),
                "{}",
                &candidate[candidate.len().saturating_sub(60)..]
            );
            assert_eq!(
                examine_pem(candidate, at),
                Err(CertificateProblem::Unreadable),
                "{candidate:.80}"
            );
        }
        // Line endings and space around are nothing.
        for same in [
            format!("  {}\r\n", pem.replace('\n', "\r\n")),
            format!("\t{pem}\t"),
            pem.replace('\n', "\n\n"),
        ] {
            assert_eq!(examine_pem(&same, at), Ok(identity.certificate().clone()));
            assert_eq!(
                der_from_certificate_pem(&same).as_deref(),
                Some(identity.certificate_der())
            );
        }
    }

    #[test]
    fn a_length_and_a_serial_number_are_written_in_their_shortest_form() {
        // Serial numbers that a writer of fixed-width numbers gets wrong,
        // each with what it has to come out as. The rest is the same in both.
        let at = now();
        let pkcs8 =
            EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &SystemRandom::new())
                .expect("the system's random source makes a key");
        for (first, as_written) in [
            (&[0x00, 0x55][..], &[0x55][..]),
            (&[0x00, 0x80][..], &[0x00, 0x80][..]),
            (&[0x7f][..], &[0x7f][..]),
            (&[0x80][..], &[0x00, 0x80][..]),
            (&[0xff][..], &[0x00, 0xff][..]),
            (&[0x00, 0x00, 0x81][..], &[0x00, 0x81][..]),
            (&[0x00, 0x00][..], &[0x00][..]),
            (&[0x01][..], &[0x01][..]),
            (&[0x00, 0x7f][..], &[0x7f][..]),
            (&[0x00, 0xff][..], &[0x00, 0xff][..]),
            (&[0x00, 0x01][..], &[0x01][..]),
        ] {
            let mut serial = [0xa5u8; 16];
            serial[..first.len()].copy_from_slice(first);
            let mut expected = vec![0xa5u8; 16 - first.len() + as_written.len()];
            expected[..as_written.len()].copy_from_slice(as_written);

            let identity =
                TlsIdentity::certify("alice", pkcs8.as_ref(), serial, at).expect("a certificate");
            let written = serial_of(identity.certificate_der());
            assert_eq!(
                written, expected,
                "serial {serial:02x?} written as {written:02x?}"
            );
            assert!(is_shortest(&written));
        }
        // No serial number at all is still one byte of it.
        let identity =
            TlsIdentity::certify("alice", pkcs8.as_ref(), [0u8; 16], at).expect("a certificate");
        assert_eq!(serial_of(identity.certificate_der()), [0x00]);

        // A length too: 127 bytes of content need one byte to say so, 128
        // need two and 256 need three, and never more than that.
        for (length, header) in [
            (0usize, 2usize),
            (1, 2),
            (0x7e, 2),
            (0x7f, 2),
            (0x80, 3),
            (0x81, 3),
            (0xfe, 3),
            (0xff, 3),
            (0x100, 4),
            (0x101, 4),
            (0x1000, 4),
        ] {
            let written = tlv(SEQUENCE, &vec![0x5a; length]);
            assert_eq!(written.len() - length, header, "length {length:#x}");
            let mut reader = Reader::new(&written);
            assert_eq!(reader.expect(SEQUENCE), Some(&written[header..]));
            assert!(reader.is_empty());
        }
    }

    #[test]
    fn twenty_thousand_identities_in_a_row_all_read_back() {
        const COUNT: usize = 20_000;
        const WORKERS: usize = 4;
        let at = now();
        let first = TlsIdentity::make("instance-0", at).expect("an identity");
        let made: Vec<TlsIdentity> = std::thread::scope(|scope| {
            let shares: Vec<_> = (0..WORKERS)
                .map(|worker| {
                    scope.spawn(move || {
                        (1..COUNT)
                            .filter(|n| n % WORKERS == worker)
                            .map(|n| {
                                TlsIdentity::make(&format!("instance-{n}"), at)
                                    .expect("an identity")
                            })
                            .collect::<Vec<_>>()
                    })
                })
                .collect();
            shares
                .into_iter()
                .flat_map(|share| share.join().expect("a worker"))
                .collect()
        });
        assert_eq!(made.len(), COUNT - 1);
        let expected_first = sha256_hex(first.certificate_der());

        let mut fingerprints = HashSet::new();
        let mut names: HashSet<String> = HashSet::new();
        for identity in std::iter::once(&first).chain(&made) {
            let certificate = read(identity.certificate_der());
            // The fingerprint is what was computed of the certificate the first time, and what anybody would compute.
            assert_eq!(certificate.fingerprint(), identity.fingerprint());
            assert_eq!(
                certificate.fingerprint(),
                sha256_hex(identity.certificate_der())
            );
            assert_eq!(certificate.instance_id(), identity.instance_id());
            names.insert(identity.instance_id().to_string());
            assert!(is_shortest(&serial_of(identity.certificate_der())));
            // Saved and read again, it is the same identity.
            let again =
                TlsIdentity::from_saved(identity.certificate_pem(), &identity.private_key_pem())
                    .expect("a saved identity reads back");
            assert_eq!(again.fingerprint(), identity.fingerprint());
            assert_eq!(again.certificate_der(), identity.certificate_der());
            assert_eq!(again.private_key_der(), identity.private_key_der());
            fingerprints.insert(identity.fingerprint().to_string());
        }
        assert_eq!(fingerprints.len(), COUNT);
        let expected: HashSet<String> = (0..COUNT).map(|n| format!("instance-{n}")).collect();
        assert_eq!(names, expected);
        assert_eq!(first.fingerprint(), expected_first);
    }

    #[test]
    fn a_certificate_that_does_not_read_back_is_made_again_and_twice_is_an_error() {
        // `checked` takes the making as it comes, so it can be given one that
        // fails a chosen number of times.
        let good = TlsIdentity::make("alice", now()).expect("an identity");
        let mut attempts = 0;
        let once = TlsIdentity::checked(|| {
            attempts += 1;
            if attempts == 1 {
                anyhow::bail!("made wrong on purpose");
            }
            Ok(good.clone())
        })
        .expect("made again");
        assert_eq!(attempts, 2);
        assert_eq!(once.fingerprint(), good.fingerprint());

        let mut attempts = 0;
        let twice = TlsIdentity::checked(|| {
            attempts += 1;
            anyhow::bail!("made wrong on purpose")
        });
        assert_eq!(attempts, 2);
        let said = twice.expect_err("an error").to_string();
        assert!(
            said.starts_with("two certificates in a row did not read back: "),
            "{said}"
        );
        assert!(said.contains("made wrong on purpose"), "{said}");
    }

    #[test]
    fn a_certificate_is_refused_for_what_it_is() {
        let at = now();

        // Time, which is not the certificate's fault: each is still a certificate.
        let old = TlsIdentity::make("alice", at - LIFETIME - days(5)).expect("an identity");
        assert_eq!(
            examine(old.certificate_der(), at),
            Err(CertificateProblem::Expired)
        );
        assert!(read_certificate(old.certificate_der()).is_some());
        let early = TlsIdentity::make("alice", at + days(3)).expect("an identity");
        assert_eq!(
            examine(early.certificate_der(), at),
            Err(CertificateProblem::NotYetValid)
        );
        assert!(read_certificate(early.certificate_der()).is_some());
        // And right in time, they are fine.
        assert!(examine(old.certificate_der(), at - LIFETIME - days(5)).is_ok());
        assert!(examine(early.certificate_der(), at + days(3)).is_ok());

        let signer = a_key();
        let keys = keys_that_are_not_p256();
        for (said, key_info) in &keys {
            let der = hand_made(
                &signer,
                "alice",
                "alice",
                key_info.clone(),
                2,
                the_extensions(),
                at,
            );
            assert_eq!(
                examine(&der, at),
                Err(CertificateProblem::WrongKeyType),
                "{said}"
            );
            assert!(read_certificate(&der).is_none(), "{said}");
        }

        // The name: everything else right, and it does not name an instance.
        let right_key = public_key_info(signer.public_key().as_ref());
        for said in [
            "",
            "a".repeat(65).as_str(),
            " alice",
            "alice ",
            "ali.ce",
            "alice/1",
            "阿",
        ] {
            let der = hand_made(
                &signer,
                said,
                said,
                right_key.clone(),
                2,
                the_extensions(),
                at,
            );
            assert_eq!(
                examine(&der, at),
                Err(CertificateProblem::InvalidName),
                "{said:?}"
            );
            assert!(read_certificate(&der).is_none(), "{said:?}");
        }

        // Signed, shaped right, and still not an instance's certificate.
        let untrusted = |der: Vec<u8>| {
            assert_eq!(examine(&der, at), Err(CertificateProblem::Unreadable));
            assert!(read_certificate(&der).is_none());
        };
        // Not signed by the key in it.
        untrusted(hand_made(
            &a_key(),
            "alice",
            "alice",
            right_key.clone(),
            2,
            the_extensions(),
            at,
        ));
        // Issued by somebody.
        untrusted(hand_made(
            &signer,
            "bob",
            "alice",
            right_key.clone(),
            2,
            the_extensions(),
            at,
        ));
        // Not version 3.
        for version in [0u8, 1, 3] {
            untrusted(hand_made(
                &signer,
                "alice",
                "alice",
                right_key.clone(),
                version,
                the_extensions(),
                at,
            ));
        }
        // The extensions: none, one, a third one, one marked the other way, and one saying something else.
        let constraints = the_extensions()[0].clone();
        let usage = the_extensions()[1].clone();
        for extensions in [
            vec![],
            vec![constraints.clone()],
            vec![usage.clone()],
            vec![
                constraints.clone(),
                usage.clone(),
                sequence(&[oid(&[0x55, 0x1d, 0x0e]), octet_string(&[0x01, 0x01])]),
            ],
            vec![
                sequence(&[
                    oid(OID_BASIC_CONSTRAINTS),
                    octet_string(&sequence(&[boolean(true)])),
                ]),
                usage.clone(),
            ],
            vec![
                sequence(&[
                    oid(OID_BASIC_CONSTRAINTS),
                    boolean(false),
                    octet_string(&sequence(&[boolean(true)])),
                ]),
                usage.clone(),
            ],
            vec![
                sequence(&[
                    oid(OID_BASIC_CONSTRAINTS),
                    boolean(true),
                    octet_string(&sequence(&[boolean(false)])),
                ]),
                usage.clone(),
            ],
            vec![
                constraints.clone(),
                sequence(&[
                    oid(OID_EXTENDED_KEY_USAGE),
                    boolean(true),
                    octet_string(&sequence(&[oid(OID_SERVER_AUTH), oid(OID_CLIENT_AUTH)])),
                ]),
            ],
            vec![
                constraints.clone(),
                sequence(&[
                    oid(OID_EXTENDED_KEY_USAGE),
                    octet_string(&sequence(&[oid(OID_SERVER_AUTH)])),
                ]),
            ],
        ] {
            untrusted(hand_made(
                &signer,
                "alice",
                "alice",
                right_key.clone(),
                2,
                extensions,
                at,
            ));
        }
        // The one that is right is right.
        let right = proper(&signer, "alice", at);
        assert_eq!(
            examine(&right, at).map(|certificate| certificate.instance_id().to_string()),
            Ok("alice".to_string())
        );
    }

    #[test]
    fn a_certificate_that_is_no_good_still_says_whose_it_is() {
        let at = now();
        let signer = a_key();
        let right_key = public_key_info(signer.public_key().as_ref());
        let says = |der: &[u8]| names(der).map(str::to_string);
        let with = |key_info: Vec<u8>, extensions: Vec<Vec<u8>>| {
            hand_made(&signer, "alice", "alice", key_info, 2, extensions, at)
        };

        // A certificate that holds says the same as the one that reads it.
        let right = with(right_key.clone(), the_extensions());
        assert_eq!(says(&right), Some("alice".to_string()));
        assert_eq!(
            examine(&right, at).map(|certificate| certificate.instance_id().to_string()),
            Ok("alice".to_string())
        );
        let other = TlsIdentity::make("bob", at).expect("an identity");
        assert_eq!(says(other.certificate_der()), Some("bob".to_string()));

        // Out of time: not one to go by, and still alice's.
        let old = TlsIdentity::make("alice", at - LIFETIME - days(5)).expect("an identity");
        let early = TlsIdentity::make("alice", at + days(3)).expect("an identity");
        for der in [old.certificate_der(), early.certificate_der()] {
            assert!(examine(der, at).is_err());
            assert_eq!(says(der), Some("alice".to_string()));
        }

        // Written with another key than a P-256 one.
        for (said, key_info) in keys_that_are_not_p256() {
            let der = with(key_info, the_extensions());
            assert_eq!(
                examine(&der, at),
                Err(CertificateProblem::WrongKeyType),
                "{said}"
            );
            assert_eq!(says(&der), Some("alice".to_string()), "{said}");
        }

        // Saying it is signed another way than an instance's certificate is.
        let ours = [0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02];
        let with_sha384 = [0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x03];
        let mut der = right.clone();
        let declared: Vec<usize> = (0..=der.len() - ours.len())
            .filter(|&at| der[at..at + ours.len()] == ours)
            .collect();
        assert_eq!(
            declared.len(),
            2,
            "the algorithm is named twice in a certificate"
        );
        for at in declared {
            der[at..at + ours.len()].copy_from_slice(&with_sha384);
        }
        assert_eq!(examine(&der, at), Err(CertificateProblem::Unreadable));
        assert_eq!(says(&der), Some("alice".to_string()));

        // Wrong after the name, and so still alice's: not signed by the key in it, and the extensions not the two there should be.
        assert_eq!(
            says(&hand_made(
                &a_key(),
                "alice",
                "alice",
                right_key.clone(),
                2,
                the_extensions(),
                at
            )),
            Some("alice".to_string())
        );
        assert_eq!(
            says(&with(right_key.clone(), Vec::new())),
            Some("alice".to_string())
        );
        assert_eq!(
            says(&with(right_key.clone(), vec![the_extensions()[0].clone()])),
            Some("alice".to_string())
        );

        // Wrong up to the name, and so nobody's: issued by somebody, not naming an instance, not version 3.
        assert_eq!(
            says(&hand_made(
                &signer,
                "bob",
                "alice",
                right_key.clone(),
                2,
                the_extensions(),
                at
            )),
            None
        );
        for said in ["", "a".repeat(65).as_str(), " alice", "ali.ce", "阿"] {
            let der = hand_made(
                &signer,
                said,
                said,
                right_key.clone(),
                2,
                the_extensions(),
                at,
            );
            assert_eq!(says(&der), None, "{said:?}");
        }
        for version in [0u8, 1, 3] {
            let der = hand_made(
                &signer,
                "alice",
                "alice",
                right_key.clone(),
                version,
                the_extensions(),
                at,
            );
            assert_eq!(says(&der), None, "version {version}");
        }

        // Nothing that is not a certificate says anything.
        for nothing in [
            Vec::new(),
            vec![0x30, 0x03, 0x02, 0x01],
            vec![0xff; 300],
            right[..right.len() / 2].to_vec(),
            vec![0x30; MAX_CERTIFICATE_BYTES + 1],
        ] {
            assert_eq!(says(&nothing), None, "{} bytes", nothing.len());
            assert!(read_certificate(&nothing).is_none());
        }
    }

    #[test]
    fn the_identity_file_holds_this_instance_s_identity_and_its_key_alone() {
        let scratch = Scratch::new("identity-file");
        let dir = scratch.path();
        let at = now();
        let identity = identity_of(load_or_create(dir, "alice", at));
        let path = dir.join(IDENTITY_FILE);
        let bytes = std::fs::read(&path).expect("the file");
        let json: serde_json::Value = serde_json::from_slice(&bytes).expect("JSON");
        let mut keys: Vec<String> = json
            .as_object()
            .expect("an object")
            .keys()
            .cloned()
            .collect();
        keys.sort();
        assert_eq!(
            keys,
            ["certificate", "fingerprint", "instanceId", "privateKey"]
        );
        assert_eq!(json["instanceId"], "alice");
        assert_eq!(json["certificate"], identity.certificate_pem());
        assert_eq!(json["fingerprint"], identity.fingerprint());
        let key = json["privateKey"].as_str().expect("the key");
        assert!(key.starts_with("-----BEGIN PRIVATE KEY-----\n"));
        assert!(key.ends_with("-----END PRIVATE KEY-----\n"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path)
                .expect("the file")
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600);
        }
        // Nothing else left in the directory, and no temporary file of the writing.
        let mut left: Vec<std::ffi::OsString> = std::fs::read_dir(dir)
            .expect("the directory")
            .map(|entry| entry.expect("an entry").file_name())
            .collect();
        left.sort();
        assert_eq!(left, [std::ffi::OsString::from(IDENTITY_FILE)]);

        // Started again the next day: the same identity, and the file is not written again.
        let again = identity_of(load_or_create(dir, "alice", at + days(1)));
        assert_eq!(again.fingerprint(), identity.fingerprint());
        assert_eq!(again.private_key_der(), identity.private_key_der());
        assert_eq!(std::fs::read(&path).expect("the file"), bytes);
    }

    #[test]
    fn an_identity_whose_key_does_not_answer_for_its_certificate_is_made_again() {
        let scratch = Scratch::new("identity-again");
        let dir = scratch.path();
        let at = now();
        let first = identity_of(load_or_create(dir, "alice", at));
        let path = dir.join(IDENTITY_FILE);
        let original = std::fs::read(&path).expect("the file");
        let stranger = TlsIdentity::make("bob", at).expect("another identity");

        for (field, with) in [
            ("privateKey", json!(stranger.private_key_pem())),
            ("certificate", json!(stranger.certificate_pem())),
            ("certificate", json!("not a certificate")),
            ("privateKey", json!("")),
        ] {
            let mut json: serde_json::Value = serde_json::from_slice(&original).expect("JSON");
            json[field] = with;
            std::fs::write(&path, serde_json::to_vec_pretty(&json).expect("JSON"))
                .expect("write the file");

            let again = identity_of(load_or_create(dir, "alice", at + days(1)));
            assert_ne!(again.fingerprint(), first.fingerprint(), "{field}");
            assert_ne!(again.fingerprint(), stranger.fingerprint(), "{field}");
            let saved: serde_json::Value =
                serde_json::from_slice(&std::fs::read(&path).expect("the file")).expect("JSON");
            assert_eq!(saved["fingerprint"], again.fingerprint());
            assert_eq!(saved["instanceId"], "alice");
        }
        // A file that is not JSON at all.
        std::fs::write(&path, b"\xff\xfe not json").expect("write");
        let again = identity_of(load_or_create(dir, "alice", at + days(1)));
        assert_ne!(again.fingerprint(), first.fingerprint());
    }

    #[test]
    fn a_clock_that_is_wrong_keeps_the_identity_and_only_long_expired_is_replaced() {
        let scratch = Scratch::new("identity-clock");
        let dir = scratch.path();
        let made_at = now();
        let first = identity_of(load_or_create(dir, "alice", made_at));
        let path = dir.join(IDENTITY_FILE);
        let file = std::fs::read(&path).expect("the file");

        // Two days slow: by that clock the certificate starts tomorrow. It is kept, and it is the same certificate.
        let slow = identity_of(load_or_create(dir, "alice", made_at - days(2)));
        assert_eq!(slow.fingerprint(), first.fingerprint());
        assert_eq!(slow.private_key_der(), first.private_key_der());
        // Long before it starts, and 29 days after it runs out.
        for wrong_clock in [made_at - days(400), made_at + LIFETIME + days(29)] {
            let kept = identity_of(load_or_create(dir, "alice", wrong_clock));
            assert_eq!(kept.fingerprint(), first.fingerprint());
        }
        // Never written again: whoever recorded this instance still knows it.
        assert_eq!(std::fs::read(&path).expect("the file"), file);

        // What the person is told.
        let problem = slow.problem_at(made_at - days(2)).expect("a problem");
        assert!(
            problem.contains("本实例的证书在当前系统时间下无效"),
            "{problem}"
        );
        assert!(
            problem.contains(
                &first
                    .certificate()
                    .not_before()
                    .to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
            ),
            "{problem}"
        );
        assert!(problem.contains("请检查系统时间"), "{problem}");
        assert_eq!(first.problem_at(made_at), None);
        assert!(first.problem_at(made_at + LIFETIME + days(29)).is_some());

        // 31 days after it ran out: replaced.
        let late = made_at + LIFETIME + days(31);
        let replaced = identity_of(load_or_create(dir, "alice", late));
        assert_ne!(replaced.fingerprint(), first.fingerprint());
        assert!(replaced.valid_at(late));
        let saved: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).expect("the file")).expect("JSON");
        assert_eq!(saved["fingerprint"], replaced.fingerprint());
        // An identity that is nobody's any more is not kept: only a file that could not be read as one is.
        assert_eq!(entries(dir), [IDENTITY_FILE]);

        // Under another name, the saved identity is not this instance's.
        let other = identity_of(load_or_create(dir, "bob", late));
        assert_eq!(other.instance_id(), "bob");
        assert_ne!(other.fingerprint(), replaced.fingerprint());
        let back = identity_of(load_or_create(dir, "alice", late));
        assert_eq!(back.instance_id(), "alice");
        assert_ne!(back.fingerprint(), other.fingerprint());
        assert_eq!(entries(dir), [IDENTITY_FILE]);
    }
    #[test]
    fn an_identity_file_that_is_no_identity_is_set_aside_and_said_of() {
        let at = now();
        let alice = TlsIdentity::make("alice", at).expect("an identity");
        let bob = TlsIdentity::make("bob", at).expect("another identity");
        let file_of = |identity: &TlsIdentity| {
            serde_json::to_vec_pretty(&json!({
                "instanceId": identity.instance_id(),
                "certificate": identity.certificate_pem(),
                "privateKey": identity.private_key_pem(),
                "fingerprint": identity.fingerprint(),
            }))
            .expect("JSON")
        };
        let mut another_s_key: serde_json::Value =
            serde_json::from_slice(&file_of(&alice)).expect("JSON");
        another_s_key["privateKey"] = json!(bob.private_key_pem());
        let mut another_s_certificate: serde_json::Value =
            serde_json::from_slice(&file_of(&alice)).expect("JSON");
        another_s_certificate["certificate"] = json!(bob.certificate_pem());
        let not_an_identity: [(&str, Vec<u8>); 6] = [
            ("not-json", b"{ not json".to_vec()),
            ("empty", Vec::new()),
            ("nothing", b"null".to_vec()),
            ("no-shape", br#"{"instanceId":"alice"}"#.to_vec()),
            (
                "another-s-key",
                serde_json::to_vec_pretty(&another_s_key).expect("JSON"),
            ),
            (
                "another-s-certificate",
                serde_json::to_vec_pretty(&another_s_certificate).expect("JSON"),
            ),
        ];
        for (said, content) in not_an_identity {
            let scratch = Scratch::new(&format!("identity-corrupt-{said}"));
            let dir = scratch.path();
            let path = dir.join(IDENTITY_FILE);
            std::fs::write(&path, &content).expect("write the file");

            let loaded = load_or_create(dir, "alice", at + days(1)).expect("a new identity");
            let problem = loaded.said.as_deref().expect("it is said of");
            assert!(
                problem.contains(&format!("本机的身份文件 {IDENTITY_FILE} ")),
                "{said}: {problem}"
            );
            assert!(problem.contains("已不再使用"), "{said}: {problem}");
            assert!(
                problem.contains("tls-identity.corrupt-"),
                "{said}: {problem}"
            );
            assert!(problem.contains("并生成了新的身份"), "{said}: {problem}");
            assert!(
                problem.contains("需要点「信任新身份」重新确认"),
                "{said}: {problem}"
            );
            // The new identity is alice's, and nobody else's: not one of those that were in the file.
            assert_eq!(loaded.identity.instance_id(), "alice");
            assert!(loaded.identity.valid_at(at + days(1)));
            assert_ne!(loaded.identity.fingerprint(), bob.fingerprint());

            // The file is there under a name that says what it is, exactly as it was, and the new file holds the new identity.
            let names = entries(dir);
            let kept: Vec<&String> = names
                .iter()
                .filter(|name| name.starts_with("tls-identity.corrupt-"))
                .collect();
            assert_eq!(kept.len(), 1, "{said}: {names:?}");
            assert!(kept[0].ends_with(".json"), "{said}: {}", kept[0]);
            assert_eq!(
                std::fs::read(dir.join(kept[0])).expect("what was kept"),
                content,
                "{said}"
            );
            let written: serde_json::Value =
                serde_json::from_slice(&std::fs::read(&path).expect("the file")).expect("JSON");
            assert_eq!(written["fingerprint"], loaded.identity.fingerprint());

            // Started again: the new identity is kept, and nothing is said of it any more.
            let again = load_or_create(dir, "alice", at + days(2)).expect("the identity");
            assert_eq!(again.identity.fingerprint(), loaded.identity.fingerprint());
            assert_eq!(again.said, None);
            assert_eq!(entries(dir).len(), 2, "{said}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn an_identity_file_that_cannot_be_read_is_neither_made_over_nor_written_over() {
        use std::os::unix::fs::PermissionsExt;
        let scratch = Scratch::new("identity-unreadable");
        let dir = scratch.path();
        let at = now();
        let first = identity_of(load_or_create(dir, "alice", at));
        let path = dir.join(IDENTITY_FILE);
        let file = std::fs::read(&path).expect("the file");

        // Closed to everybody, as a permission put wrong leaves it. However it came to be so, it must not cost this instance the identity everybody else knows it by.
        let mut closed = std::fs::metadata(&path).expect("the file").permissions();
        closed.set_mode(0o000);
        std::fs::set_permissions(&path, closed).expect("close the file");
        if std::fs::read(&path).is_ok() {
            // Run as somebody who is allowed anything: nothing to test here.
            return;
        }
        let said = |when| {
            load_or_create(dir, "alice", when)
                .expect_err("nothing may be made over a file that cannot be read")
                .to_string()
        };
        let refused = said(at + days(1));
        assert!(refused.contains("身份文件"), "{refused}");
        assert!(refused.contains(&path.display().to_string()), "{refused}");
        assert!(refused.contains("读不出来"), "{refused}");
        assert!(
            refused.contains("没有生成新的身份，也没有改动这个文件"),
            "{refused}"
        );
        let mut open = std::fs::metadata(&path).expect("the file").permissions();
        open.set_mode(0o600);
        std::fs::set_permissions(&path, open).expect("open the file again");
        assert_eq!(std::fs::read(&path).expect("the file"), file);
        assert_eq!(
            entries(dir),
            [IDENTITY_FILE],
            "something was made in its place"
        );

        // A directory where the file should be reads as little, and is written over just as little.
        std::fs::remove_file(&path).expect("take the file out of the way");
        std::fs::create_dir(&path).expect("a directory in its place");
        let refused = said(at + days(2));
        assert!(refused.contains("读不出来"), "{refused}");
        assert!(path.is_dir(), "something was written over it");
        assert_eq!(entries(dir), [IDENTITY_FILE]);
        std::fs::remove_dir(&path).expect("take the directory away");
        std::fs::write(&path, &file).expect("put the file back");

        // Readable again: this instance is the one it was, to everybody who ever recorded it, and nothing is said of it.
        let again = load_or_create(dir, "alice", at + days(3)).expect("the identity");
        assert_eq!(again.identity.fingerprint(), first.fingerprint());
        assert_eq!(again.said, None);
        assert_eq!(std::fs::read(&path).expect("the file"), file);
    }

    #[cfg(unix)]
    #[test]
    fn an_identity_file_that_cannot_be_moved_aside_is_left_exactly_as_it_is() {
        let scratch = Scratch::new("identity-stuck");
        let dir = scratch.path();
        let path = dir.join(IDENTITY_FILE);
        let not_an_identity = b"{ not json";
        std::fs::write(&path, not_an_identity).expect("write the file");
        {
            let _closed = Closed::close(dir);
            let said = load_or_create(dir, "alice", now())
                .expect_err("nothing may be made over a file that cannot be moved")
                .to_string();
            assert!(said.contains("也挪不开"), "{said}");
            assert!(
                said.contains("没有生成新的身份，也没有改动这个文件"),
                "{said}"
            );
        }
        assert_eq!(std::fs::read(&path).expect("the file"), not_an_identity);
        assert_eq!(entries(dir), [IDENTITY_FILE]);

        // Set aside as soon as it can be: then a new identity is made, as for any other.
        let loaded = load_or_create(dir, "alice", now()).expect("a new identity");
        assert!(loaded.said.is_some());
        assert_eq!(entries(dir).len(), 2);
    }

    #[test]
    fn a_certificate_dated_past_2049_is_written_the_way_x509_says_and_reads_back() {
        for (made_in, utc_time, generalized_time) in
            [(2049, true, true), (2050, false, true), (2035, true, false)]
        {
            let at = Utc.with_ymd_and_hms(made_in, 6, 1, 12, 0, 0).unwrap();
            let identity = TlsIdentity::make("alice", at).expect("an identity");
            let certificate = read(identity.certificate_der());
            assert_eq!(certificate.not_before(), at - BACKDATE);
            assert_eq!(certificate.not_after(), at + LIFETIME);
            // Before 2050 two year digits, from 2050 on four.
            let der = identity.certificate_der();
            let written = |form: u8| {
                let length = if form == UTC_TIME { 0x0d } else { 0x0f };
                let said = usize::from(length) + 2;
                der.windows(said).any(|window| {
                    window[..2] == [form, length]
                        // And followed by the digits and the zone, and nothing else. The serial number, the key and the signature are random, and two of their bytes next to each other spell a tag and its length once in some hundreds of certificates.
                        && window[2..said - 1]
                            .iter()
                            .all(|digit| digit.is_ascii_digit())
                        && window[said - 1] == b'Z'
                })
            };
            assert_eq!(written(UTC_TIME), utc_time, "made in {made_in}");
            assert_eq!(
                written(GENERALIZED_TIME),
                generalized_time,
                "made in {made_in}"
            );
            assert_eq!(examine(der, at).expect("it holds"), certificate);
        }
    }
}
