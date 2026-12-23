//! Engine option set for the in-process libmpv engine, ported from the
//! sidecar flag list (mpv/process.rs:106-198).
//!
//! Deliberate deviations from the sidecar flags (see the S1 report DA table):
//! - `--wid` / `--input-ipc-server`: no libmpv equivalent (no window, no pipe).
//! - `--vo=gpu-next,gpu` -> `vo=libmpv` (S2 DA): the `libmpv` VO is the one
//!   that renders through the S2 render context. It is NOT optional and NOT
//!   auto-selected: mpv's autoprobe walks its driver list in order and
//!   `gpu-next` comes before `libmpv`, so with `vo` unset mpv happily opens a
//!   real window (measured 2026-10-09: `current-vo=gpu-next`, visible window
//!   count 0 -> 1 during the S2 diagnostic run). With `vo=libmpv` and no
//!   render context the VO fails loudly instead of falling back to a window —
//!   and engine.rs creates the render context at spawn, before any playback.
//!   The `libmpv` VO itself never creates a window (vo_libmpv.c renders only
//!   through the render context); the no-window invariant is test-enforced.
//! - `--log-file`: replaced by in-app logging of `mpv_request_log_messages`.
//! - `--no-terminal` -> `terminal=no` (flag spelling; same effect).
//!
//! Applied with `mpv_set_option_string` BEFORE `mpv_initialize` (client.h
//! requires the player-operation-mode option at that point).

/// Fall back to software decoding on the FIRST failed hardware frame (`yes`
/// == 1) instead of mpv's default of 3 failed frames. Keeps spam low on
/// codecs the GPU cannot decode (e.g. AV1 on Pascal) while leaving
/// `hwdec=auto-safe` in charge of choosing hardware for supported codecs.
pub(crate) const HWDEC_SOFTWARE_FALLBACK: &str = "yes";

/// The exact option set, in application order.
///
/// UNVERIFIED ON HARDWARE (Phase 4 preview): no mpv HDR option is added here.
/// `--target-colorspace-hint` requires `vo=gpu-next`, and `--d3d11-output-csp`
/// / `--d3d11-output-*` only apply to an mpv-owned swapchain; drplay renders
/// through `vo=libmpv` + an external D3D11 FBO (`render_d3d11.h`), so no mpv
/// HDR option has been verified for this path. Do not add unverified mpv
/// options; the option set below stays frozen (see `docs/phase4-preview.md`).
pub(crate) const ENGINE_OPTIONS: &[(&str, &str)] = &[
    // The render context is the video output (see the module docs above).
    ("vo", "libmpv"),
    ("hwdec", "auto-safe"),
    ("hwdec-software-fallback", HWDEC_SOFTWARE_FALLBACK),
    ("terminal", "no"),
    // Never read the user's %APPDATA%\mpv\mpv.conf / watch-later state: e.g. a
    // stray `pause=yes` would freeze every track drplay loads.
    ("config", "no"),
    // User scripts run arbitrary code inside the engine: stay a pure engine.
    ("load-scripts", "no"),
    ("idle", "yes"),
    ("gapless-audio", "yes"),
    ("prefetch-playlist", "no"),
    // Audio-master pacing: the custom async DirectComposition present cannot
    // provide the vsync-blocked presentation display-* sync modes require, so
    // audio timing drives A/V sync. No GPU interpolation; keep audio pitch
    // natural (harmless/explicit when sync speed is 1.0).
    ("video-sync", super::pacing::VIDEO_SYNC_AUDIO),
    ("interpolation", super::pacing::INTERPOLATION_DISABLED),
    ("audio-pitch-correction", super::pacing::AUDIO_PITCH_CORRECTION_ENABLED),
    // Only meaningful WITHOUT the stream cache: the mpv manual says that when
    // the cache is enabled "--demuxer-readahead-secs ... is mostly ignored
    // (--cache-secs will override this. Technically, the maximum of both
    // options is used)". So this is the floor, not the window — raising it
    // buys nothing while `cache=yes`. Constraint: readahead-secs <= cache-secs
    // (30 <= 60); if a later change ever pushed readahead above cache-secs the
    // pair would stop describing itself and this line would silently take over
    // the window.
    ("demuxer-readahead-secs", "30"),
    // Seconds-based cap on the forward cache: 60s, up from 30s, so the window
    // can hold a full minute of high-bitrate video. Note this cap is NOT what
    // binds on heavy files — the byte cap below is ("use up to --cache-secs
    // for the cache size (but still limited to --demuxer-max-bytes)", mpv
    // manual). Both are kept because the seconds cap is what keeps low-bitrate
    // audio/1080p downloads from wandering far ahead.
    ("cache-secs", "60"),
    // Resume quickly after a seek/underrun: the upstream TTFB already
    // dominates, so don't add a full second of resume-wait on top.
    ("cache-pause-wait", "0.2"),
    // The BACK window stays narrow (8MiB < the forward cap below): it only has
    // to keep seeks just behind the playhead cheap, and backward seeks past it
    // are cheap anyway — streams are served through the localhost proxy, which
    // returns proper 206 Range responses. Keeping back < forward is an
    // invariant (mpv "still limits the total cache usage to the sum of the
    // forward and backward cache"), test-enforced.
    ("demuxer-max-back-bytes", "8MiB"),
    // The FORWARD window: 256MiB, up from 64MiB, sized by arithmetic instead
    // of taste. At 40Mbps (= 5 MB/s) 256MiB buys ~53s of video and 64MiB bought
    // only ~13,4s; a 4K ~100Mbps source (= 12,5 MB/s) gets ~21s instead of
    // ~5,4s. Below ~10s mpv enters its buffering pause (`cache-pause` defaults
    // to `yes`) — a spinner mid-playback — and that happens well BEFORE the
    // proxy's 20s upstream-idle abort, i.e. the exact stall the proxy timeout
    // was meant to pre-empt.
    // RAM budget, per stream, all resident (`cache-on-disk` stays off):
    // 256MiB forward + 8MiB back + 128MiB cover cache
    // (protocol/cover/cache.rs) = ~392MiB worst case.
    ("demuxer-max-bytes", "256MiB"),
    ("cache", "yes"),
    // Windows SMTC is app-owned (src/media_controls.rs): mpv must not register
    // a second session nor grab the media keys.
    ("media-controls", "no"),
    ("input-media-keys", "no"),
    // ---- mpv's OWN UI, suppressed (React is the only player UI) ------------
    ("osc", "no"),
    ("osd-level", "0"),
    ("input-cursor", "no"),
    ("input-default-bindings", "no"),
    ("input-vo-keyboard", "no"),
    // The sidecar needed this AFTER --wid (which implies pseudo-gui); kept
    // unconditionally so the invariant is explicit.
    ("player-operation-mode", "cplayer"),
];

