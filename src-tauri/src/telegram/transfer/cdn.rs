use std::sync::Arc;

use super::super::scheduler::{
    CachedFile, CdnDownloader, CdnError, CdnTransportError, ErrorAction, SchedulerError,
    UploadError,
};
use super::super::transport::TransferTransport;
use super::types::{lock, CdnContext, TransferError, TransferService, WorkItem};

impl<T: TransferTransport> TransferService<T> {
    pub(super) fn apply_cdn_error(&self, work: &WorkItem, err: CdnError) {
        let retry = matches!(
            &err,
            CdnError::Transport(
                CdnTransportError::FileTokenInvalid
                    | CdnTransportError::RequestTokenInvalid
                    | CdnTransportError::Retryable,
            )
        );
        if matches!(
            err,
            CdnError::Transport(
                CdnTransportError::FileTokenInvalid | CdnTransportError::RequestTokenInvalid
            )
        ) {
            lock(&self.inner.state)
                .cdn_redirects
                .remove(&work.file_key);
        }
        if retry {
            let now = self.now();
            let action = {
                let mut st = lock(&self.inner.state);
                st.scheduler
                    .on_error(work.grant_id, now, UploadError::Retryable)
            };
            match action {
                Ok(ErrorAction::Requeued) => {}
                Ok(ErrorAction::Dropped) => self.fail_request(work, TransferError::Cdn(err)),
                Err(SchedulerError::UnknownRequest(_)) => {}
                Err(err) => self.fail_request(work, TransferError::Scheduler(err)),
            }
            self.inner.work_notify.notify_waiters();
        } else {
            let now = self.now();
            let _ = lock(&self.inner.state).scheduler.on_error(
                work.grant_id,
                now,
                UploadError::Fatal,
            );
            self.fail_request(work, TransferError::Cdn(err));
        }
    }
}

pub(super) async fn download_cdn_range<T: TransferTransport>(
    transport: Arc<T>,
    context: &CdnContext,
    cached: &CachedFile,
    start_index: u64,
    chunk_count: u64,
) -> Result<u64, CdnError> {
    let downloader = CdnDownloader::with_master_dc(transport, context.master_dc_id);
    let mut total = 0u64;
    for index in start_index..start_index.saturating_add(chunk_count) {
        let bytes = downloader
            .download_chunk(&context.redirect, cached, index)
            .await?;
        total = total.saturating_add(bytes.len() as u64);
    }
    Ok(total)
}
