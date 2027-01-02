//! HLS playlist parsing + AES-128-CBC segment decryption for the media
//! downloader. The relay rewrites every segment/key/map URI to local paths,
//! so the parser only resolves those references against the relay playlist
//! URL and records the single key (if any) and init map (fMP4) it saw.

use aes::cipher::{Array, BlockCipherDecrypt, KeyInit};
use aes::Aes128;
use url::Url;

use super::types::MediaDownloadError;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct HlsKey {
    pub uri: String,
    pub iv: Option<[u8; 16]>,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct HlsPlan {
    pub segments: Vec<String>,
    /// EXTINF duration (seconds) aligned with `segments`; `0.0` when absent.
    pub segment_durations_secs: Vec<f64>,
    pub key: Option<HlsKey>,
    pub map: Option<String>,
    pub media_sequence: u64,
}

impl HlsPlan {
    /// An `#EXT-X-MAP` init segment means fMP4 media; otherwise the segments
    /// are MPEG-TS.
    pub(crate) fn is_fmp4(&self) -> bool {
        self.map.is_some()
    }
}

fn unsupported(detail: &str) -> MediaDownloadError {
    MediaDownloadError::unsupported(detail.to_string())
}

fn resolve_reference(base: &Url, reference: &str) -> Result<String, MediaDownloadError> {
    let reference = reference.trim();
    if reference.is_empty() {
        return Err(unsupported("playlist contains an empty URI"));
    }
    let joined = base
        .join(reference)
        .map_err(|_| unsupported("playlist contains an invalid URI"))?;
    if !matches!(joined.scheme(), "http" | "https") || joined.host_str().is_none() {
        return Err(unsupported("playlist URI has an unsupported scheme"));
    }
    Ok(joined.to_string())
}

/// Splits an HLS attribute list (`KEY=VALUE,KEY="quoted,value"`) into pairs.
fn parse_attributes(input: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let mut chars = input.chars().peekable();
    loop {
        while matches!(chars.peek(), Some(',') | Some(' ')) {
            chars.next();
        }
        if chars.peek().is_none() {
            break;
        }
        let mut key = String::new();
        while let Some(&ch) = chars.peek() {
            if ch == '=' || ch == ',' {
                break;
            }
            key.push(ch);
            chars.next();
        }
        let key = key.trim().to_string();
        if chars.peek() == Some(&'=') {
            chars.next();
        }
        let mut value = String::new();
        if chars.peek() == Some(&'"') {
            chars.next();
            for ch in chars.by_ref() {
                if ch == '"' {
                    break;
                }
                value.push(ch);
            }
        } else {
            while let Some(&ch) = chars.peek() {
                if ch == ',' {
                    break;
                }
                value.push(ch);
                chars.next();
            }
        }
        if !key.is_empty() {
            out.push((key, value.trim().to_string()));
        } else if chars.peek() == Some(&',') {
            // Malformed attribute: consume the separator so the loop advances.
            chars.next();
        }
    }
    out
}

fn parse_iv(raw: &str) -> Result<[u8; 16], MediaDownloadError> {
    let hex = raw
        .trim()
        .strip_prefix("0x")
        .or_else(|| raw.trim().strip_prefix("0X"))
        .ok_or_else(|| unsupported("playlist key IV is not hexadecimal"))?;
    if hex.len() != 32 {
        return Err(unsupported("playlist key IV must be 16 bytes"));
    }
    let mut iv = [0u8; 16];
    for (index, slot) in iv.iter_mut().enumerate() {
        *slot = u8::from_str_radix(&hex[index * 2..index * 2 + 2], 16)
            .map_err(|_| unsupported("playlist key IV is not hexadecimal"))?;
    }
    Ok(iv)
}

/// Parses a rewritten VOD/media playlist. Rejects features the linear
/// downloader cannot reproduce faithfully with a clear `unsupported_format`
/// error instead of writing a broken file.
pub(crate) fn parse_hls_playlist(
    text: &str,
    base_url: &str,
) -> Result<HlsPlan, MediaDownloadError> {
    let base = Url::parse(base_url).map_err(|_| unsupported("invalid playlist URL"))?;
    let mut plan = HlsPlan {
        segments: Vec::new(),
        segment_durations_secs: Vec::new(),
        key: None,
        map: None,
        media_sequence: 0,
    };
    let mut pending_duration_secs = 0.0f64;
    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        if let Some(rest) = line.strip_prefix("#EXT-X-MEDIA-SEQUENCE:") {
            plan.media_sequence = rest
                .trim()
                .parse::<u64>()
                .map_err(|_| unsupported("invalid EXT-X-MEDIA-SEQUENCE"))?;
        } else if let Some(rest) = line.strip_prefix("#EXTINF:") {
            pending_duration_secs = rest
                .split(',')
                .next()
                .and_then(|value| value.trim().parse::<f64>().ok())
                .filter(|value| value.is_finite() && *value > 0.0)
                .unwrap_or(0.0);
        } else if line.starts_with("#EXT-X-BYTERANGE") {
            return Err(unsupported("EXT-X-BYTERANGE playlists are not supported"));
        } else if let Some(rest) = line.strip_prefix("#EXT-X-MAP:") {
            let attrs = parse_attributes(rest);
            let uri = attrs
                .iter()
                .find(|(key, _)| key == "URI")
                .map(|(_, value)| value.clone())
                .ok_or_else(|| unsupported("EXT-X-MAP without URI"))?;
            let resolved = resolve_reference(&base, &uri)?;
            match &plan.map {
                Some(existing) if existing != &resolved => {
                    return Err(unsupported(
                        "multiple EXT-X-MAP init segments are not supported",
                    ));
                }
                Some(_) => {}
                None => plan.map = Some(resolved),
            }
        } else if let Some(rest) = line.strip_prefix("#EXT-X-KEY:") {
            let attrs = parse_attributes(rest);
            let method = attrs
                .iter()
                .find(|(key, _)| key == "METHOD")
                .map(|(_, value)| value.to_ascii_uppercase())
                .unwrap_or_default();
            match method.as_str() {
                "NONE" => plan.key = None,
                "AES-128" => {
                    let uri = attrs
                        .iter()
                        .find(|(key, _)| key == "URI")
                        .map(|(_, value)| value.clone())
                        .ok_or_else(|| unsupported("AES-128 EXT-X-KEY without URI"))?;
                    let resolved = resolve_reference(&base, &uri)?;
                    let iv = match attrs.iter().find(|(key, _)| key == "IV") {
                        Some((_, raw_iv)) => Some(parse_iv(raw_iv)?),
                        None => None,
                    };
                    let key = HlsKey { uri: resolved, iv };
                    match &plan.key {
                        Some(existing) if existing != &key => {
                            return Err(unsupported("rotating EXT-X-KEY keys are not supported"));
                        }
                        Some(_) => {}
                        None => plan.key = Some(key),
                    }
                }
                other => {
                    return Err(unsupported(&format!(
                        "unsupported EXT-X-KEY method {other:?}"
                    )));
                }
            }
        } else if line.starts_with('#') {
            continue;
        } else {
            plan.segments.push(resolve_reference(&base, line)?);
            plan.segment_durations_secs.push(pending_duration_secs);
            pending_duration_secs = 0.0;
        }
    }
    if plan.segments.is_empty() {
        return Err(unsupported("media playlist has no segments"));
    }
    Ok(plan)
}

