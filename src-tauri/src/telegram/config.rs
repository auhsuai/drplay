include!(concat!(env!("OUT_DIR"), "/telegram_credentials.rs"));

/// Build-time Telegram API credentials. Deliberately not `Debug`: the hash must
/// never be formatted into logs.
#[derive(Clone, PartialEq, Eq)]
pub struct TelegramConfig {
    api_id: i32,
    api_hash: String,
    configured: bool,
}

impl TelegramConfig {
    pub fn from_build() -> Self {
        let decoded = xor_decode(API_HASH_OBF, API_HASH_MASK);
        let api_hash = String::from_utf8(decoded).unwrap_or_default();
        let configured = CONFIGURED
            && API_ID > 0
            && API_HASH_OBF.len() == API_HASH_MASK.len()
            && is_valid_hash(&api_hash);
        if !configured {
            return Self::disabled();
        }
        Self {
            api_id: API_ID,
            api_hash,
            configured: true,
        }
    }

    pub fn disabled() -> Self {
        Self {
            api_id: 0,
            api_hash: String::new(),
            configured: false,
        }
    }

    #[cfg(test)]
    pub(crate) fn test_enabled() -> Self {
        Self {
            api_id: 1,
            api_hash: "test-only-not-a-real-hash".to_string(),
            configured: true,
        }
    }

    pub fn is_configured(&self) -> bool {
        self.configured
    }

    pub fn api_id(&self) -> i32 {
        self.api_id
    }

    pub fn api_hash(&self) -> &str {
        &self.api_hash
    }
}

impl std::fmt::Debug for TelegramConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TelegramConfig")
            .field("api_id", &self.api_id)
            .field("api_hash", &"<redacted>")
            .field("configured", &self.configured)
            .finish()
    }
}

pub(crate) fn xor_decode(data: &[u8], mask: &[u8]) -> Vec<u8> {
    data.iter()
        .zip(mask.iter())
        .map(|(byte, mask)| byte ^ mask)
        .collect()
}

fn is_valid_hash(hash: &str) -> bool {
    const API_HASH_LEN: usize = 32;
    !hash.is_empty()
        && hash.len() == API_HASH_LEN
        && hash.bytes().all(|byte| byte.is_ascii_hexdigit())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn encode_for_test(plain: &[u8], mask: &[u8]) -> Vec<u8> {
        plain
            .iter()
            .zip(mask.iter())
            .map(|(byte, mask)| byte ^ mask)
            .collect()
    }

    #[test]
    fn obfuscation_roundtrips_synthetic_hash() {
        let plain = b"obfuscation-selftest";
        let mask: Vec<u8> = (0..plain.len())
            .map(|i| 0xa5u8.wrapping_add((i as u8).wrapping_mul(31)))
            .collect();
        let obf = encode_for_test(plain, &mask);
        assert_ne!(obf.as_slice(), plain.as_slice());
        assert!(!obf.windows(4).any(|window| window == b"obf"));
        assert_eq!(xor_decode(&obf, &mask), plain.to_vec());
    }

    #[test]
    fn build_config_is_self_consistent() {
        let config = TelegramConfig::from_build();
        if CONFIGURED {
            assert!(config.is_configured());
            assert!(config.api_id() > 0);
            assert!(is_valid_hash(config.api_hash()));
            assert_eq!(API_HASH_OBF.len(), API_HASH_MASK.len());
            assert!(!API_HASH_OBF.is_empty());
        } else {
            assert_eq!(API_ID, 0);
            assert!(API_HASH_OBF.is_empty());
            assert!(API_HASH_MASK.is_empty());
            assert!(!config.is_configured());
            assert!(config.api_hash().is_empty());
        }
    }

    #[test]
    fn debug_never_contains_api_hash() {
        let config = TelegramConfig {
            api_id: 123,
            api_hash: "redaction-selftest-secret".to_string(),
            configured: true,
        };
        let debug = format!("{config:?}");
        assert!(!debug.contains("redaction-selftest-secret"));
        assert!(debug.contains("<redacted>"));
    }
}
