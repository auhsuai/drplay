use grammers_client::tl;

use super::common::raw_message;
use crate::telegram::client::tracks::{
    audio_page_from_messages, audio_page_from_response, build_audio_search_request,
};
use crate::telegram::types::TelegramAudioTrack;

fn document_media(
    attributes: Vec<tl::enums::DocumentAttribute>,
    size: i64,
) -> tl::enums::MessageMedia {
    tl::enums::MessageMedia::Document(tl::types::MessageMediaDocument {
        nopremium: false,
        spoiler: false,
        video: false,
        round: false,
        voice: false,
        document: Some(tl::enums::Document::Document(tl::types::Document {
            id: 1,
            access_hash: 2,
            file_reference: Vec::new(),
            date: 0,
            mime_type: "audio/mpeg".to_string(),
            size,
            thumbs: None,
            video_thumbs: None,
            dc_id: 2,
            attributes,
        })),
        alt_documents: None,
        video_cover: None,
        video_timestamp: None,
        ttl_seconds: None,
    })
}

fn audio_media(
    title: Option<&str>,
    performer: Option<&str>,
    duration: i32,
    file_name: Option<&str>,
    size: i64,
) -> tl::enums::MessageMedia {
    let mut attributes = vec![tl::enums::DocumentAttribute::Audio(
        tl::types::DocumentAttributeAudio {
            voice: false,
            duration,
            title: title.map(str::to_string),
            performer: performer.map(str::to_string),
            waveform: None,
        },
    )];
    if let Some(file_name) = file_name {
        attributes.push(tl::enums::DocumentAttribute::Filename(
            tl::types::DocumentAttributeFilename {
                file_name: file_name.to_string(),
            },
        ));
    }
    document_media(attributes, size)
}

fn messages_response(messages: Vec<tl::enums::Message>) -> tl::enums::messages::Messages {
    tl::enums::messages::Messages::Messages(tl::types::messages::Messages {
        messages,
        topics: Vec::new(),
        chats: Vec::new(),
        users: Vec::new(),
    })
}

#[test]
fn audio_search_request_uses_music_filter_and_forwarded_cursors() {
    let peer = tl::enums::InputPeer::Chat(tl::types::InputPeerChat { chat_id: 42 });
    let request = build_audio_search_request(peer.clone(), Some(900), Some(500), None);
    assert_eq!(request.peer, peer);
    assert!(request.q.is_empty());
    assert_eq!(
        request.filter,
        tl::enums::MessagesFilter::InputMessagesFilterMusic
    );
    assert_eq!(request.limit, 100);
    assert_eq!(request.offset_id, 900);
    assert_eq!(request.min_id, 500);
    assert_eq!(request.max_id, 0);
    assert_eq!(request.add_offset, 0);
    assert_eq!(request.hash, 0);
    assert!(request.from_id.is_none());

    let defaults = build_audio_search_request(peer, None, None, None);
    assert_eq!(defaults.offset_id, 0);
    assert_eq!(defaults.min_id, 0);
}

#[test]
fn audio_metadata_extracted_and_title_falls_back_to_file_name() {
    let peer = "-1001234567890";
    let full = raw_message(
        501,
        Some(audio_media(
            Some("Song"),
            Some("Artist"),
            215,
            Some("song.mp3"),
            4_200_000,
        )),
    );
    let fallback = raw_message(
        500,
        Some(audio_media(None, None, 42, Some("track.flac"), 1234)),
    );
    let empty_title = raw_message(
        499,
        Some(audio_media(Some(""), None, 1, Some("empty.mp3"), 10)),
    );
    let no_audio = raw_message(
        498,
        Some(document_media(
            vec![tl::enums::DocumentAttribute::Filename(
                tl::types::DocumentAttributeFilename {
                    file_name: "notes.pdf".to_string(),
                },
            )],
            999,
        )),
    );
    let no_media = raw_message(497, None);
    let empty_media = raw_message(496, Some(tl::enums::MessageMedia::Empty));

    let page = audio_page_from_response(
        messages_response(vec![
            full,
            fallback,
            empty_title,
            no_audio,
            no_media,
            empty_media,
        ]),
        peer,
        None,
        None,
    );
    assert_eq!(page.tracks.len(), 3);
    assert_eq!(
        page.tracks[0],
        TelegramAudioTrack {
            peer_id: peer.to_string(),
            message_id: 501,
            title: "Song".to_string(),
            performer: "Artist".to_string(),
            duration_secs: 215,
            file_name: "song.mp3".to_string(),
            file_size: 4_200_000,
            topic_id: None,
            modified_time: 0,
        }
    );
    assert_eq!(page.tracks[1].title, "track.flac");
    assert_eq!(page.tracks[1].performer, "");
    assert_eq!(page.tracks[1].duration_secs, 42);
    assert_eq!(page.tracks[1].file_name, "track.flac");
    assert_eq!(page.tracks[1].file_size, 1234);
    assert_eq!(page.tracks[2].title, "empty.mp3");
    assert_eq!(page.next_offset_id, None);
}

