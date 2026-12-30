use grammers_client::tl;

use super::common::raw_message;
use crate::telegram::client::tracks::{
    audio_page_from_messages, audio_page_from_response, build_audio_search_request,
    document_media_tracks_from_messages, is_video_media,
};
use crate::telegram::types::TelegramAudioTrack;

fn document_media_with_mime(
    mime_type: &str,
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
            mime_type: mime_type.to_string(),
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

fn document_media(
    attributes: Vec<tl::enums::DocumentAttribute>,
    size: i64,
) -> tl::enums::MessageMedia {
    document_media_with_mime("audio/mpeg", attributes, size)
}

fn filename_attr(file_name: &str) -> tl::enums::DocumentAttribute {
    tl::enums::DocumentAttribute::Filename(tl::types::DocumentAttributeFilename {
        file_name: file_name.to_string(),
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
            mime_type: None,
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

#[test]
fn document_pass_indexes_legacy_video_documents_and_plain_audio() {
    let peer = "-1001234567890";
    // Old upload: only Filename attribute, MIME video/x-matroska.
    let stored_mkv = raw_message(
        701,
        Some(document_media_with_mime(
            "video/x-matroska",
            vec![filename_attr("One Piece_0001_HD.mkv")],
            310_000_000,
        )),
    );
    // Plain audio document without Audio attribute.
    let plain_audio = raw_message(
        702,
        Some(document_media_with_mime(
            "audio/mpeg",
            vec![filename_attr("voice.mp3")],
            2048,
        )),
    );
    let tracks = document_media_tracks_from_messages(
        &[stored_mkv, plain_audio],
        peer,
        None,
        Some(7),
    );
    assert_eq!(tracks.len(), 2);
    assert_eq!(tracks[0].message_id, 701);
    assert_eq!(tracks[0].file_name, "One Piece_0001_HD.mkv");
    assert_eq!(tracks[0].title, "One Piece_0001_HD.mkv");
    assert_eq!(tracks[0].file_size, 310_000_000);
    assert_eq!(tracks[0].topic_id, Some(7));
    assert_eq!(tracks[0].mime_type.as_deref(), Some("video/x-matroska"));
    assert_eq!(tracks[1].message_id, 702);
    assert_eq!(tracks[1].file_name, "voice.mp3");
    assert_eq!(tracks[1].mime_type.as_deref(), Some("audio/mpeg"));
}

#[test]
fn document_pass_reads_video_and_audio_attributes() {
    let peer = "-1001";
    let video = raw_message(
        710,
        Some(document_media_with_mime(
            "application/octet-stream",
            vec![
                filename_attr("clip.bin"),
                tl::enums::DocumentAttribute::Video(tl::types::DocumentAttributeVideo {
                    round_message: false,
                    supports_streaming: true,
                    nosound: false,
                    duration: 125.0,
                    w: 1920,
                    h: 1080,
                    preload_prefix_size: None,
                    video_start_ts: None,
                    video_codec: None,
                }),
            ],
            1000,
        )),
    );
    let audio = raw_message(
        711,
        Some(document_media_with_mime(
            "application/octet-stream",
            vec![
                filename_attr("song.bin"),
                tl::enums::DocumentAttribute::Audio(tl::types::DocumentAttributeAudio {
                    voice: false,
                    duration: 90,
                    title: Some("Song Title".to_string()),
                    performer: Some("Artist".to_string()),
                    waveform: None,
                }),
            ],
            500,
        )),
    );
    let tracks = document_media_tracks_from_messages(&[video, audio], peer, None, None);
    assert_eq!(tracks.len(), 2);
    assert_eq!(tracks[0].duration_secs, 125);
    assert_eq!(tracks[0].file_name, "clip.bin");
    assert_eq!(tracks[1].title, "Song Title");
    assert_eq!(tracks[1].performer, "Artist");
    assert_eq!(tracks[1].duration_secs, 90);
}

#[test]
fn document_pass_skips_manifest_json_split_parts_and_non_media() {
    let peer = "-1001";
    let manifest_octet = raw_message(
        720,
        Some(document_media_with_mime(
            "application/octet-stream",
            vec![filename_attr("movie.mkv.drplay-manifest.json")],
            256,
        )),
    );
    let manifest_json = raw_message(
        721,
        Some(document_media_with_mime(
            "application/json",
            vec![filename_attr("movie.mkv.drplay-manifest.json")],
            256,
        )),
    );
    let part = raw_message(
        722,
        Some(document_media_with_mime(
            "video/x-matroska",
            vec![filename_attr("movie.mkv.001")],
            1000,
        )),
    );
    let pdf = raw_message(
        723,
        Some(document_media_with_mime(
            "application/pdf",
            vec![filename_attr("notes.pdf")],
            1000,
        )),
    );
    let mut mkv_with_audio_attr = audio_media(
        Some("Song"),
        Some("Artist"),
        10,
        Some("song.mp3"),
        10,
    );
    let tl::enums::MessageMedia::Document(media) = &mut mkv_with_audio_attr else {
        unreachable!();
    };
    let tl::enums::Document::Document(doc) = media.document.as_mut().unwrap() else {
        unreachable!();
    };
    doc.mime_type = "audio/mpeg".to_string();
    let audio_doc = raw_message(724, Some(mkv_with_audio_attr));

    let tracks = document_media_tracks_from_messages(
        &[manifest_octet, manifest_json, part, pdf, audio_doc],
        peer,
        None,
        None,
    );
    assert_eq!(tracks.len(), 1);
    assert_eq!(tracks[0].message_id, 724);
    assert_eq!(tracks[0].title, "Song");

    // Same message through the music pass yields identical metadata for upsert dedupe.
    let audio_only = raw_message(
        724,
        Some(audio_media(
            Some("Song"),
            Some("Artist"),
            10,
            Some("song.mp3"),
            10,
        )),
    );
    let music_page = audio_page_from_messages(&[audio_only], peer, None, None);
    assert_eq!(music_page.tracks.len(), 1);
    assert_eq!(music_page.tracks[0].message_id, tracks[0].message_id);
    assert_eq!(music_page.tracks[0].title, tracks[0].title);
    assert_eq!(music_page.tracks[0].file_name, tracks[0].file_name);
}

#[test]
fn video_media_allowlist_covers_uploaded_containers() {
    assert!(is_video_media("One Piece_0001.mkv", "application/octet-stream"));
    assert!(is_video_media("movie.MP4", "video/mp4"));
    assert!(is_video_media("clip.ts", "application/octet-stream"));
    assert!(is_video_media("clip.avi", "application/octet-stream"));
    assert!(is_video_media("song.mp3", "video/mp4"));
    assert!(!is_video_media("song.mp3", "audio/mpeg"));
    assert!(!is_video_media("notes.pdf", "application/pdf"));
}
