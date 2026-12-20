use std::collections::HashSet;
use std::future::Future;

use grammers_client::peer::Peer;
use grammers_client::tl;

use crate::telegram::error::TelegramError;
use crate::telegram::types::TelegramForumTopic;
use super::FORUM_TOPICS_MAX_PAGES;

pub(super) fn peer_is_forum(peer: &Peer) -> bool {
    match peer {
        Peer::Group(group) => chat_is_forum(&group.raw),
        Peer::Channel(channel) => channel.raw.forum,
        Peer::User(_) | Peer::Community(_) => false,
    }
}

pub(super) fn chat_is_forum(chat: &tl::enums::Chat) -> bool {
    match chat {
        tl::enums::Chat::Channel(channel) => channel.forum,
        _ => false,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) struct ForumTopicsOffset {
    pub date: i32,
    pub id: i32,
    pub topic: i32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ForumTopicsPage {
    pub topics: Vec<TelegramForumTopic>,
    pub raw_topic_count: usize,
    pub total_count: i32,
    pub next_offset: Option<ForumTopicsOffset>,
}

pub(crate) fn build_forum_topics_request(
    peer: tl::enums::InputPeer,
    offset: ForumTopicsOffset,
    limit: i32,
) -> tl::functions::messages::GetForumTopics {
    tl::functions::messages::GetForumTopics {
        peer,
        q: None,
        offset_date: offset.date,
        offset_id: offset.id,
        offset_topic: offset.topic,
        limit,
    }
}

pub(crate) fn forum_topics_page_from_response(
    response: tl::enums::messages::ForumTopics,
) -> ForumTopicsPage {
    let tl::enums::messages::ForumTopics::Topics(data) = response;
    let mut topics = Vec::with_capacity(data.topics.len());
    let mut last_topic: Option<&tl::types::ForumTopic> = None;
    for raw in &data.topics {
        let tl::enums::ForumTopic::Topic(topic) = raw else {
            continue;
        };
        last_topic = Some(topic);
        topics.push(TelegramForumTopic {
            id: topic.id,
            title: topic.title.clone(),
            icon_color: topic.icon_color,
            icon_emoji_id: topic.icon_emoji_id.map(|id| id.to_string()),
            closed: topic.closed,
            hidden: topic.hidden,
        });
    }
    let next_offset = last_topic.map(|topic| {
        let date = if data.order_by_create_date {
            topic.date
        } else {
            let top_message_date = data
                .messages
                .iter()
                .find(|message| message.id() == topic.top_message)
                .map(|message| match message {
                    tl::enums::Message::Message(message) => message.date,
                    tl::enums::Message::Service(message) => message.date,
                    tl::enums::Message::Empty(_) => 0,
                })
                .unwrap_or(topic.date);
            topic.date.max(top_message_date)
        };
        ForumTopicsOffset {
            date,
            id: topic.top_message,
            topic: topic.id,
        }
    });
    ForumTopicsPage {
        topics,
        raw_topic_count: data.topics.len(),
        total_count: data.count,
        next_offset,
    }
}

pub(super) async fn collect_forum_topics<F, Fut>(
    mut fetch_page: F,
) -> Result<Vec<TelegramForumTopic>, TelegramError>
where
    F: FnMut(ForumTopicsOffset) -> Fut,
    Fut: Future<Output = Result<ForumTopicsPage, TelegramError>>,
{
    let mut offset = ForumTopicsOffset::default();
    let mut collected = Vec::new();
    let mut seen = HashSet::new();
    let mut fetched_raw_topics = 0usize;
    for page_index in 0..FORUM_TOPICS_MAX_PAGES {
        let page = fetch_page(offset).await?;
        fetched_raw_topics += page.raw_topic_count;
        for topic in page.topics {
            if seen.insert(topic.id) {
                collected.push(topic);
            }
        }
        let Some(next_offset) = page.next_offset else {
            break;
        };
        if next_offset == offset || page.raw_topic_count == 0 {
            break;
        }
        if page.total_count > 0 && fetched_raw_topics >= page.total_count as usize {
            break;
        }
        if page_index + 1 == FORUM_TOPICS_MAX_PAGES {
            log::warn!(
                "[telegram] forum topic pagination reached page cap; returning partial list"
            );
            break;
        }
        offset = next_offset;
    }
    Ok(collected)
}
