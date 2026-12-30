use grammers_client::tl;

use super::common::raw_message;
use crate::telegram::client::manifests::{
    build_document_search_request, manifest_candidate_from_message,
    part_message_info_from_message,
};
use crate::telegram::client::tracks::audio_page_from_messages;

fn document_media(
    file_name: &str,
    mime_type: &str,
    size: i64,
    attributes: Vec<tl::enums::DocumentAttribute>,
) -> tl::enums::MessageMedia {
    let mut attrs = attributes;
    if !file_name.is_empty() {
        attrs.push(tl::enums::DocumentAttribute::Filename(
            tl::types::DocumentAttributeFilename {
                file_name: file_name.to_string(),
            },
        ));
    }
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
            mime_type: mime_type.to_string(),
            size,
            thumbs: None,
            video_thumbs: None,
            dc_id: 2,
            attributes: attrs,
        })),
        alt_documents: None,
        video_cover: None,
        video_timestamp: None,
        ttl_seconds: None,
    })
}

fn with_reply_topic(mut message: tl::enums::Message, topic_id: i32) -> tl::enums::Message {
    let tl::enums::Message::Message(inner) = &mut message else {
        unreachable!();
    };
    inner.reply_to = Some(tl::enums::MessageReplyHeader::Header(
        tl::types::MessageReplyHeader {
            reply_to_scheduled: false,
            forum_topic: true,
            quote: false,
            reply_to_ephemeral: false,
            reply_to_msg_id: Some(topic_id),
            reply_to_peer_id: None,
            reply_from: None,
            reply_media: None,
            reply_to_top_id: None,
            quote_text: None,
            quote_entities: None,
            quote_offset: None,
            todo_item_id: None,
            poll_option: None,
            quote_rich: None,
        },
    ));
    message
}

#[test]
fn document_search_request_uses_document_filter_and_cursors() {
    let peer = tl::enums::InputPeer::Chat(tl::types::InputPeerChat { chat_id: 42 });
    let request = build_document_search_request(peer.clone(), Some(900), Some(500), Some(7));
    assert_eq!(request.peer, peer);
    assert!(request.q.is_empty());
    assert_eq!(
        request.filter,
        tl::enums::MessagesFilter::InputMessagesFilterDocument
    );
    assert_eq!(request.limit, 100);
    assert_eq!(request.offset_id, 900);
    assert_eq!(request.min_id, 500);
    assert_eq!(request.top_msg_id, Some(7));
    assert_eq!(request.max_id, 0);

    let defaults = build_document_search_request(peer, None, None, None);
    assert_eq!(defaults.offset_id, 0);
    assert_eq!(defaults.min_id, 0);
}

#[test]
fn manifest_candidates_are_detected_by_name_or_json_mime() {
    let by_name = raw_message(
        20,
        Some(document_media(
            "movie.mkv.drplay-manifest.json",
            "application/octet-stream",
            512,
            Vec::new(),
        )),
    );
    let meta = manifest_candidate_from_message(&by_name, "-1001", Some(7)).unwrap();
    assert_eq!(meta.message_id, 20);
    assert_eq!(meta.file_name, "movie.mkv.drplay-manifest.json");
    assert_eq!(meta.size, 512);
    assert_eq!(meta.topic_id, Some(7));
    assert_eq!(meta.peer_id, "-1001");

    let by_mime = raw_message(
        21,
        Some(document_media("copy.json", "application/json", 128, Vec::new())),
    );
    assert!(manifest_candidate_from_message(&by_mime, "-1001", None).is_some());

    let plain = raw_message(
        22,
        Some(document_media("movie.mkv", "video/x-matroska", 4096, Vec::new())),
    );
    assert!(manifest_candidate_from_message(&plain, "-1001", None).is_none());
    assert!(manifest_candidate_from_message(
        &tl::enums::Message::Empty(tl::types::MessageEmpty {
            id: 23,
            peer_id: None,
        }),
        "-1001",
        None
    )
    .is_none());
}

#[test]
fn part_message_info_extracts_document_shape_and_topic() {
    let document = with_reply_topic(
        raw_message(
            30,
            Some(document_media(
                "movie.mkv.001",
                "video/x-matroska",
                1024,
                Vec::new(),
            )),
        ),
        7,
    );
    let info = part_message_info_from_message(30, Some(&document));
    assert!(info.exists);
    assert!(info.is_document);
    assert_eq!(info.size, 1024);
    assert_eq!(info.file_name.as_deref(), Some("movie.mkv.001"));
    assert_eq!(info.topic_id, Some(7));
    assert!(!info.lookup_failed);

    let missing = part_message_info_from_message(31, None);
    assert!(!missing.exists);
    assert!(!missing.is_document);

    let non_document = raw_message(32, None);
    let info = part_message_info_from_message(32, Some(&non_document));
    assert!(info.exists);
    assert!(!info.is_document);
    assert_eq!(info.size, 0);
}

#[test]
fn audio_page_hides_split_part_file_names() {
    let audio_attr = || {
        vec![tl::enums::DocumentAttribute::Audio(
            tl::types::DocumentAttributeAudio {
                voice: false,
                duration: 10,
                title: Some("Song".to_string()),
                performer: None,
                waveform: None,
            },
        )]
    };
    let part = raw_message(
        40,
        Some(document_media(
            "movie.mkv.001",
            "audio/mpeg",
            100,
            audio_attr(),
        )),
    );
    let normal = raw_message(
        41,
        Some(document_media(
            "song.mp3",
            "audio/mpeg",
            100,
            audio_attr(),
        )),
    );
    let page = audio_page_from_messages(&[part, normal], "-1001", None, None);
    assert_eq!(
        page.tracks
            .iter()
            .map(|track| track.message_id)
            .collect::<Vec<_>>(),
        vec![41]
    );
}
