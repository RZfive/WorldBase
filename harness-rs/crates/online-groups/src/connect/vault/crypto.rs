//! KEM + authenticated encryption for an account's opt-in backup. The recovery
//! code is the standard 64-byte ML-KEM seed, never a password or a login token.
//! A new encapsulation and nonce are generated for every write. The Worker
//! receives no public/private key, KEM shared secret or plaintext metadata.
use super::{locked, random, unavailable, GroupResult, B64, CAPACITY};
use base64::Engine;
use libcrux_ml_kem::mlkem1024::{self, MlKem1024Ciphertext as Ciphertext, MlKem1024KeyPair};
use ring::{
    aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM},
    hkdf::{Salt, HKDF_SHA256},
};
use zeroize::Zeroizing;

pub(super) const FORMAT: &str = "wb1-ml-kem-1024-hkdf-sha256-aes-256-gcm";
const PREFIX: &str = "WBPQ1-";
const KEM_BYTES: usize = 1568;
const NONCE_BYTES: usize = 12;
const PACKET_BYTES: usize = KEM_BYTES + NONCE_BYTES + CAPACITY + 16;

pub(super) fn new_code() -> GroupResult<String> {
    let bytes = Zeroizing::new(random::<64>()?);
    Ok(format!("{PREFIX}{}", B64.encode(bytes.as_slice())))
}

fn recipient(code: &str) -> GroupResult<MlKem1024KeyPair> {
    let encoded = code
        .trim()
        .strip_prefix(PREFIX)
        .filter(|s| s.len() == 86)
        .ok_or_else(locked)?;
    let bytes = Zeroizing::new(B64.decode(encoded).map_err(|_| locked())?);
    let seed = bytes.as_slice().try_into().map_err(|_| locked())?;
    Ok(mlkem1024::generate_key_pair(seed))
}

fn context(account: &str, revision: u64, kem: &Ciphertext) -> Vec<u8> {
    let mut data = format!("worldbase.byok/{FORMAT}/{account}/{revision}/").into_bytes();
    data.extend_from_slice(kem.as_slice());
    data
}

fn data_key(secret: &[u8], nonce: &[u8], context: &[u8]) -> GroupResult<LessSafeKey> {
    let prk = Salt::new(HKDF_SHA256, nonce).extract(secret);
    let info = [context];
    let key = prk.expand(&info, &AES_256_GCM).map_err(|_| unavailable())?;
    Ok(LessSafeKey::new(UnboundKey::from(key)))
}

pub(super) fn encrypt(
    code: &str,
    account: &str,
    revision: u64,
    padded: &mut [u8],
) -> GroupResult<String> {
    let pair = recipient(code)?;
    if !mlkem1024::validate_public_key(pair.public_key()) || padded.len() != CAPACITY {
        return Err(unavailable());
    }
    let (kem, secret) = mlkem1024::encapsulate(pair.public_key(), random::<32>()?);
    let secret = Zeroizing::new(secret);
    let nonce = random::<NONCE_BYTES>()?;
    let aad = context(account, revision, &kem);
    let tag = data_key(secret.as_slice(), &nonce, &aad)?
        .seal_in_place_separate_tag(Nonce::assume_unique_for_key(nonce), Aad::from(&aad), padded)
        .map_err(|_| unavailable())?;
    Ok(B64.encode([kem.as_slice(), nonce.as_slice(), padded, tag.as_ref()].concat()))
}

pub(super) fn decrypt(
    code: &str,
    account: &str,
    revision: u64,
    packet: &str,
) -> GroupResult<Zeroizing<Vec<u8>>> {
    if packet.len() != (PACKET_BYTES * 8).div_ceil(6) {
        return Err(locked());
    }
    let mut buf = Zeroizing::new(B64.decode(packet).map_err(|_| locked())?);
    if buf.len() != PACKET_BYTES {
        return Err(locked());
    }
    let (header, body) = buf.split_at_mut(KEM_BYTES + NONCE_BYTES);
    let (kem, nonce) = header.split_at(KEM_BYTES);
    let kem = Ciphertext::try_from(kem).map_err(|_| locked())?;
    let pair = recipient(code)?;
    if !mlkem1024::validate_private_key(pair.private_key(), &kem) {
        return Err(locked());
    }
    let secret = Zeroizing::new(mlkem1024::decapsulate(pair.private_key(), &kem));
    let aad = context(account, revision, &kem);
    let plain = data_key(secret.as_slice(), nonce, &aad)?
        .open_in_place(
            Nonce::try_assume_unique_for_key(nonce).map_err(|_| locked())?,
            Aad::from(&aad),
            body,
        )
        .map_err(|_| locked())?;
    Ok(Zeroizing::new(plain.to_vec()))
}

#[cfg(test)]
mod interoperability {
    use super::*;
    use ml_kem::{ml_kem_1024 as reference, Decapsulate, Encapsulate, Seed};

    // Keep the on-disk/wire representation independent of library-specific
    // private-key layouts. Exercise both directions with a throwaway seed.
    #[test]
    fn vault_packets_interoperate_with_rustcrypto_ml_kem_1024() {
        let seed = random::<64>().unwrap();
        let code = format!("WBPQ1-{}", B64.encode(seed));
        let reference_key = reference::DecapsulationKey::from_seed(Seed::from(seed));
        let account = "e4bc70d8-7bfb-4596-8606-5af63cb91c33";
        let mut info =
            format!("worldbase.byok/wb1-ml-kem-1024-hkdf-sha256-aes-256-gcm/{account}/7/")
                .into_bytes();
        let prefix = info.len();
        let fixture = vec![0x3c; 8192];
        let packet = encrypt(&code, account, 7, &mut fixture.clone()).unwrap();
        let mut bytes = B64.decode(packet).unwrap();
        let (header, body) = bytes.split_at_mut(1580);
        let (kem, nonce) = header.split_at(1568);
        info.extend_from_slice(kem);
        let secret = reference_key.decapsulate(&reference::Ciphertext::try_from(kem).unwrap());
        let plain = data_key(secret.as_slice(), nonce, &info)
            .unwrap()
            .open_in_place(
                Nonce::try_assume_unique_for_key(nonce).unwrap(),
                Aad::from(&info),
                body,
            )
            .unwrap();
        assert_eq!(plain, fixture.as_slice());

        let (kem, secret) = reference_key.encapsulation_key().encapsulate();
        let nonce = random::<12>().unwrap();
        info.truncate(prefix);
        info.extend_from_slice(kem.as_slice());
        let mut body = fixture.clone();
        data_key(secret.as_slice(), &nonce, &info)
            .unwrap()
            .seal_in_place_append_tag(
                Nonce::assume_unique_for_key(nonce),
                Aad::from(&info),
                &mut body,
            )
            .unwrap();
        let packet = B64.encode([kem.as_slice(), nonce.as_slice(), body.as_slice()].concat());
        assert_eq!(
            decrypt(&code, account, 7, &packet).unwrap().as_slice(),
            fixture.as_slice()
        );
    }
}
