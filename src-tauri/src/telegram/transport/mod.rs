//! Real grammers transport + transfer-facing transport traits (Slice B1).
//!
//! `GrammersTransferClient` keeps one long-lived grammers `Client`/session for
//! all transfer traffic (no per-chunk reconnect). It implements the scheduler
//! `UploadTransport`, `FileRefFetcher`, `CdnTransport` and the composite
//! `TransferTransport` used by the transfer service.
//!
//! # `media_only` status
//!
//! `grammers-mtsender` 0.12's `SenderPool::update_config` filters out
//! media-only DC options (`!option.media_only` entries), so this transport
//! calls `Client::invoke_in_dc(dc_id, ..)` over the regular DC connection for
//! that id. It therefore reports [`UploadTransport::supports_media_only`] as
//! `false`; the transfer service selects regular fallback routes and budgets
//! them with the documented lower regular caps instead of pretending to use
//! media-only endpoints.

use std::sync::Arc;
use std::time::Duration;

use grammers_client::media::Media;
use grammers_client::sender::{ConnectionParams, NoRetries};
use grammers_client::session::Session as _;
use grammers_client::tl;
use grammers_client::{Client, InvocationError, SenderPool};

use super::config::TelegramConfig;
use super::error::TelegramError;
use super::scheduler::{
    parse_dc_options_json, BoxFut, CdnFileHash, CdnFileResult, CdnTransport, CdnTransportError,
    DcOptionInfo, FileRefError, FileRefFetcher, FileRefKey, FileRefResolveError, FileRefResolver,
    FileReference, RuntimeLimits, TransportError, UploadError, UploadFileRequest, UploadTransport,
};
use super::storage::FileSession;

mod errors;
mod traits;
use errors::map_transport_error;
use traits::GrammersDocumentFetcher;
pub use traits::{TransferDocumentMetadata, TransferTransport};
pub(crate) use errors::{
    cdn_redirect_from_tl, dc_options_json_from_tl, jsonvalue_to_json_string,
    map_cdn_invocation_error, map_upload_invocation_error, metadata_from_tl_document,
    parse_file_key,
};

/// Bounded outer timeout for each real grammers transfer RPC so a stuck
/// connection cannot pin a scheduler slot forever.
const TRANSFER_RPC_TIMEOUT: Duration = Duration::from_secs(30);


pub struct GrammersTransferClient {
    client: Client,
    runner: tokio::task::JoinHandle<()>,
    session: Arc<FileSession>,
    resolver: FileRefResolver<GrammersDocumentFetcher>,
}

impl Drop for GrammersTransferClient {
    fn drop(&mut self) {
        self.client.disconnect();
        self.runner.abort();
    }
}

impl GrammersTransferClient {
    pub fn connect(
        config: &TelegramConfig,
        session: Arc<FileSession>,
    ) -> Result<Self, TelegramError> {
        if !config.is_configured() {
            return Err(TelegramError::NotConfigured);
        }
        let params = ConnectionParams {
            retry_policy: Box::new(NoRetries),
            ..Default::default()
        };
        let SenderPool {
            runner,
            handle,
            updates: _updates,
        } = SenderPool::with_configuration(Arc::clone(&session), config.api_id(), params);
        let client = Client::new(handle);
        let runner = tokio::spawn(runner.run());
        let fetcher = GrammersDocumentFetcher {
            client: client.clone(),
            session: Arc::clone(&session),
        };
        let resolver = FileRefResolver::new(fetcher);
        Ok(Self {
            client,
            runner,
            session,
            resolver,
        })
    }
}

