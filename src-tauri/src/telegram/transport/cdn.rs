use std::sync::Arc;

use grammers_client::tl;

use super::super::scheduler::{
    BoxFut, CdnFileHash, CdnFileResult, CdnTransport, CdnTransportError, FileRefError, FileRefKey,
    TransportError, UploadError,
};
use super::client::{fetch_document_raw, invoke_in_dc_with_auth_retry};
use super::errors::map_transport_error;
use super::{
    map_cdn_invocation_error, metadata_from_tl_document, GrammersTransferClient,
    TransferDocumentMetadata, TransferTransport, TRANSFER_RPC_TIMEOUT,
};

pub(super) fn map_file_hashes(hashes: Vec<tl::enums::FileHash>) -> Result<Vec<CdnFileHash>, UploadError> {
    let mut mapped = Vec::with_capacity(hashes.len());
    for hash in hashes {
        let tl::enums::FileHash::Hash(hash) = hash;
        let offset = u64::try_from(hash.offset).map_err(|_| UploadError::Fatal)?;
        let limit = u32::try_from(hash.limit).map_err(|_| UploadError::Fatal)?;
        mapped.push(CdnFileHash {
            offset,
            limit,
            hash: hash.hash,
        });
    }
    Ok(mapped)
}

fn map_tl_file_hashes(hashes: Vec<tl::enums::FileHash>) -> Result<Vec<CdnFileHash>, CdnTransportError> {
    let mut mapped = Vec::with_capacity(hashes.len());
    for hash in hashes {
        let tl::enums::FileHash::Hash(hash) = hash;
        let offset = u64::try_from(hash.offset).map_err(|_| CdnTransportError::Fatal)?;
        let limit = u32::try_from(hash.limit).map_err(|_| CdnTransportError::Fatal)?;
        mapped.push(CdnFileHash {
            offset,
            limit,
            hash: hash.hash,
        });
    }
    Ok(mapped)
}