/// IV for one segment: the explicit IV when the playlist pins one, otherwise
/// the 128-bit big-endian media sequence number.
pub(crate) fn segment_iv(key: &HlsKey, media_sequence: u64, segment_index: usize) -> [u8; 16] {
    if let Some(iv) = key.iv {
        return iv;
    }
    let sequence = media_sequence.saturating_add(segment_index as u64);
    let mut iv = [0u8; 16];
    iv[8..].copy_from_slice(&sequence.to_be_bytes());
    iv
}

pub(crate) fn decrypt_aes128_cbc_pkcs7(
    key: &[u8],
    iv: &[u8; 16],
    data: &[u8],
) -> Result<Vec<u8>, MediaDownloadError> {
    if key.len() != 16 {
        return Err(unsupported("AES-128 key must be 16 bytes"));
    }
    if data.is_empty() || data.len() % 16 != 0 {
        return Err(unsupported(
            "encrypted segment is not a whole number of AES blocks",
        ));
    }
    let key_array: [u8; 16] = key
        .try_into()
        .map_err(|_| unsupported("AES-128 key must be 16 bytes"))?;
    let cipher = Aes128::new(&Array::from(key_array));
    let mut out = Vec::with_capacity(data.len());
    let mut previous = *iv;
    for chunk in data.chunks_exact(16) {
        let mut block = Array::from(<[u8; 16]>::try_from(chunk).expect("16-byte chunk"));
        cipher.decrypt_block(&mut block);
        let plain: [u8; 16] = block.into();
        let mut xored = [0u8; 16];
        for index in 0..16 {
            xored[index] = plain[index] ^ previous[index];
        }
        out.extend_from_slice(&xored);
        previous.copy_from_slice(chunk);
    }
    let pad = *out
        .last()
        .ok_or_else(|| unsupported("empty decrypted segment"))? as usize;
    if pad == 0 || pad > 16 || pad > out.len() {
        return Err(unsupported("decrypted segment has invalid PKCS7 padding"));
    }
    if !out[out.len() - pad..]
        .iter()
        .all(|byte| usize::from(*byte) == pad)
    {
        return Err(unsupported("decrypted segment has invalid PKCS7 padding"));
    }
    out.truncate(out.len() - pad);
    Ok(out)
}

