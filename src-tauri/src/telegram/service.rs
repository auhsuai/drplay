use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};

use grammers_client::session::Session as _;
use uuid::Uuid;

use std::collections::HashSet;

use super::client::{AuthOutcome, ClientFactory, LoginClient, PasswordOutcome};
use super::config::TelegramConfig;
use super::error::TelegramError;
use super::library::{
    delete_manifest_messages, manifest_delete_target_ids, manifest_part_message_ids,
    verify_manifest_parts, ManifestDeleteOutcome, ManifestOperationError, ResolvedManifestDocument,
    TelegramManifestPage,
};
use super::storage::{FileSession, TelegramPaths};
use super::types::{
    build_profile, joined_chats_from_dialogs, BasicProfile, FetchedProfile, SentCodeInfo,
    TelegramAudioPage, TelegramChat, TelegramCodeRequestResult, TelegramForumTopic,
    TelegramProfile, TelegramSignInResult, TelegramStatus,
};

const MIN_PHONE_DIGITS: usize = 7;
const MAX_PHONE_DIGITS: usize = 15;

struct PendingLogin<C: LoginClient> {
    flow_id: String,
    phone: String,
    info: SentCodeInfo,
    client: C,
    password_token: Option<C::PasswordToken>,
    awaiting_password: bool,
}

struct OpState<C: LoginClient> {
    pending: Option<PendingLogin<C>>,
    session: Arc<FileSession>,
}

struct Snapshot {
    connected: bool,
    profile: Option<TelegramProfile>,
}

pub struct TelegramService<F: ClientFactory> {
    config: TelegramConfig,
    paths: TelegramPaths,
    factory: F,
    ops: tokio::sync::Mutex<OpState<F::Client>>,
    snapshot: Mutex<Snapshot>,
}

impl<F: ClientFactory> TelegramService<F> {
    pub fn new(config: TelegramConfig, telegram_root: PathBuf, factory: F) -> Self {
        let paths = TelegramPaths::new(telegram_root);
        let configured = config.is_configured();
        let session_path = paths.session_path();
        let (session, loaded) = match FileSession::load(session_path.clone()) {
            Ok(Some(session)) => (Arc::new(session), true),
            Ok(None) => (Arc::new(FileSession::fresh(session_path)), false),
            Err(err) => {
                log::warn!("[telegram] session file load failed; treating as logged out: {err}");
                (Arc::new(FileSession::fresh(session_path)), false)
            }
        };
        let connected = configured && loaded && session.has_self_user();
        let profile = if connected { paths.load_profile() } else { None };
        Self {
            config,
            paths,
            factory,
            ops: tokio::sync::Mutex::new(OpState {
                pending: None,
                session,
            }),
            snapshot: Mutex::new(Snapshot {
                connected,
                profile,
            }),
        }
    }

    pub fn status(&self) -> TelegramStatus {
        let snapshot = lock_snapshot(&self.snapshot);
        TelegramStatus {
            available: self.config.is_configured(),
            connected: snapshot.connected,
            profile: snapshot.profile.clone(),
        }
    }

    pub async fn request_code(
        &self,
        phone: &str,
    ) -> Result<TelegramCodeRequestResult, TelegramError> {
        if !self.config.is_configured() {
            return Err(TelegramError::NotConfigured);
        }
        let normalized = normalize_phone(phone).ok_or(TelegramError::InvalidPhone)?;
        let mut op = self.ops.lock().await;
        // A new login replaces any pending flow; dropping it disconnects its client.
        op.pending = None;
        let client = self
            .factory
            .create(&self.config, Arc::clone(&op.session))?;
        let info = client.request_code(&normalized).await?;
        let flow_id = Uuid::new_v4().to_string();
        let result = code_request_result(&flow_id, &info);
        op.pending = Some(PendingLogin {
            flow_id,
            phone: normalized,
            info,
            client,
            password_token: None,
            awaiting_password: false,
        });
        Ok(result)
    }

    pub async fn resend_code(
        &self,
        flow_id: &str,
    ) -> Result<TelegramCodeRequestResult, TelegramError> {
        if !self.config.is_configured() {
            return Err(TelegramError::NotConfigured);
        }
        let mut op = self.ops.lock().await;
        let info = {
            let Some(pending) = op.pending.as_mut() else {
                return Err(TelegramError::RestartRequired);
            };
            if pending.flow_id != flow_id {
                return Err(TelegramError::RestartRequired);
            }
            pending
                .client
                .resend_code(&pending.phone, &pending.info.phone_code_hash)
                .await?
        };
        let Some(pending) = op.pending.as_mut() else {
            return Err(TelegramError::RestartRequired);
        };
        pending.info = info;
        pending.password_token = None;
        pending.awaiting_password = false;
        Ok(code_request_result(flow_id, &pending.info))
    }