impl CdnTransport for GrammersTransferClient {
    fn get_cdn_file<'a>(
        &'a self,
        dc_id: i32,
        file_token: &'a [u8],
        offset: u64,
        limit: u32,
    ) -> BoxFut<'a, Result<CdnFileResult, CdnTransportError>> {
        let client = self.client.clone();
        let file_token = file_token.to_vec();
        Box::pin(async move {
            let offset = i64::try_from(offset).map_err(|_| CdnTransportError::Fatal)?;
            let limit = i32::try_from(limit).map_err(|_| CdnTransportError::Fatal)?;
            let request = tl::functions::upload::GetCdnFile {
                file_token,
                offset,
                limit,
            };
            match tokio::time::timeout(
                TRANSFER_RPC_TIMEOUT,
                invoke_in_dc_with_auth_retry(&client, dc_id, &request),
            )
            .await
            {
                Ok(Ok(tl::enums::upload::CdnFile::File(file))) => {
                    Ok(CdnFileResult::Data(file.bytes))
                }
                Ok(Ok(tl::enums::upload::CdnFile::ReuploadNeeded(needed))) => {
                    Ok(CdnFileResult::ReuploadNeeded {
                        request_token: needed.request_token,
                    })
                }
                Ok(Err(err)) => Err(map_cdn_invocation_error(err)),
                Err(_) => {
                    log::warn!("[telegram][cdn] upload.getCdnFile timed out dc={dc_id}");
                    Err(CdnTransportError::Retryable)
                }
            }
        })
    }

    fn get_cdn_file_hashes<'a>(
        &'a self,
        file_token: &'a [u8],
        offset: u64,
    ) -> BoxFut<'a, Result<Vec<CdnFileHash>, CdnTransportError>> {
        let client = self.client.clone();
        let file_token = file_token.to_vec();
        Box::pin(async move {
            let offset = i64::try_from(offset).map_err(|_| CdnTransportError::Fatal)?;
            let request = tl::functions::upload::GetCdnFileHashes { file_token, offset };
            let hashes = match tokio::time::timeout(
                TRANSFER_RPC_TIMEOUT,
                client.invoke(&request),
            )
            .await
            {
                Ok(result) => result.map_err(map_cdn_invocation_error)?,
                Err(_) => {
                    log::warn!("[telegram][cdn] upload.getCdnFileHashes timed out");
                    return Err(CdnTransportError::Retryable);
                }
            };
            map_tl_file_hashes(hashes)
        })
    }

    fn reupload_cdn_file<'a>(
        &'a self,
        file_token: &'a [u8],
        request_token: &'a [u8],
    ) -> BoxFut<'a, Result<Vec<CdnFileHash>, CdnTransportError>> {
        let client = self.client.clone();
        let file_token = file_token.to_vec();
        let request_token = request_token.to_vec();
        Box::pin(async move {
            let request = tl::functions::upload::ReuploadCdnFile {
                file_token,
                request_token,
            };
            let hashes = match tokio::time::timeout(
                TRANSFER_RPC_TIMEOUT,
                client.invoke(&request),
            )
            .await
            {
                Ok(result) => result.map_err(map_cdn_invocation_error)?,
                Err(_) => {
                    log::warn!("[telegram][cdn] upload.reuploadCdnFile timed out");
                    return Err(CdnTransportError::Retryable);
                }
            };
            map_tl_file_hashes(hashes)
        })
    }

    fn get_cdn_file_hashes_at<'a>(
        &'a self,
        master_dc_id: Option<i32>,
        file_token: &'a [u8],
        offset: u64,
    ) -> BoxFut<'a, Result<Vec<CdnFileHash>, CdnTransportError>> {
        let Some(master_dc_id) = master_dc_id else {
            return self.get_cdn_file_hashes(file_token, offset);
        };
        let client = self.client.clone();
        let file_token = file_token.to_vec();
        Box::pin(async move {
            let offset = i64::try_from(offset).map_err(|_| CdnTransportError::Fatal)?;
            let request = tl::functions::upload::GetCdnFileHashes { file_token, offset };
            let hashes = match tokio::time::timeout(
                TRANSFER_RPC_TIMEOUT,
                invoke_in_dc_with_auth_retry(&client, master_dc_id, &request),
            )
            .await
            {
                Ok(result) => result.map_err(map_cdn_invocation_error)?,
                Err(_) => {
                    log::warn!(
                        "[telegram][cdn] upload.getCdnFileHashes timed out dc={master_dc_id}"
                    );
                    return Err(CdnTransportError::Retryable);
                }
            };
            map_tl_file_hashes(hashes)
        })
    }

    fn reupload_cdn_file_at<'a>(
        &'a self,
        master_dc_id: Option<i32>,
        file_token: &'a [u8],
        request_token: &'a [u8],
    ) -> BoxFut<'a, Result<Vec<CdnFileHash>, CdnTransportError>> {
        let Some(master_dc_id) = master_dc_id else {
            return self.reupload_cdn_file(file_token, request_token);
        };
        let client = self.client.clone();
        let file_token = file_token.to_vec();
        let request_token = request_token.to_vec();
        Box::pin(async move {
            let request = tl::functions::upload::ReuploadCdnFile {
                file_token,
                request_token,
            };
            let hashes = match tokio::time::timeout(
                TRANSFER_RPC_TIMEOUT,
                invoke_in_dc_with_auth_retry(&client, master_dc_id, &request),
            )
            .await
            {
                Ok(result) => result.map_err(map_cdn_invocation_error)?,
                Err(_) => {
                    log::warn!(
                        "[telegram][cdn] upload.reuploadCdnFile timed out dc={master_dc_id}"
                    );
                    return Err(CdnTransportError::Retryable);
                }
            };
            map_tl_file_hashes(hashes)
        })
    }
}

impl TransferTransport for GrammersTransferClient {
    fn fetch_premium(&self) -> BoxFut<'_, Result<bool, TransportError>> {
        Box::pin(async move {
            let request = tl::functions::users::GetUsers {
                id: vec![tl::enums::InputUser::UserSelf],
            };
            let users = match tokio::time::timeout(
                TRANSFER_RPC_TIMEOUT,
                self.client.invoke(&request),
            )
            .await
            {
                Ok(result) => result.map_err(map_transport_error)?,
                Err(_) => {
                    log::warn!("[telegram][transfer] users.getUsers timed out");
                    return Err(TransportError::Timeout);
                }
            };
            let premium = users
                .into_iter()
                .next()
                .map(|user| match user {
                    tl::enums::User::User(user) => user.premium,
                    tl::enums::User::Empty(_) => false,
                })
                .unwrap_or(false);
            Ok(premium)
        })
    }

    fn fetch_document_metadata<'a>(
        &'a self,
        key: FileRefKey,
    ) -> BoxFut<'a, Result<TransferDocumentMetadata, FileRefError>> {
        let client = self.client.clone();
        let session = Arc::clone(&self.session);
        Box::pin(async move {
            let document = fetch_document_raw(&client, &session, key).await?;
            metadata_from_tl_document(&document).ok_or(FileRefError::NotFound)
        })
    }
}
