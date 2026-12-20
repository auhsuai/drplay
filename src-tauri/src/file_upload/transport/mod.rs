//! The network boundary: the `UploadTransport` trait, its real HTTP
//! implementation, and the mapping from Drive's answers onto typed errors.
//!
//! The trait deliberately has no retry logic of its own: retries, backoff and
//! cancellation all live in the engine, where they are testable without a
//! socket.

mod errors;
mod resumable;
mod types;

pub use errors::parse_range_next_offset;
pub use resumable::HttpUploadTransport;
pub use types::{UploadTokenSource, UploadTransport};
#[cfg(test)]
pub(crate) use types::initiate_method;
#[allow(unused_imports)]
pub(crate) use types::{
    initiate_url, refresh_token, replace_metadata_json, upload_metadata_json,
};

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::types::{ByteRange, UploadError};
    use super::resumable::session_uri_shares_upload_origin;
    use bytes::Bytes;

    /// A literal that is obviously not a credential: the refusal tests must
    /// never carry a real token, and the message they assert must not echo it.
    const FAKE_TOKEN: &str = "fake-token-not-a-real-credential";

    /// Port 1 is closed locally, so a request that reaches the socket layer
    /// fails as `Network`. Reaching that error is exactly the defect: the
    /// bearer token was handed to a URI nobody validated.
    const OFF_ORIGIN_SESSION_URI: &str = "http://127.0.0.1:1/upload";

    #[tokio::test]
    async fn put_chunk_refuses_a_session_uri_off_the_upload_origin() {
        let transport = HttpUploadTransport::new().expect("the HTTP client should build");
        let range = ByteRange {
            start: 0,
            end: 0,
            total: 1,
        };
        let outcome = transport
            .put_chunk(
                OFF_ORIGIN_SESSION_URI,
                range,
                Bytes::from_static(b"x"),
                FAKE_TOKEN,
            )
            .await;
        assert!(
            matches!(outcome, Err(UploadError::InvalidResponse { .. })),
            "an off-origin session URI must be refused before any socket opens, got {outcome:?}"
        );
    }

    #[tokio::test]
    async fn query_status_refuses_a_session_uri_off_the_upload_origin() {
        let transport = HttpUploadTransport::new().expect("the HTTP client should build");
        let outcome = transport
            .query_status(OFF_ORIGIN_SESSION_URI, 1, FAKE_TOKEN)
            .await;
        assert!(
            matches!(outcome, Err(UploadError::InvalidResponse { .. })),
            "an off-origin session URI must be refused before any socket opens, got {outcome:?}"
        );
    }

    #[test]
    fn the_upload_origin_accepts_a_real_drive_session_uri() {
        // The shape Drive's `Location` header actually has, query string and all:
        // the origin is scheme + host + port, so the session id plays no part.
        assert!(session_uri_shares_upload_origin(
            "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=abc"
        ));
    }

    #[test]
    fn the_upload_origin_rejects_another_host() {
        assert!(!session_uri_shares_upload_origin(
            "https://evil.example/upload"
        ));
    }

    #[test]
    fn the_upload_origin_rejects_a_scheme_downgrade() {
        // Same host and port, weaker transport: the token must not travel in
        // cleartext, so the scheme is part of the comparison.
        assert!(!session_uri_shares_upload_origin(
            "http://www.googleapis.com/upload/drive/v3/files"
        ));
    }

    #[test]
    fn the_upload_origin_rejects_a_different_port() {
        assert!(!session_uri_shares_upload_origin(
            "https://www.googleapis.com:444/upload"
        ));
    }

    #[test]
    fn the_upload_origin_rejects_an_unparseable_uri() {
        // Not a URI at all: unprovable, so refused rather than guessed.
        assert!(!session_uri_shares_upload_origin("not a uri"));
        assert!(!session_uri_shares_upload_origin(""));
    }
}