async fn fetch_document_raw(
    client: &Client,
    session: &Arc<FileSession>,
    key: FileRefKey,
) -> Result<tl::types::Document, FileRefError> {
    let peer = super::client::parse_peer_id(&key.peer_id.to_string()).ok_or_else(|| {
        log::warn!("[telegram][transfer] invalid peer id for document fetch");
        FileRefError::Protocol("invalid peer id".to_string())
    })?;
    let peer_ref = match session.peer_ref(peer).await {
        Ok(Some(peer_ref)) => peer_ref,
        Ok(None) => {
            log::warn!("[telegram][transfer] peer is not cached in session");
            return Err(FileRefError::NotFound);
        }
        Err(err) => {
            log::warn!("[telegram][transfer] session peer lookup failed: {err}");
            return Err(FileRefError::Transport);
        }
    };
    let messages = match tokio::time::timeout(
        TRANSFER_RPC_TIMEOUT,
        client.get_messages_by_id(peer_ref, &[key.message_id]),
    )
    .await
    {
        Ok(result) => result.map_err(|err| {
            log::warn!("[telegram][transfer] message fetch failed: {err}");
            FileRefError::Transport
        })?,
        Err(_) => {
            log::warn!("[telegram][transfer] message fetch timed out");
            return Err(FileRefError::Transport);
        }
    };
    let message = messages
        .into_iter()
        .next()
        .flatten()
        .ok_or(FileRefError::NotFound)?;
    let Some(Media::Document(document)) = message.media() else {
        log::warn!("[telegram][transfer] message has no document media");
        return Err(FileRefError::NotFound);
    };
    match document.raw.document {
        Some(tl::enums::Document::Document(document)) => Ok(document),
        _ => {
            log::warn!("[telegram][transfer] document is empty or unsupported");
            Err(FileRefError::NotFound)
        }
    }
}

async fn copy_auth_to_dc(client: &Client, target_dc: i32) -> Result<(), InvocationError> {
    let exported = client
        .invoke(&tl::functions::auth::ExportAuthorization { dc_id: target_dc })
        .await?;
    let tl::enums::auth::ExportedAuthorization::Authorization(exported) = exported;
    client
        .invoke_in_dc(
            target_dc,
            &tl::functions::auth::ImportAuthorization {
                id: exported.id,
                bytes: exported.bytes,
            },
        )
        .await?;
    Ok(())
}

async fn invoke_in_dc_with_auth_retry<R: tl::RemoteCall>(
    client: &Client,
    dc_id: i32,
    request: &R,
) -> Result<R::Return, InvocationError> {
    match client.invoke_in_dc(dc_id, request).await {
        Err(InvocationError::Rpc(rpc)) if rpc.name == "AUTH_KEY_UNREGISTERED" => {
            log::warn!(
                "[telegram][transfer] auth key missing on dc {dc_id}; exporting authorization once"
            );
            copy_auth_to_dc(client, dc_id).await?;
            client.invoke_in_dc(dc_id, request).await
        }
        other => other,
    }
}

async fn upload_once(
    client: &Client,
    request: &UploadFileRequest,
    reference: &FileReference,
) -> Result<Vec<u8>, UploadError> {
    if !super::scheduler::is_valid_file_request(request.offset, request.limit) {
        log::warn!(
            "[telegram][transfer] rejected invalid upload.getFile range offset={} limit={}",
            request.offset,
            request.limit
        );
        return Err(UploadError::Fatal);
    }
    let offset = i64::try_from(request.offset).map_err(|_| UploadError::Fatal)?;
    let limit = i32::try_from(request.limit).map_err(|_| UploadError::Fatal)?;
    let location =
        tl::enums::InputFileLocation::InputDocumentFileLocation(tl::types::InputDocumentFileLocation {
            id: reference.document_id,
            access_hash: reference.access_hash,
            file_reference: reference.file_reference.clone(),
            thumb_size: String::new(),
        });
    let get_file = tl::functions::upload::GetFile {
        precise: true,
        cdn_supported: true,
        location,
        offset,
        limit,
    };
    let dc_id = request.dc_id;
    match tokio::time::timeout(
        TRANSFER_RPC_TIMEOUT,
        invoke_in_dc_with_auth_retry(client, dc_id, &get_file),
    )
    .await
    {
        Ok(Ok(tl::enums::upload::File::File(file))) => Ok(file.bytes),
        Ok(Ok(tl::enums::upload::File::CdnRedirect(redirect))) => {
            Err(UploadError::CdnRedirectWithMetadata(Box::new(
                cdn_redirect_from_tl(redirect)?,
            )))
        }
        Ok(Err(err)) => Err(map_upload_invocation_error(err)),
        Err(_) => {
            log::warn!(
                "[telegram][transfer] upload.getFile timed out dc={dc_id} offset={} limit={}",
                request.offset,
                request.limit
            );
            Err(UploadError::Retryable)
        }
    }
}