#[test]
fn audio_track_modified_time_prefers_edit_date_else_date() {
    let peer = "-1001234567890";
    let audio = || {
        Some(audio_media(
            Some("Song"),
            Some("Artist"),
            10,
            Some("s.mp3"),
            10,
        ))
    };
    let tl::enums::Message::Message(mut dated) = raw_message(601, audio()) else {
        unreachable!("raw_message always returns a Message");
    };
    dated.date = 1_700_000_000;
    let tl::enums::Message::Message(mut edited) = raw_message(602, audio()) else {
        unreachable!("raw_message always returns a Message");
    };
    edited.date = 1_700_000_000;
    edited.edit_date = Some(1_700_000_500);
    let page = audio_page_from_messages(
        &[
            tl::enums::Message::Message(dated),
            tl::enums::Message::Message(edited),
        ],
        peer,
        None,
        None,
    );
    assert_eq!(page.tracks.len(), 2);
    let json = serde_json::to_value(&page).unwrap();
    assert_eq!(json["tracks"][0]["modifiedTime"], 1_700_000_000_i64);
    assert_eq!(json["tracks"][1]["modifiedTime"], 1_700_000_500_i64);
    assert!(json["tracks"][0].get("modified_time").is_none());
}

#[test]
fn audio_page_next_offset_uses_raw_messages_not_filtered_tracks() {
    let peer = "-1001234567890";
    let mut raw: Vec<_> = (0..99).map(|i| raw_message(1000 - i, None)).collect();
    // Last raw message is non-audio but still drives the cursor.
    raw.push(raw_message(901, None));
    assert_eq!(raw.len(), 100);
    let page = audio_page_from_messages(&raw, peer, None, None);
    assert!(page.tracks.is_empty());
    assert_eq!(page.next_offset_id, Some(901));

    let short: Vec<_> = (0..99).map(|i| raw_message(1000 - i, None)).collect();
    assert_eq!(
        audio_page_from_messages(&short, peer, None, None).next_offset_id,
        None
    );

    // Never return a cursor that could fetch messages older than min_id.
    assert_eq!(
        audio_page_from_messages(&raw, peer, Some(1500), None).next_offset_id,
        None
    );

    let mut with_last_audio = (1..100)
        .map(|i| raw_message(1000 - i, None))
        .collect::<Vec<_>>();
    with_last_audio.push(raw_message(
        100,
        Some(audio_media(Some("Last"), Some("A"), 5, Some("last.mp3"), 1)),
    ));
    assert_eq!(with_last_audio.len(), 100);
    let page = audio_page_from_messages(&with_last_audio, peer, None, None);
    assert_eq!(page.tracks.len(), 1);
    assert_eq!(page.tracks[0].message_id, 100);
    assert_eq!(page.next_offset_id, Some(100));
}

#[test]
fn incremental_min_id_excludes_older_messages_defensively() {
    let peer = "-1001234567890";
    let raw = vec![
        raw_message(
            600,
            Some(audio_media(Some("New"), None, 10, Some("new.mp3"), 10)),
        ),
        raw_message(
            500,
            Some(audio_media(Some("Old"), None, 10, Some("old.mp3"), 10)),
        ),
    ];
    let page = audio_page_from_messages(&raw, peer, Some(550), None);
    assert_eq!(page.tracks.len(), 1);
    assert_eq!(page.tracks[0].message_id, 600);
}

#[test]
fn audio_page_handles_all_message_response_variants() {
    let peer = "-1001234567890";
    let track = raw_message(
        10,
        Some(audio_media(Some("Song"), Some("A"), 5, Some("s.mp3"), 99)),
    );
    let slice = tl::enums::messages::Messages::Slice(tl::types::messages::MessagesSlice {
        inexact: false,
        count: 1,
        next_rate: None,
        offset_id_offset: None,
        search_flood: None,
        messages: vec![track.clone()],
        topics: Vec::new(),
        chats: Vec::new(),
        users: Vec::new(),
    });
    let channel_messages =
        tl::enums::messages::Messages::ChannelMessages(tl::types::messages::ChannelMessages {
            inexact: false,
            pts: 1,
            count: 1,
            offset_id_offset: None,
            messages: vec![track.clone()],
            topics: Vec::new(),
            chats: Vec::new(),
            users: Vec::new(),
        });
    let not_modified =
        tl::enums::messages::Messages::NotModified(tl::types::messages::MessagesNotModified {
            count: 1,
        });
    for response in [slice, channel_messages] {
        let page = audio_page_from_response(response, peer, None, None);
        assert_eq!(page.tracks.len(), 1);
        assert_eq!(page.tracks[0].message_id, 10);
    }
    let page = audio_page_from_response(not_modified, peer, None, None);
    assert!(page.tracks.is_empty());
    assert_eq!(page.next_offset_id, None);
}

#[test]
fn audio_search_request_threads_topic_id_with_general_topic_as_one() {
    let peer = tl::enums::InputPeer::Chat(tl::types::InputPeerChat { chat_id: 42 });
    let general = build_audio_search_request(peer.clone(), None, None, Some(1));
    assert_eq!(general.top_msg_id, Some(1));
    let tet = build_audio_search_request(peer.clone(), None, None, Some(77));
    assert_eq!(tet.top_msg_id, Some(77));
    let flat = build_audio_search_request(peer, None, None, None);
    assert_eq!(flat.top_msg_id, None);
}

#[test]
fn audio_page_attaches_requested_topic_id_and_keeps_raw_message_cursor() {
    let peer = "-1001111111111";
    let raw = vec![raw_message(
        501,
        Some(audio_media(Some("T"), Some("A"), 10, Some("t.mp3"), 10)),
    )];
    let page = audio_page_from_messages(&raw, peer, None, Some(1));
    assert_eq!(page.tracks.len(), 1);
    assert_eq!(page.tracks[0].topic_id, Some(1));

    let mut many: Vec<_> = (0..99).map(|i| raw_message(1000 - i, None)).collect();
    many.push(raw_message(901, None));
    let page = audio_page_from_messages(&many, peer, None, Some(2));
    assert!(page.tracks.is_empty());
    assert_eq!(page.next_offset_id, Some(901));
}