#[cfg(test)]
mod tests {
    use super::*;

    /// The ported set must be exactly the frozen list: sidecar flags that
    /// survive the migration. Flags with no libmpv equivalent (`wid`,
    /// `input-ipc-server`, `log-file`) must never sneak back in, and `vo` must
    /// be exactly `libmpv`: it is the only VO that renders through the S2
    /// render context (autoprobe would otherwise pick `gpu-next` and open a
    /// window — measured, see the module docs).
    #[test]
    fn engine_options_match_the_frozen_port_of_the_sidecar_flags() {
        let options = ENGINE_OPTIONS;
        let expected: &[(&str, &str)] = &[
            ("vo", "libmpv"),
            ("hwdec", "auto-safe"),
            ("hwdec-software-fallback", "yes"),
            ("terminal", "no"),
            ("config", "no"),
            ("load-scripts", "no"),
            ("idle", "yes"),
            ("gapless-audio", "yes"),
            ("prefetch-playlist", "no"),
            ("video-sync", "audio"),
            ("interpolation", "no"),
            ("audio-pitch-correction", "yes"),
            ("demuxer-readahead-secs", "30"),
            ("cache-secs", "60"),
            ("cache-pause-wait", "0.2"),
            ("demuxer-max-back-bytes", "8MiB"),
            ("demuxer-max-bytes", "256MiB"),
            ("cache", "yes"),
            ("media-controls", "no"),
            ("input-media-keys", "no"),
            ("osc", "no"),
            ("osd-level", "0"),
            ("input-cursor", "no"),
            ("input-default-bindings", "no"),
            ("input-vo-keyboard", "no"),
            ("player-operation-mode", "cplayer"),
        ];
        assert_eq!(options, expected, "the option set is frozen by the S1 slice");
        assert!(
            options.contains(&("vo", "libmpv")),
            "vo must be exactly libmpv (the render-context VO); anything else either discards frames or opens a window"
        );
        for forbidden in ["wid", "input-ipc-server", "log-file"] {
            assert!(
                !options.iter().any(|(name, _)| *name == forbidden),
                "{forbidden} has no libmpv equivalent and must not be ported"
            );
        }
    }

    const MIB: u64 = 1024 * 1024;
    /// At least this much video must fit in the FORWARD cache. Under that, mpv
    /// buffers (spinner) long before the stream proxy's 20s upstream-idle abort
    /// could hand over a read error — the stall this window exists to avoid.
    const MIN_USABLE_FORWARD_SECONDS: u64 = 15;
    /// The heavy end of what drplay streams over Drive: a 4K remux at
    /// ~100Mbps = 12,5 MiB/s. Sizing is checked against this, not against a
    /// 1080p baseline that would pass on any window.
    const HIGH_BITRATE_BYTES_PER_SEC: u64 = 100 * MIB / 8;

