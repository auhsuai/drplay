use std::sync::Arc;

use grammers_client::Client;

use super::super::scheduler::{
    BoxFut, CdnFileHash, CdnFileResult, CdnTransport, CdnTransportError, DcOptionInfo,
    FileRefError, FileRefFetcher, FileRefKey, FileReference, RuntimeLimits, TransportError,
    UploadError, UploadFileRequest, UploadTransport,
};
use super::super::storage::FileSession;
use super::client::fetch_document_raw;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TransferDocumentMetadata {
    pub reference: FileReference,
    pub file_name: String,
    pub mime_type: String,
    pub size: u64,
    pub duration_secs: u32,
    pub bitrate_bps: u64,
}

/// Composite seam consumed by the transfer service. Real implementation is
/// [`GrammersTransferClient`]; tests inject a scripted fake.
pub trait TransferTransport: UploadTransport + FileRefFetcher + CdnTransport + Send + Sync + 'static {
    fn fetch_premium(&self) -> BoxFut<'_, Result<bool, TransportError>>;

    fn fetch_document_metadata<'a>(
        &'a self,
        key: FileRefKey,
    ) -> BoxFut<'a, Result<TransferDocumentMetadata, FileRefError>>;
}

impl<T: TransferTransport> UploadTransport for Arc<T> {
    fn supports_media_only(&self) -> bool {
        (**self).supports_media_only()
    }

    fn upload_get_file<'a>(
        &'a self,
        request: UploadFileRequest,
    ) -> BoxFut<'a, Result<Vec<u8>, UploadError>> {
        (**self).upload_get_file(request)
    }

    fn fetch_runtime_limits(&self) -> BoxFut<'_, Result<RuntimeLimits, TransportError>> {
        (**self).fetch_runtime_limits()
    }

    fn fetch_dc_options(&self) -> BoxFut<'_, Result<Vec<DcOptionInfo>, TransportError>> {
        (**self).fetch_dc_options()
    }
}

impl<T: TransferTransport> FileRefFetcher for Arc<T> {
    fn fetch_document<'a>(
        &'a self,
        key: FileRefKey,
    ) -> BoxFut<'a, Result<FileReference, FileRefError>> {
        (**self).fetch_document(key)
    }
}

impl<T: TransferTransport> CdnTransport for Arc<T> {
    fn get_cdn_file<'a>(
        &'a self,
        dc_id: i32,
        file_token: &'a [u8],
        offset: u64,
        limit: u32,
    ) -> BoxFut<'a, Result<CdnFileResult, CdnTransportError>> {
        (**self).get_cdn_file(dc_id, file_token, offset, limit)
    }

    fn get_cdn_file_hashes<'a>(
        &'a self,
        file_token: &'a [u8],
        offset: u64,
    ) -> BoxFut<'a, Result<Vec<CdnFileHash>, CdnTransportError>> {
        (**self).get_cdn_file_hashes(file_token, offset)
    }

    fn reupload_cdn_file<'a>(
        &'a self,
        file_token: &'a [u8],
        request_token: &'a [u8],
    ) -> BoxFut<'a, Result<Vec<CdnFileHash>, CdnTransportError>> {
        (**self).reupload_cdn_file(file_token, request_token)
    }

    fn get_cdn_file_hashes_at<'a>(
        &'a self,
        master_dc_id: Option<i32>,
        file_token: &'a [u8],
        offset: u64,
    ) -> BoxFut<'a, Result<Vec<CdnFileHash>, CdnTransportError>> {
        (**self).get_cdn_file_hashes_at(master_dc_id, file_token, offset)
    }

    fn reupload_cdn_file_at<'a>(
        &'a self,
        master_dc_id: Option<i32>,
        file_token: &'a [u8],
        request_token: &'a [u8],
    ) -> BoxFut<'a, Result<Vec<CdnFileHash>, CdnTransportError>> {
        (**self).reupload_cdn_file_at(master_dc_id, file_token, request_token)
    }
}

#[derive(Clone)]
pub(super) struct GrammersDocumentFetcher {
    pub(super) client: Client,
    pub(super) session: Arc<FileSession>,
}

impl FileRefFetcher for GrammersDocumentFetcher {
    fn fetch_document<'a>(
        &'a self,
        key: FileRefKey,
    ) -> BoxFut<'a, Result<FileReference, FileRefError>> {
        let client = self.client.clone();
        let session = Arc::clone(&self.session);
        Box::pin(async move {
            let document = fetch_document_raw(&client, &session, key).await?;
            Ok(FileReference {
                document_id: document.id,
                access_hash: document.access_hash,
                file_reference: document.file_reference,
                dc_id: document.dc_id,
            })
        })
    }
}