fn upload_get_file_for_client(
    client: &Client,
    request: UploadFileRequest,
    reference: FileReference,
) -> BoxFut<'static, Result<Vec<u8>, UploadError>> {
    let client = client.clone();
    Box::pin(async move { upload_once(&client, &request, &reference).await })
}

impl UploadTransport for GrammersTransferClient {
    fn supports_media_only(&self) -> bool {
        false
    }

    fn upload_get_file<'a>(
        &'a self,
        request: UploadFileRequest,
    ) -> BoxFut<'a, Result<Vec<u8>, UploadError>> {
        if let Some(reference) = request.file_reference.clone() {
            let client = self.client.clone();
            return Box::pin(async move { upload_once(&client, &request, &reference).await });
        }
        let Some(key) = parse_file_key(&request.file_key) else {
            log::warn!("[telegram][transfer] file_key is not a transfer key and has no reference");
            return Box::pin(async move { Err(UploadError::Fatal) });
        };
        Box::pin(async move {
            let client = self.client.clone();
            let result = self
                .resolver
                .execute_with_refresh(key, |reference| {
                    upload_get_file_for_client(&client, request.clone(), reference)
                })
                .await;
            match result {
                Ok(bytes) => Ok(bytes),
                Err(FileRefResolveError::Upload(err)) => Err(err),
                Err(FileRefResolveError::FileRef(err)) => {
                    log::warn!("[telegram][transfer] file reference resolution failed: {err}");
                    Err(UploadError::Fatal)
                }
            }
        })
    }

    fn fetch_runtime_limits(&self) -> BoxFut<'_, Result<RuntimeLimits, TransportError>> {
        Box::pin(async move {
            let request = tl::functions::help::GetAppConfig { hash: 0 };
            let response = match tokio::time::timeout(
                TRANSFER_RPC_TIMEOUT,
                self.client.invoke(&request),
            )
            .await
            {
                Ok(result) => result.map_err(map_transport_error)?,
                Err(_) => {
                    log::warn!("[telegram][transfer] help.getAppConfig timed out");
                    return Err(TransportError::Timeout);
                }
            };
            match response {
                tl::enums::help::AppConfig::Config(config) => {
                    match jsonvalue_to_json_string(&config.config) {
                        Ok(json) => Ok(RuntimeLimits::from_app_config_json(&json)),
                        Err(err) => {
                            log::warn!(
                                "[telegram][transfer] appConfig json conversion failed; using defaults: {err}"
                            );
                            Ok(RuntimeLimits::default())
                        }
                    }
                }
                tl::enums::help::AppConfig::NotModified => {
                    log::warn!(
                        "[telegram][transfer] appConfig not modified without cache; using defaults"
                    );
                    Ok(RuntimeLimits::default())
                }
            }
        })
    }

    fn fetch_dc_options(&self) -> BoxFut<'_, Result<Vec<DcOptionInfo>, TransportError>> {
        Box::pin(async move {
            let response = match tokio::time::timeout(
                TRANSFER_RPC_TIMEOUT,
                self.client.invoke(&tl::functions::help::GetConfig {}),
            )
            .await
            {
                Ok(result) => result.map_err(map_transport_error)?,
                Err(_) => {
                    log::warn!("[telegram][transfer] help.getConfig timed out");
                    return Err(TransportError::Timeout);
                }
            };
            let tl::enums::Config::Config(config) = response;
            let json = dc_options_json_from_tl(&config.dc_options);
            Ok(parse_dc_options_json(&json))
        })
    }
}

impl FileRefFetcher for GrammersTransferClient {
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

fn map_file_hashes(hashes: Vec<tl::enums::FileHash>) -> Result<Vec<CdnFileHash>, UploadError> {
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