    pub async fn sign_in(
        &self,
        flow_id: &str,
        code: &str,
    ) -> Result<TelegramSignInResult, TelegramError> {
        if !self.config.is_configured() {
            return Err(TelegramError::NotConfigured);
        }
        let mut op = self.ops.lock().await;
        let outcome = {
            let Some(pending) = op.pending.as_mut() else {
                return Err(TelegramError::RestartRequired);
            };
            if pending.flow_id != flow_id {
                return Err(TelegramError::RestartRequired);
            }
            pending
                .client
                .sign_in(&pending.phone, &pending.info.phone_code_hash, code)
                .await
        };
        match outcome {
            Err(err) => {
                if matches!(err, TelegramError::RestartRequired) {
                    op.pending = None;
                }
                Err(err)
            }
            Ok(AuthOutcome::PasswordRequired { hint, token }) => {
                let Some(pending) = op.pending.as_mut() else {
                    return Err(TelegramError::RestartRequired);
                };
                pending.password_token = Some(token);
                pending.awaiting_password = true;
                Ok(TelegramSignInResult::PasswordRequired { hint })
            }
            Ok(AuthOutcome::Connected { profile }) => {
                let fetched = {
                    let Some(pending) = op.pending.as_ref() else {
                        return Err(TelegramError::RestartRequired);
                    };
                    pending.client.fetch_profile().await
                };
                self.complete_login(&mut op, profile, fetched).await
            }
        }
    }

    pub async fn check_password(
        &self,
        flow_id: &str,
        password: &str,
    ) -> Result<TelegramSignInResult, TelegramError> {
        if !self.config.is_configured() {
            return Err(TelegramError::NotConfigured);
        }
        let mut op = self.ops.lock().await;
        let outcome = {
            let Some(pending) = op.pending.as_mut() else {
                return Err(TelegramError::RestartRequired);
            };
            if pending.flow_id != flow_id || !pending.awaiting_password {
                return Err(TelegramError::RestartRequired);
            }
            let PendingLogin {
                client,
                password_token,
                ..
            } = pending;
            client.check_password(password_token, password).await
        };
        match outcome {
            Ok(PasswordOutcome::Connected { profile }) => {
                let fetched = {
                    let Some(pending) = op.pending.as_ref() else {
                        return Err(TelegramError::RestartRequired);
                    };
                    pending.client.fetch_profile().await
                };
                self.complete_login(&mut op, profile, fetched).await
            }
            Ok(PasswordOutcome::InvalidPassword { hint }) => {
                Err(TelegramError::PasswordInvalid { hint })
            }
            Err(err) => Err(err),
        }
    }

    pub async fn cancel_login(&self, flow_id: &str) {
        let mut op = self.ops.lock().await;
        if op
            .pending
            .as_ref()
            .is_some_and(|pending| pending.flow_id == flow_id)
        {
            op.pending = None;
        }
    }

    pub async fn refresh_profile(&self) -> TelegramStatus {
        if !self.config.is_configured() {
            return self.status();
        }
        let mut op = self.ops.lock().await;
        if op.pending.is_some() || !self.snapshot_connected() {
            return self.status();
        }
        let client = match self
            .factory
            .create(&self.config, Arc::clone(&op.session))
        {
            Ok(client) => client,
            Err(err) => {
                log::warn!("[telegram] refresh client creation failed: {err}");
                return self.status();
            }
        };
        match client.is_authorized().await {
            Ok(true) => match client.fetch_profile().await {
                Ok(fetched) => {
                    if let Err(err) = op.session.save_now() {
                        log::warn!("[telegram] session save after refresh failed: {err}");
                    }
                    let profile = build_profile(&fetched.basic, fetched.avatar_bytes.as_deref());
                    if let Err(err) = self
                        .paths
                        .save_profile(&fetched.basic, fetched.avatar_bytes.as_deref())
                    {
                        log::warn!("[telegram] profile cache save failed: {err}");
                    }
                    self.set_snapshot(true, Some(profile));
                }
                Err(err) => {
                    log::warn!("[telegram] profile refresh failed; keeping previous profile: {err}");
                }
            },
            Ok(false) => {
                drop(client);
                self.clear_local_session(&mut op);
                self.set_snapshot(false, None);
            }
            Err(err) => {
                log::warn!("[telegram] authorization check failed; keeping session: {err}");
            }
        }
        self.status()
    }

    pub async fn logout(&self) -> TelegramStatus {
        let mut op = self.ops.lock().await;
        op.pending = None;
        let was_connected = self.snapshot_connected();
        if self.config.is_configured() && was_connected {
            match self
                .factory
                .create(&self.config, Arc::clone(&op.session))
            {
                Ok(client) => {
                    if let Err(err) = client.server_logout().await {
                        log::warn!("[telegram] server logout failed; clearing local session: {err}");
                    }
                    drop(client);
                }
                Err(err) => {
                    log::warn!("[telegram] logout client creation failed; clearing local: {err}");
                }
            }
        }
        self.clear_local_session(&mut op);
        self.set_snapshot(false, None);
        self.status()
    }

