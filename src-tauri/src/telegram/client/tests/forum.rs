use grammers_client::session::types::PeerId;
use grammers_client::tl;

use super::common::raw_message_at;
use crate::telegram::client::forum::{
    build_forum_topics_request, chat_is_forum, collect_forum_topics,
    forum_topics_page_from_response, ForumTopicsOffset, ForumTopicsPage,
};
use crate::telegram::client::{parse_peer_id, FORUM_TOPICS_MAX_PAGES, FORUM_TOPICS_PAGE_LIMIT};
use crate::telegram::error::TelegramError;
use crate::telegram::types::TelegramForumTopic;

fn raw_channel(forum: bool) -> tl::types::Channel {
    tl::types::Channel {
        creator: false,
        left: false,
        broadcast: false,
        verified: false,
        megagroup: true,
        restricted: false,
        signatures: false,
        min: false,
        scam: false,
        has_link: false,
        has_geo: false,
        slowmode_enabled: false,
        call_active: false,
        call_not_empty: false,
        fake: false,
        gigagroup: false,
        noforwards: false,
        join_to_send: false,
        join_request: false,
        forum,
        stories_hidden: false,
        stories_hidden_min: false,
        stories_unavailable: false,
        signature_profiles: false,
        autotranslation: false,
        broadcast_messages_allowed: false,
        monoforum: false,
        forum_tabs: false,
        in_news: false,
        forum_sidebar: false,
        id: 1111111111,
        access_hash: Some(123),
        title: "Tiệm Nhạc Nhỏ DSD".to_string(),
        username: None,
        photo: tl::enums::ChatPhoto::Empty,
        date: 0,
        restriction_reason: None,
        admin_rights: None,
        banned_rights: None,
        default_banned_rights: None,
        participants_count: None,
        usernames: None,
        stories_max_id: None,
        color: None,
        profile_color: None,
        emoji_status: None,
        level: None,
        subscription_until_date: None,
        bot_verification_icon: None,
        send_paid_messages_stars: None,
        linked_monoforum_id: None,
        linked_community_id: None,
        pinned_msg_id: None,
    }
}

fn raw_forum_topic(
    id: i32,
    title: &str,
    date: i32,
    top_message: i32,
    icon: (i32, Option<i64>),
    closed: bool,
    hidden: bool,
) -> tl::enums::ForumTopic {
    let (icon_color, icon_emoji_id) = icon;
    tl::enums::ForumTopic::Topic(tl::types::ForumTopic {
        my: false,
        closed,
        pinned: false,
        short: false,
        hidden,
        title_missing: false,
        id,
        date,
        peer: tl::enums::Peer::Channel(tl::types::PeerChannel { channel_id: 42 }),
        title: title.to_string(),
        icon_color,
        icon_emoji_id,
        top_message,
        read_inbox_max_id: 0,
        read_outbox_max_id: 0,
        unread_count: 0,
        unread_mentions_count: 0,
        unread_reactions_count: 0,
        unread_poll_votes_count: 0,
        from_id: tl::enums::Peer::Channel(tl::types::PeerChannel { channel_id: 42 }),
        notify_settings: tl::enums::PeerNotifySettings::Settings(
            tl::types::PeerNotifySettings {
                show_previews: None,
                silent: None,
                mute_until: None,
                ios_sound: None,
                android_sound: None,
                other_sound: None,
                stories_muted: None,
                stories_hide_sender: None,
                stories_ios_sound: None,
                stories_android_sound: None,
                stories_other_sound: None,
            },
        ),
        draft: None,
    })
}

fn forum_topics_response(
    order_by_create_date: bool,
    count: i32,
    topics: Vec<tl::enums::ForumTopic>,
    messages: Vec<tl::enums::Message>,
) -> tl::enums::messages::ForumTopics {
    tl::enums::messages::ForumTopics::Topics(tl::types::messages::ForumTopics {
        order_by_create_date,
        count,
        topics,
        messages,
        chats: Vec::new(),
        users: Vec::new(),
        pts: 0,
    })
}

#[test]
fn peer_id_roundtrips_as_decimal_string() {
    for peer in [
        PeerId::channel(1234567890).unwrap(),
        PeerId::chat(42).unwrap(),
    ] {
        let raw = peer.bot_api_dialog_id().unwrap().to_string();
        assert_eq!(parse_peer_id(&raw), Some(peer));
    }
    assert_eq!(parse_peer_id("not-a-number"), None);
    assert_eq!(parse_peer_id("0"), None);
    assert_eq!(parse_peer_id("99999999999999999999999"), None);
}

#[test]
fn forum_flag_is_collected_from_channel_chat() {
    let forum_channel = tl::enums::Chat::Channel(raw_channel(true));
    assert!(chat_is_forum(&forum_channel));
    let plain_channel = tl::enums::Chat::Channel(raw_channel(false));
    assert!(!chat_is_forum(&plain_channel));
}

#[test]
fn forum_topics_request_uses_offset_cursor_and_limit() {
    let peer = tl::enums::InputPeer::Chat(tl::types::InputPeerChat { chat_id: 42 });
    let offset = ForumTopicsOffset {
        date: 1_700_000_000,
        id: 900,
        topic: 77,
    };
    let request = build_forum_topics_request(peer.clone(), offset, FORUM_TOPICS_PAGE_LIMIT);
    assert_eq!(request.peer, peer);
    assert!(request.q.is_none());
    assert_eq!(request.offset_date, 1_700_000_000);
    assert_eq!(request.offset_id, 900);
    assert_eq!(request.offset_topic, 77);
    assert_eq!(request.limit, 100);

    let initial =
        build_forum_topics_request(peer, ForumTopicsOffset::default(), FORUM_TOPICS_PAGE_LIMIT);
    assert_eq!(initial.offset_date, 0);
    assert_eq!(initial.offset_id, 0);
    assert_eq!(initial.offset_topic, 0);
}