#[cfg(test)]
pub(crate) fn encrypt_aes128_cbc_pkcs7(key: &[u8], iv: &[u8; 16], plaintext: &[u8]) -> Vec<u8> {
    use aes::cipher::BlockCipherEncrypt;

    let key_array: [u8; 16] = key.try_into().expect("16-byte key");
    let cipher = Aes128::new(&Array::from(key_array));
    let pad = 16 - (plaintext.len() % 16);
    let mut padded = plaintext.to_vec();
    padded.extend(std::iter::repeat(pad as u8).take(pad));
    let mut prev = *iv;
    let mut out = Vec::with_capacity(padded.len());
    for chunk in padded.chunks_exact(16) {
        let mut block = [0u8; 16];
        for i in 0..16 {
            block[i] = chunk[i] ^ prev[i];
        }
        let mut arr = Array::from(block);
        cipher.encrypt_block(&mut arr);
        let encrypted: [u8; 16] = arr.into();
        out.extend_from_slice(&encrypted);
        prev = encrypted;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const BASE: &str = "http://127.0.0.1:4567/stream/cap/v1/sid/entry.m3u8";

    #[test]
    fn parses_plain_ts_playlist_and_resolves_relative_segment_paths() {
        let text = "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:7\n#EXTINF:4.0,\n/stream/cap/v1/sid/seg/0\n#EXTINF:4.0,\n/stream/cap/v1/sid/seg/1\n#EXT-X-ENDLIST\n";
        let plan = parse_hls_playlist(text, BASE).expect("parse");
        assert_eq!(plan.media_sequence, 7);
        assert_eq!(
            plan.segments,
            vec![
                "http://127.0.0.1:4567/stream/cap/v1/sid/seg/0",
                "http://127.0.0.1:4567/stream/cap/v1/sid/seg/1",
            ]
        );
        assert_eq!(plan.segment_durations_secs, vec![4.0, 4.0]);
        assert!(plan.key.is_none());
        assert!(plan.map.is_none());
        assert!(!plan.is_fmp4());
    }

    #[test]
    fn parses_key_and_map_tags_with_quoted_uris() {
        let text = "#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-KEY:METHOD=AES-128,URI=\"/stream/cap/v1/sid/key/0\",IV=0x000102030405060708090A0B0C0D0E0F\n#EXT-X-MAP:URI=\"/stream/cap/v1/sid/map/1\"\n#EXTINF:4.0,\nseg0.m4s\n#EXTINF:4.0,\nseg1.m4s\n#EXT-X-ENDLIST\n";
        let plan = parse_hls_playlist(text, BASE).expect("parse");
        assert!(plan.is_fmp4());
        assert_eq!(
            plan.map.as_deref(),
            Some("http://127.0.0.1:4567/stream/cap/v1/sid/map/1")
        );
        let key = plan.key.expect("key");
        assert_eq!(key.uri, "http://127.0.0.1:4567/stream/cap/v1/sid/key/0");
        assert_eq!(
            key.iv,
            Some([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15])
        );
        assert_eq!(
            plan.segments,
            vec![
                "http://127.0.0.1:4567/stream/cap/v1/sid/seg0.m4s",
                "http://127.0.0.1:4567/stream/cap/v1/sid/seg1.m4s",
            ]
        );
    }

    #[test]
    fn method_none_clears_the_key_and_a_repeated_identical_key_is_accepted() {
        let text = "#EXTM3U\n#EXT-X-KEY:METHOD=NONE\n#EXTINF:4.0,\n/seg/0\n#EXT-X-ENDLIST\n";
        let plan = parse_hls_playlist(text, BASE).expect("parse");
        assert!(plan.key.is_none());
        let repeated = "#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"/key/0\"\n#EXTINF:4.0,\n/seg/0\n#EXT-X-KEY:METHOD=AES-128,URI=\"/key/0\"\n#EXTINF:4.0,\n/seg/1\n#EXT-X-ENDLIST\n";
        let plan = parse_hls_playlist(repeated, BASE).expect("parse repeated key");
        assert_eq!(plan.key.expect("key").uri, "http://127.0.0.1:4567/key/0");
        assert_eq!(plan.segments.len(), 2);
    }

    #[test]
    fn rejects_unsupported_playlists_with_unsupported_format() {
        let no_segments = "#EXTM3U\n#EXT-X-ENDLIST\n";
        let err = parse_hls_playlist(no_segments, BASE).expect_err("no segments");
        assert_eq!(err.code, "unsupported_format");

        let sample_aes =
            "#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI=\"/key/0\"\n#EXTINF:4.0,\n/seg/0\n";
        let err = parse_hls_playlist(sample_aes, BASE).expect_err("sample-aes");
        assert_eq!(err.code, "unsupported_format");

        let rotating = "#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"/key/0\"\n#EXTINF:4.0,\n/seg/0\n#EXT-X-KEY:METHOD=AES-128,URI=\"/key/1\"\n#EXTINF:4.0,\n/seg/1\n";
        let err = parse_hls_playlist(rotating, BASE).expect_err("rotating keys");
        assert_eq!(err.code, "unsupported_format");

        let byte_range = "#EXTM3U\n#EXTINF:4.0,\n#EXT-X-BYTERANGE:100@0\n/seg/0\n";
        let err = parse_hls_playlist(byte_range, BASE).expect_err("byte range");
        assert_eq!(err.code, "unsupported_format");
    }

    #[test]
    fn segment_iv_uses_explicit_iv_or_big_endian_sequence() {
        let explicit = HlsKey {
            uri: "k".to_string(),
            iv: Some([9u8; 16]),
        };
        assert_eq!(segment_iv(&explicit, 3, 2), [9u8; 16]);
        let implicit = HlsKey {
            uri: "k".to_string(),
            iv: None,
        };
        assert_eq!(
            segment_iv(&implicit, 5, 2),
            [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 7]
        );
    }

    #[test]
    fn aes128_cbc_decrypts_nist_vector_with_pkcs7_padding() {
        // NIST SP 800-38A F.2.1 first CBC block + a full PKCS7 padding block.
        let key: [u8; 16] = [
            0x2b, 0x7e, 0x15, 0x16, 0x28, 0xae, 0xd2, 0xa6, 0xab, 0xf7, 0x15, 0x88, 0x09, 0xcf,
            0x4f, 0x3c,
        ];
        let iv: [u8; 16] = [
            0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0d,
            0x0e, 0x0f,
        ];
        let plain: [u8; 16] = [
            0x6b, 0xc1, 0xbe, 0xe2, 0x2e, 0x40, 0x9f, 0x96, 0xe9, 0x3d, 0x7e, 0x11, 0x73, 0x93,
            0x17, 0x2a,
        ];
        let ciphertext = encrypt_aes128_cbc_pkcs7(&key, &iv, &plain);
        let first_block: [u8; 16] = ciphertext[..16].try_into().unwrap();
        assert_eq!(
            first_block,
            [
                0x76, 0x49, 0xab, 0xac, 0x81, 0x19, 0xb2, 0x46, 0xce, 0xe9, 0x8e, 0x9b, 0x12, 0xe9,
                0x19, 0x7d
            ]
        );
        assert_eq!(
            decrypt_aes128_cbc_pkcs7(&key, &iv, &ciphertext).expect("decrypt"),
            plain
        );

        let roundtrip = encrypt_aes128_cbc_pkcs7(&key, &iv, b"mp3ts-segment-body");
        assert_eq!(
            decrypt_aes128_cbc_pkcs7(&key, &iv, &roundtrip).expect("decrypt"),
            b"mp3ts-segment-body"
        );
    }

    #[test]
    fn aes128_cbc_rejects_bad_key_length_non_block_data_and_bad_padding() {
        let iv = [0u8; 16];
        assert_eq!(
            decrypt_aes128_cbc_pkcs7(&[1u8; 8], &iv, &[0u8; 16])
                .expect_err("short key")
                .code,
            "unsupported_format"
        );
        assert_eq!(
            decrypt_aes128_cbc_pkcs7(&[1u8; 16], &iv, &[0u8; 15])
                .expect_err("partial block")
                .code,
            "unsupported_format"
        );
        // Encrypting arbitrary bytes and corrupting the padding must fail.
        let key = [7u8; 16];
        let mut ciphertext = encrypt_aes128_cbc_pkcs7(&key, &iv, b"abc");
        let last = ciphertext.len() - 1;
        ciphertext[last] ^= 0xff;
        assert_eq!(
            decrypt_aes128_cbc_pkcs7(&key, &iv, &ciphertext)
                .expect_err("bad padding")
                .code,
            "unsupported_format"
        );
    }
}