    pub async fn list_joined_chats(&self) -> Result<Vec<TelegramChat>, TelegramError> {
        let op = self.ops.lock().await;
        self.ensure_connected(&op)?;
        let client = self.factory.create(&self.config, Arc::clone(&op.session))?;
        let dialogs = client.list_dialogs().await?;
        drop(client);
        if let Err(err) = op.session.save_now() {
            log::warn!("[telegram] session save after listing chats failed: {err}");
        }
        Ok(joined_chats_from_dialogs(dialogs))
    }

    pub async fn list_forum_topics(
        &self,
        peer_id: &str,
    ) -> Result<Vec<TelegramForumTopic>, TelegramError> {
        let op = self.ops.lock().await;
        self.ensure_connected(&op)?;
        let client = self.factory.create(&self.config, Arc::clone(&op.session))?;
        let topics = client.list_forum_topics(peer_id).await?;
        drop(client);
        if let Err(err) = op.session.save_now() {
            log::warn!("[telegram] session save after listing forum topics failed: {err}");
        }
        Ok(topics)
    }

    pub async fn fetch_audio_page(
        &self,
        peer_id: &str,
        offset_id: Option<i32>,
        min_id: Option<i32>,
        topic_id: Option<i32>,
    ) -> Result<TelegramAudioPage, TelegramError> {
        let op = self.ops.lock().await;
        self.ensure_connected(&op)?;
        let client = self.factory.create(&self.config, Arc::clone(&op.session))?;
        client
            .fetch_audio_page(peer_id, offset_id, min_id, topic_id)
            .await
    }

    pub async fn fetch_manifest_page(
        &self,
        peer_id: &str,
        offset_id: Option<i32>,
        min_id: Option<i32>,
        topic_id: Option<i32>,
    ) -> Result<TelegramManifestPage, TelegramError> {
        let op = self.ops.lock().await;
        self.ensure_connected(&op)?;
        let client = self.factory.create(&self.config, Arc::clone(&op.session))?;
        client
            .fetch_manifest_page(peer_id, offset_id, min_id, topic_id)
            .await
    }

    /// Resolves a manifest from Telegram and verifies every referenced part
    /// exists with the expected document shape before download/copy starts.
    pub async fn resolve_manifest(
        &self,
        peer_id: &str,
        message_id: i32,
    ) -> Result<ResolvedManifestDocument, ManifestOperationError> {
        let op = self.ops.lock().await;
        self.ensure_connected(&op)
            .map_err(ManifestOperationError::Telegram)?;
        let client = self
            .factory
            .create(&self.config, Arc::clone(&op.session))
            .map_err(ManifestOperationError::Telegram)?;
        let document = client.read_manifest_document(peer_id, message_id).await?;
        let part_ids = manifest_part_message_ids(&document.manifest);
        let infos = client.fetch_message_infos(peer_id, &part_ids).await?;
        verify_manifest_parts(
            &document.manifest,
            document.document.topic_id,
            &infos,
        )?;
        Ok(document)
    }

    /// Deletes exactly the manifest message plus the part messages it names.
    /// An unreadable/invalid manifest stops before any delete is sent; missing
    /// parts are skipped and reported while existing ones are still deleted.
    pub async fn delete_manifest(
        &self,
        peer_id: &str,
        message_id: i32,
    ) -> Result<ManifestDeleteOutcome, ManifestOperationError> {
        let op = self.ops.lock().await;
        self.ensure_connected(&op)
            .map_err(ManifestOperationError::Telegram)?;
        let client = self
            .factory
            .create(&self.config, Arc::clone(&op.session))
            .map_err(ManifestOperationError::Telegram)?;
        let document = client.read_manifest_document(peer_id, message_id).await?;
        let target_ids = manifest_delete_target_ids(&document.manifest, message_id);
        let part_ids: Vec<i32> = target_ids
            .iter()
            .copied()
            .filter(|id| *id != message_id)
            .collect();
        let infos = client.fetch_message_infos(peer_id, &part_ids).await?;
        let existing: HashSet<i32> = infos
            .iter()
            .filter_map(|(&id, info)| info.exists.then_some(id))
            .collect();
        let client_ref = &client;
        let mut outcome = delete_manifest_messages(&part_ids, &existing, |ids| async move {
            client_ref
                .delete_messages_batch(peer_id, &ids)
                .await
                .map_err(|error| error.code())
        })
        .await;
        let part_blocked = outcome
            .failed
            .iter()
            .any(|failure| failure.code != super::library::MANIFEST_DELETE_MISSING);
        outcome.total_count = target_ids.len();
        if part_blocked {
            // Never delete the manifest while a real part failure would leave
            // orphaned parts that a retry can no longer locate.
            outcome.failed.push(super::library::ManifestDeleteFailure {
                message_id,
                code: "skipped_part_failed".to_string(),
            });
            outcome.partial = !outcome.deleted_message_ids.is_empty();
            return Ok(outcome);
        }
        match client.delete_messages_batch(peer_id, &[message_id]).await {
            Ok(()) => {
                outcome.deleted_message_ids.push(message_id);
                outcome.deleted_count += 1;
            }
            Err(error) => {
                outcome.failed.push(super::library::ManifestDeleteFailure {
                    message_id,
                    code: error.code(),
                });
            }
        }
        outcome.partial =
            !outcome.deleted_message_ids.is_empty() && !outcome.failed.is_empty();
        Ok(outcome)
    }

