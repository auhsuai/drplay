use grammers_client::tl;

use crate::telegram::types::{TelegramAudioPage, TelegramAudioTrack};
use super::AUDIO_PAGE_LIMIT;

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
    })
}