#[test]
fn forum_topics_page_maps_fields_skips_deleted_and_computes_next_offset() {
    let topics = vec![
        raw_forum_topic(1, "General", 1000, 100, (7322096, None), false, false),
        tl::enums::ForumTopic::Deleted(tl::types::ForumTopicDeleted { id: 9 }),
        raw_forum_topic(
            2,
            "NHẠC TẾT",
            1200,
            200,
            (16766590, Some(5_343_456_789_012_345_678)),
            true,
            true,
        ),
    ];
    let messages = vec![raw_message_at(200, 1500)];
    let page =
        forum_topics_page_from_response(forum_topics_response(false, 5, topics, messages));
    assert_eq!(page.raw_topic_count, 3);
    assert_eq!(page.total_count, 5);
    assert_eq!(
        page.topics,
        vec![
            TelegramForumTopic {
                id: 1,
                title: "General".to_string(),
                icon_color: 7322096,
                icon_emoji_id: None,
                closed: false,
                hidden: false,
            },
            TelegramForumTopic {
                id: 2,
                title: "NHẠC TẾT".to_string(),
                icon_color: 16766590,
                icon_emoji_id: Some("5343456789012345678".to_string()),
                closed: true,
                hidden: true,
            },
        ]
    );
    // Ordered by last message date: max(topic.date, top_message.date).
    assert_eq!(
        page.next_offset,
        Some(ForumTopicsOffset {
            date: 1500,
            id: 200,
            topic: 2,
        })
    );

    let topics = vec![raw_forum_topic(
        2,
        "NHẠC TẾT",
        1200,
        200,
        (1, None),
        false,
        false,
    )];
    let messages = vec![raw_message_at(200, 1500)];
    let page =
        forum_topics_page_from_response(forum_topics_response(true, 1, topics, messages));
    assert_eq!(
        page.next_offset,
        Some(ForumTopicsOffset {
            date: 1200,
            id: 200,
            topic: 2,
        })
    );

    let page = forum_topics_page_from_response(forum_topics_response(
        false,
        0,
        Vec::new(),
        Vec::new(),
    ));
    assert!(page.topics.is_empty());
    assert_eq!(page.next_offset, None);
}

fn test_forum_topic(id: i32) -> TelegramForumTopic {
    TelegramForumTopic {
        id,
        title: format!("Topic {id}"),
        icon_color: 0,
        icon_emoji_id: None,
        closed: false,
        hidden: false,
    }
}

fn test_forum_topics_page(
    ids: &[i32],
    next_offset: Option<ForumTopicsOffset>,
    total_count: i32,
) -> ForumTopicsPage {
    ForumTopicsPage {
        topics: ids.iter().copied().map(test_forum_topic).collect(),
        raw_topic_count: ids.len(),
        total_count,
        next_offset,
    }
}

#[tokio::test]
async fn collect_forum_topics_paginates_multiple_pages_and_dedupes() {
    let page1_offset = ForumTopicsOffset {
        date: 100,
        id: 20,
        topic: 2,
    };
    let page2_offset = ForumTopicsOffset {
        date: 200,
        id: 30,
        topic: 3,
    };
    let mut calls = Vec::new();
    let result = collect_forum_topics(|offset| {
        calls.push(offset);
        async move {
            if offset == ForumTopicsOffset::default() {
                Ok(test_forum_topics_page(&[1, 2], Some(page1_offset), 3))
            } else if offset == page1_offset {
                Ok(test_forum_topics_page(&[3, 3], Some(page2_offset), 3))
            } else {
                Err(TelegramError::ServerError)
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(calls, vec![ForumTopicsOffset::default(), page1_offset]);
    assert_eq!(
        result.iter().map(|topic| topic.id).collect::<Vec<_>>(),
        vec![1, 2, 3]
    );
}

#[tokio::test]
async fn collect_forum_topics_stops_on_error_and_no_progress() {
    let mut flood_calls = 0;
    let err = collect_forum_topics(|_| {
        flood_calls += 1;
        async {
            Err(TelegramError::FloodWait {
                retry_after_secs: 17,
            })
        }
    })
    .await
    .unwrap_err();
    assert_eq!(
        err,
        TelegramError::FloodWait {
            retry_after_secs: 17
        }
    );
    assert_eq!(flood_calls, 1);

    let repeated = ForumTopicsOffset {
        date: 1,
        id: 5,
        topic: 5,
    };
    let mut repeated_calls = 0;
    let result = collect_forum_topics(|_| {
        repeated_calls += 1;
        async move { Ok(test_forum_topics_page(&[5], Some(repeated), 10)) }
    })
    .await
    .unwrap();
    assert_eq!(repeated_calls, 2);
    assert_eq!(
        result.iter().map(|topic| topic.id).collect::<Vec<_>>(),
        vec![5]
    );
}

#[tokio::test]
async fn collect_forum_topics_is_bounded_by_page_cap() {
    let mut calls: usize = 0;
    let result = collect_forum_topics(|_offset| {
        calls += 1;
        let id = calls as i32;
        async move {
            let next = ForumTopicsOffset {
                date: 1,
                id: id + 1,
                topic: id + 1,
            };
            Ok(test_forum_topics_page(&[id], Some(next), 100_000))
        }
    })
    .await
    .unwrap();
    assert_eq!(calls, FORUM_TOPICS_MAX_PAGES);
    assert_eq!(result.len(), FORUM_TOPICS_MAX_PAGES);
}