    /// Returns the config + shared session for the long-lived transfer client
    /// only while logged in and no login flow is pending.
    pub(crate) async fn transfer_session(
        &self,
    ) -> Result<(TelegramConfig, Arc<FileSession>), TelegramError> {
        let op = self.ops.lock().await;
        self.ensure_connected(&op)?;
        Ok((self.config.clone(), Arc::clone(&op.session)))
    }

    fn ensure_connected(&self, op: &OpState<F::Client>) -> Result<(), TelegramError> {
        if !self.config.is_configured() {
            return Err(TelegramError::NotConfigured);
        }
        if op.pending.is_some() || !self.snapshot_connected() {
            return Err(TelegramError::RestartRequired);
        }
        Ok(())
    }

    async fn complete_login(
        &self,
        op: &mut OpState<F::Client>,
        basic: BasicProfile,
        fetched: Result<FetchedProfile, TelegramError>,
    ) -> Result<TelegramSignInResult, TelegramError> {
        let (effective_basic, avatar_bytes) = match fetched {
            Ok(fetched) => (fetched.basic, fetched.avatar_bytes),
            Err(err) => {
                log::warn!("[telegram] profile fetch after login failed; using basic profile: {err}");
                (basic, None)
            }
        };
        // Ensure the session carries the self marker used to recognize a
        // completed login on the next launch. Existing auth data is preserved.
        if grammers_client::session::types::PeerId::user(effective_basic.id).is_some() {
            let self_peer = grammers_client::session::types::PeerInfo::User {
                id: effective_basic.id,
                auth: None,
                bot: None,
                is_self: Some(true),
            };
            if let Err(err) = op.session.cache_peer(self_peer).await {
                log::warn!("[telegram] caching self peer failed: {err}");
            }
        }
        op.session.save_now().map_err(|err| {
            log::warn!("[telegram] session save failed after login: {err}");
            TelegramError::IoError
        })?;
        let profile = build_profile(&effective_basic, avatar_bytes.as_deref());
        if let Err(err) = self
            .paths
            .save_profile(&effective_basic, avatar_bytes.as_deref())
        {
            log::warn!("[telegram] profile cache save failed after login: {err}");
        }
        self.set_snapshot(true, Some(profile.clone()));
        op.pending = None;
        Ok(TelegramSignInResult::Connected { profile })
    }

    fn clear_local_session(&self, op: &mut OpState<F::Client>) {
        if let Err(err) = self.paths.clear_all() {
            log::warn!("[telegram] local session cleanup incomplete: {err}");
        }
        op.session = Arc::new(FileSession::fresh(self.paths.session_path()));
    }

    fn snapshot_connected(&self) -> bool {
        lock_snapshot(&self.snapshot).connected
    }

    fn set_snapshot(&self, connected: bool, profile: Option<TelegramProfile>) {
        let mut snapshot = lock_snapshot(&self.snapshot);
        snapshot.connected = connected;
        snapshot.profile = profile;
    }
}

fn lock_snapshot(snapshot: &Mutex<Snapshot>) -> MutexGuard<'_, Snapshot> {
    snapshot.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn code_request_result(flow_id: &str, info: &SentCodeInfo) -> TelegramCodeRequestResult {
    TelegramCodeRequestResult {
        flow_id: flow_id.to_string(),
        code_type: info.code_type.clone(),
        code_length: info.code_length,
        timeout_secs: info.timeout_secs,
        next_code_type: info.next_code_type.clone(),
        email_pattern: info.email_pattern.clone(),
    }
}

pub(crate) fn normalize_phone(raw: &str) -> Option<String> {
    let compact: String = raw
        .chars()
        .filter(|ch| !ch.is_whitespace() && *ch != '-')
        .collect();
    let digits = compact.strip_prefix('+')?;
    if !(MIN_PHONE_DIGITS..=MAX_PHONE_DIGITS).contains(&digits.len()) {
        return None;
    }
    if !digits.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    Some(compact)
}