    fn option(name: &str) -> &'static str {
        ENGINE_OPTIONS
            .iter()
            .find(|(key, _)| *key == name)
            .map(|(_, value)| *value)
            .unwrap_or_else(|| panic!("{name} must be part of ENGINE_OPTIONS"))
    }

    #[test]
    fn pacing_options_do_not_pin_a_fixed_refresh_rate() {
        for forbidden in ["display-fps", "display-fps-override"] {
            assert!(
                !ENGINE_OPTIONS.iter().any(|(name, _)| *name == forbidden),
                "{forbidden} must be driven at runtime from the detected monitor refresh, not pinned in options"
            );
        }
        assert_eq!(option("video-sync"), "audio");
        assert_eq!(option("interpolation"), "no");
        assert_eq!(option("audio-pitch-correction"), "yes");
        for name in ["video-sync", "interpolation", "audio-pitch-correction"] {
            assert_ne!(option(name), "60", "{name} must not hardcode a refresh rate");
        }
    }

    /// Parse mpv's `<bytesize>` spelling (`8MiB`, `1GiB`, or plain digits).
    fn bytes_of(name: &str) -> u64 {
        let raw = option(name);
        let (digits, multiplier) = if let Some(digits) = raw.strip_suffix("GiB") {
            (digits, MIB * 1024)
        } else if let Some(digits) = raw.strip_suffix("MiB") {
            (digits, MIB)
        } else {
            (raw, 1)
        };
        let value = digits
            .trim()
            .parse::<u64>()
            .unwrap_or_else(|parse_error| panic!("{name}={raw} is not a byte size: {parse_error}"));
        value * multiplier
    }

    fn seconds_of(name: &str) -> u64 {
        let raw = option(name);
        raw.trim().parse::<u64>().unwrap_or_else(|parse_error| {
            panic!("{name}={raw} is not a whole number of seconds: {parse_error}")
        })
    }

    /// Guards the RELATIONSHIPS the cache window is built on, not the values
    /// themselves: the frozen-port test above catches a typo, this one catches
    /// a later tuning pass that leaves every number individually plausible
    /// while breaking what they mean together.
    #[test]
    fn cache_window_invariants_hold_for_any_future_tuning() {
        let forward = bytes_of("demuxer-max-bytes");
        let back = bytes_of("demuxer-max-back-bytes");
        let cache_secs = seconds_of("cache-secs");
        let readahead_secs = seconds_of("demuxer-readahead-secs");

        // mpv: "This still limits the total cache usage to the sum of the
        // forward and backward cache". Forward must dominate, or the back
        // window (which only serves seeks just behind the playhead) eats the
        // budget that playback itself needs. 0 is worse: it drops past packets
        // that are seek points.
        assert!(
            back < forward,
            "demuxer-max-back-bytes ({back} B) must stay below demuxer-max-bytes ({forward} B): \
             the back window is for seeks behind the playhead, the forward window is for playback"
        );
        assert!(back > 0, "a 0-byte back window drops past seek points; leave room for them");

        // mpv: with the cache enabled "--cache-secs will override this
        // (--demuxer-readahead-secs). Technically, the maximum of both options
        // is used". So readahead above cache-secs silently becomes the window,
        // and cache-secs stops describing what is buffered — the exact
        // confusion that makes the next tuning pass size the wrong knob.
        assert!(
            readahead_secs <= cache_secs,
            "demuxer-readahead-secs ({readahead_secs}s) must not exceed cache-secs ({cache_secs}s): \
             mpv uses the maximum of the two, so a larger readahead silently takes over the window"
        );

        // The point of the byte cap: a minute of seconds is worthless if the
        // bytes run out first at 4K bitrates. Keep at least
        // MIN_USABLE_FORWARD_SECONDS of the heaviest stream we expect.
        let needed = HIGH_BITRATE_BYTES_PER_SEC * MIN_USABLE_FORWARD_SECONDS;
        assert!(
            forward >= needed,
            "demuxer-max-bytes ({forward} B) holds only {}s at {HIGH_BITRATE_BYTES_PER_SEC} B/s \
             (~100Mbps) — need >= {MIN_USABLE_FORWARD_SECONDS}s ({needed} B) or mpv buffers and pauses \
             below the proxy's 20s idle abort",
            forward / HIGH_BITRATE_BYTES_PER_SEC
        );
    }
}
