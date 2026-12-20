use super::chunk;
use crate::audio_editor::pcm_cache::PcmMemoryCache;

    #[test]
    fn pcm_cache_lru_and_pinning() {
        let mut cache = PcmMemoryCache::new(2048);
        // 2ch * 100 frames *4 = 800 bytes each
        let a = chunk(48000, 2, 100, 0, 0.1);
        let b = chunk(48000, 2, 100, 100, 0.2);
        let c = chunk(48000, 2, 100, 200, 0.3);
        assert!(cache.insert("a".into(), a));
        assert!(cache.insert("b".into(), b));
        assert!(cache.get("a").is_some()); // a mru, b lru
        assert!(cache.insert("c".into(), c));
        assert!(cache.get("b").is_none());
        assert!(cache.get("a").is_some());
        assert!(cache.pin("a"));
        assert_eq!(cache.ref_count("a"), 1);
        let d = chunk(48000, 2, 100, 300, 0.4);
        assert!(cache.insert("d".into(), d));
        assert!(cache.get("a").is_some());
        assert!(cache.get("d").is_some());
        cache.unpin("a");
        assert_eq!(cache.ref_count("a"), 0);
        // Refcount reaching 0 releases the entry immediately.
        assert!(cache.get("a").is_none());
        assert_eq!(cache.used_bytes(), 800);
    }

    #[test]
    fn pcm_cache_keeps_pinned_entry_when_evicting_under_budget_pressure() {
        let mut cache = PcmMemoryCache::new(1700);
        cache.insert("a".into(), chunk(48000, 2, 100, 0, 0.1));
        cache.insert("b".into(), chunk(48000, 2, 100, 100, 0.2));
        assert!(cache.pin("a"));
        cache.insert("c".into(), chunk(48000, 2, 100, 200, 0.3));
        // b (unpinned LRU) is evicted; pinned a survives.
        assert!(cache.get("a").is_some());
        assert!(cache.get("b").is_none());
        assert!(cache.get("c").is_some());
        assert_eq!(cache.ref_count("a"), 1);
        // A second insert cannot evict pinned a, evicts c instead.
        cache.insert("d".into(), chunk(48000, 2, 100, 300, 0.4));
        assert!(cache.get("a").is_some());
        assert!(cache.get("c").is_none());
        assert!(cache.get("d").is_some());
        cache.unpin("a");
        assert!(cache.get("a").is_none());
    }

    #[test]
    fn pcm_cache_remove_prefix_releases_only_that_source() {
        let mut cache = PcmMemoryCache::new(4096);
        cache.insert("s1:0".into(), chunk(48000, 2, 100, 0, 0.1));
        cache.insert("s1:1".into(), chunk(48000, 2, 100, 48000, 0.2));
        cache.insert("s2:0".into(), chunk(48000, 2, 100, 0, 0.3));
        assert!(cache.pin("s1:0"));
        cache.remove_prefix("s1:");
        assert_eq!(cache.len(), 1);
        assert_eq!(cache.used_bytes(), 800);
        assert!(cache.get("s1:0").is_none());
        assert!(cache.get("s1:1").is_none());
        assert!(cache.get("s2:0").is_some());
    }
