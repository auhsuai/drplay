use grammers_client::tl;

use crate::telegram::library::{is_manifest_candidate, is_telegram_part_file_name};
use crate::telegram::types::{TelegramAudioPage, TelegramAudioTrack};
use super::AUDIO_PAGE_LIMIT;

/// Mirrors the frontend playable video extension allowlist (audioQuery.ts).
pub(crate) const VIDEO_DOCUMENT_EXTENSIONS: &[&str] = &[
    "mkv", "mp4", "webm", "m4v", "mov", "avi", "wmv", "flv", "mpeg", "mpg", "ogv", "3gp", "vob",
    "asf", "ts",
];

/// Mirrors the frontend playable audio extension allowlist (audioQuery.ts).
pub(crate) const AUDIO_DOCUMENT_EXTENSIONS: &[&str] = &[
    "mp3", "flac", "wav", "ogg", "m4a", "aac", "opus", "wma", "aif", "aiff", "oga", "m4b", "ape",
    "wv", "tak", "dsf", "dff",
];

fn lower_extension(name: &str) -> Option<String> {
    let trimmed = name.trim();
    let (_, ext) = trimmed.rsplit_once('.')?;
    if ext.is_empty() {
        return None;
    }
    Some(ext.to_ascii_lowercase())
}

pub(crate) fn is_playable_video_file_name(name: &str) -> bool {
    lower_extension(name).is_some_and(|ext| VIDEO_DOCUMENT_EXTENSIONS.contains(&ext.as_str()))
}

fn is_playable_audio_file_name(name: &str) -> bool {
    lower_extension(name).is_some_and(|ext| AUDIO_DOCUMENT_EXTENSIONS.contains(&ext.as_str()))
}

fn mime_base(mime_type: &str) -> String {
    mime_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase()
}

fn mime_is_video(mime_type: &str) -> bool {
    mime_base(mime_type).starts_with("video/")
}

fn mime_is_audio(mime_type: &str) -> bool {
    mime_base(mime_type).starts_with("audio/")
}

/// True when an upload should carry DocumentAttributeVideo: playable video
/// extension or a video/* MIME reported by the source.
pub(crate) fn is_video_media(file_name: &str, mime_type: &str) -> bool {
    is_playable_video_file_name(file_name) || mime_is_video(mime_type)
}

pub(crate) fn build_audio_search_request(
    peer: tl::enums::InputPeer,
    offset_id: Option<i32>,
    min_id: Option<i32>,
    topic_id: Option<i32>,
) -> tl::functions::messages::Search {
    tl::functions::messages::Search {
        peer,
        q: String::new(),
        from_id: None,
        saved_peer_id: None,
        saved_reaction: None,
        top_msg_id: topic_id,
        filter: tl::enums::MessagesFilter::InputMessagesFilterMusic,
        min_date: 0,
        max_date: 0,
        offset_id: offset_id.unwrap_or(0),
        add_offset: 0,
        limit: AUDIO_PAGE_LIMIT,
        max_id: 0,
        min_id: min_id.unwrap_or(0),
        hash: 0,
    }
}

pub(crate) fn audio_page_from_response(
    response: tl::enums::messages::Messages,
    peer_id: &str,
    min_id: Option<i32>,
    topic_id: Option<i32>,
) -> TelegramAudioPage {
    let raw = match response {
        tl::enums::messages::Messages::Messages(m) => m.messages,
        tl::enums::messages::Messages::Slice(m) => m.messages,
        tl::enums::messages::Messages::ChannelMessages(m) => m.messages,
        tl::enums::messages::Messages::NotModified(_) => Vec::new(),
    };
    audio_page_from_messages(&raw, peer_id, min_id, topic_id)
}

pub(crate) fn audio_page_from_messages(
    raw: &[tl::enums::Message],
    peer_id: &str,
    min_id: Option<i32>,
    topic_id: Option<i32>,
) -> TelegramAudioPage {
    let tracks = raw
        .iter()
        .filter_map(|message| extract_audio_track(message, peer_id, min_id, topic_id))
        .collect();
    // Next cursor is based on every raw message returned, not just audio ones.
    let next_offset_id = if raw.len() == AUDIO_PAGE_LIMIT as usize {
        let last_id = raw[raw.len() - 1].id();
        if last_id > min_id.unwrap_or(0) {
            Some(last_id)
        } else {
            None
        }
    } else {
        None
    };
    TelegramAudioPage {
        tracks,
        next_offset_id,
    }
}

fn extract_audio_track(
    message: &tl::enums::Message,
    peer_id: &str,
    min_id: Option<i32>,
    topic_id: Option<i32>,
) -> Option<TelegramAudioTrack> {
    let tl::enums::Message::Message(message) = message else {
        return None;
    };
    if min_id.is_some_and(|min_id| message.id <= min_id) {
        return None;
    }
    let Some(tl::enums::MessageMedia::Document(media)) = message.media.as_ref() else {
        return None;
    };
    let Some(tl::enums::Document::Document(document)) = media.document.as_ref() else {
        return None;
    };
    let mut audio = None;
    let mut file_name = String::new();
    for attribute in &document.attributes {
        match attribute {
            tl::enums::DocumentAttribute::Audio(value) => audio = Some(value),
            tl::enums::DocumentAttribute::Filename(value) if file_name.is_empty() => {
                file_name = value.file_name.clone();
            }
            _ => {}
        }
    }
    let audio = audio?;
    // Split-copy part documents (`<original>.001`, ...) stay in Telegram but
    // never surface as standalone tracks.
    if is_telegram_part_file_name(&file_name) {
        return None;
    }
    let audio_title = audio.title.as_deref().unwrap_or_default().trim();
    let title = if audio_title.is_empty() {
        file_name.trim().to_string()
    } else {
        audio_title.to_string()
    };
    Some(TelegramAudioTrack {
        peer_id: peer_id.to_string(),
        message_id: message.id,
        title,
        performer: audio.performer.clone().unwrap_or_default(),
        duration_secs: u32::try_from(audio.duration).unwrap_or(0),
        file_name,
        file_size: u64::try_from(document.size).unwrap_or(0),
        topic_id,
        modified_time: i64::from(message.edit_date.unwrap_or(message.date)),
        mime_type: None,
    })
}

/// Extracts media documents (video documents and audio sent as plain
/// documents) from the `InputMessagesFilterDocument` pass. Files uploaded
/// before DocumentAttributeVideo existed only carry Filename + MIME, so the
/// extension allowlist is the primary discriminator; manifest JSON and split
/// parts are skipped here because they have their own lanes.
pub(crate) fn document_media_tracks_from_messages(
    raw: &[tl::enums::Message],
    peer_id: &str,
    min_id: Option<i32>,
    topic_id: Option<i32>,
) -> Vec<TelegramAudioTrack> {
    raw.iter()
        .filter_map(|message| extract_document_media_track(message, peer_id, min_id, topic_id))
        .collect()
}

fn extract_document_media_track(
    message: &tl::enums::Message,
    peer_id: &str,
    min_id: Option<i32>,
    topic_id: Option<i32>,
) -> Option<TelegramAudioTrack> {
    let tl::enums::Message::Message(message) = message else {
        return None;
    };
    if min_id.is_some_and(|min_id| message.id <= min_id) {
        return None;
    }
    let Some(tl::enums::MessageMedia::Document(media)) = message.media.as_ref() else {
        return None;
    };
    let Some(tl::enums::Document::Document(document)) = media.document.as_ref() else {
        return None;
    };
    let mut audio = None;
    let mut video = None;
    let mut file_name = String::new();
    for attribute in &document.attributes {
        match attribute {
            tl::enums::DocumentAttribute::Audio(value) if audio.is_none() => audio = Some(value),
            tl::enums::DocumentAttribute::Video(value) if video.is_none() => video = Some(value),
            tl::enums::DocumentAttribute::Filename(value) if file_name.is_empty() => {
                file_name = value.file_name.clone();
            }
            _ => {}
        }
    }
    if is_manifest_candidate(&file_name, &document.mime_type)
        || is_telegram_part_file_name(&file_name)
    {
        return None;
    }
    let has_media_attr = audio.is_some() || video.is_some();
    let has_media_extension =
        is_playable_video_file_name(&file_name) || is_playable_audio_file_name(&file_name);
    let has_media_mime = mime_is_video(&document.mime_type) || mime_is_audio(&document.mime_type);
    if !(has_media_attr || has_media_extension || has_media_mime) {
        return None;
    }

    let trimmed_name = file_name.trim().to_string();
    let (title, performer, duration_secs) = if let Some(audio) = audio {
        let audio_title = audio.title.as_deref().unwrap_or_default().trim();
        let title = if audio_title.is_empty() {
            trimmed_name.clone()
        } else {
            audio_title.to_string()
        };
        (
            title,
            audio.performer.clone().unwrap_or_default(),
            u32::try_from(audio.duration.max(0)).unwrap_or(0),
        )
    } else if let Some(video) = video {
        let title = if trimmed_name.is_empty() {
            format!("video_{}", message.id)
        } else {
            trimmed_name.clone()
        };
        (
            title,
            String::new(),
            u32::try_from(video.duration.max(0.0) as i32).unwrap_or(0),
        )
    } else {
        let title = if trimmed_name.is_empty() {
            format!("media_{}", message.id)
        } else {
            trimmed_name.clone()
        };
        (title, String::new(), 0)
    };
    let mime_type = document.mime_type.trim();
    Some(TelegramAudioTrack {
        peer_id: peer_id.to_string(),
        message_id: message.id,
        title,
        performer,
        duration_secs,
        file_name,
        file_size: u64::try_from(document.size).unwrap_or(0),
        topic_id,
        modified_time: i64::from(message.edit_date.unwrap_or(message.date)),
        mime_type: (!mime_type.is_empty()).then(|| mime_type.to_string()),
    })
}
