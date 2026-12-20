use std::collections::BTreeMap;

use serde_json::Value;

use super::plan::{LARGE_FILE_THRESHOLD_BYTES, MIB};

pub const DEFAULT_SMALL_QUEUE_MAX_ACTIVE: usize = 5;
pub const DEFAULT_LARGE_QUEUE_MAX_ACTIVE: usize = 2;
pub const DEFAULT_PREMIUM_SPEEDUP_NOTIFY_PERIOD_SECS: u64 = 3600;

pub const FREE_MAX_CONNECTIONS_PER_DC: usize = 4;
pub const FREE_MAX_IN_FLIGHT_BYTES_PER_DC: u64 = 2 * MIB;
pub const PREMIUM_MAX_CONNECTIONS_PER_DC: usize = 8;
pub const PREMIUM_MAX_IN_FLIGHT_BYTES_PER_DC: u64 = 16 * MIB;
/// Multi-DC global caps are this multiple of the tier's single-DC budget.
pub const MULTI_DC_GLOBAL_BUDGET_MULTIPLIER: usize = 2;
/// Regular (non media-only) DC fallback routes carry half the media-only
/// caps because the same DC also serves non-file MTProto traffic.
pub const REGULAR_ROUTE_CAP_DIVISOR: usize = 2;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DcOptionInfo {
    pub id: i32,
    pub address: String,
    pub port: u16,
    pub media_only: bool,
    pub is_static: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RuntimeLimits {
    pub small_queue_max_active: usize,
    pub large_queue_max_active: usize,
    pub premium_speedup_notify_period_secs: u64,
}

impl Default for RuntimeLimits {
    fn default() -> Self {
        Self {
            small_queue_max_active: DEFAULT_SMALL_QUEUE_MAX_ACTIVE,
            large_queue_max_active: DEFAULT_LARGE_QUEUE_MAX_ACTIVE,
            premium_speedup_notify_period_secs: DEFAULT_PREMIUM_SPEEDUP_NOTIFY_PERIOD_SECS,
        }
    }
}

impl RuntimeLimits {
    /// Parses `help.getAppConfig` JSON; missing or invalid values fall back to
    /// defaults instead of disabling downloads.
    pub fn from_app_config_json(json: &str) -> Self {
        let defaults = Self::default();
        let root: Value = match serde_json::from_str(json) {
            Ok(value) => value,
            Err(err) => {
                log::warn!("[telegram][scheduler] invalid appConfig json: {err}");
                return defaults;
            }
        };
        let settings = root
            .get("appConfig")
            .or_else(|| root.get("config"))
            .unwrap_or(&root);

        Self {
            small_queue_max_active: parse_positive_count(
                settings,
                "small_queue_max_active_operations_count",
                DEFAULT_SMALL_QUEUE_MAX_ACTIVE,
            ),
            large_queue_max_active: parse_positive_count(
                settings,
                "large_queue_max_active_operations_count",
                DEFAULT_LARGE_QUEUE_MAX_ACTIVE,
            ),
            premium_speedup_notify_period_secs: parse_positive_u64(
                settings,
                "upload_premium_speedup_notify_period",
                DEFAULT_PREMIUM_SPEEDUP_NOTIFY_PERIOD_SECS,
            ),
        }
    }

    pub fn queue_limit_for_file(&self, file_size: u64) -> usize {
        if file_size >= LARGE_FILE_THRESHOLD_BYTES {
            self.large_queue_max_active
        } else {
            self.small_queue_max_active
        }
    }
}

fn parse_positive_count(settings: &Value, key: &str, default: usize) -> usize {
    match parse_positive_u64(settings, key, default as u64) {
        value if value == 0 || value > usize::MAX as u64 => default,
        value => value as usize,
    }
}

fn parse_positive_u64(settings: &Value, key: &str, default: u64) -> u64 {
    let Some(raw) = settings.get(key) else {
        return default;
    };
    let parsed = raw
        .as_u64()
        .or_else(|| raw.as_i64().filter(|v| *v >= 0).map(|v| v as u64))
        .or_else(|| raw.as_str().and_then(|v| v.parse::<u64>().ok()));
    match parsed {
        Some(value) if value > 0 => value,
        _ => {
            log::warn!("[telegram][scheduler] invalid appConfig value for {key}; using default");
            default
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AccountBudget {
    pub max_connections: usize,
    pub max_in_flight_bytes: u64,
}

impl AccountBudget {
    /// Single-DC caps. Media-only routes use full tier caps; regular fallback
    /// routes use a conservative half.
    pub fn single_dc(premium: bool, media_only_route: bool) -> Self {
        let (max_connections, max_in_flight_bytes) = if premium {
            (PREMIUM_MAX_CONNECTIONS_PER_DC, PREMIUM_MAX_IN_FLIGHT_BYTES_PER_DC)
        } else {
            (FREE_MAX_CONNECTIONS_PER_DC, FREE_MAX_IN_FLIGHT_BYTES_PER_DC)
        };
        if media_only_route {
            Self {
                max_connections,
                max_in_flight_bytes,
            }
        } else {
            Self {
                max_connections: max_connections / REGULAR_ROUTE_CAP_DIVISOR,
                max_in_flight_bytes: max_in_flight_bytes / REGULAR_ROUTE_CAP_DIVISOR as u64,
            }
        }
    }

    /// Global multi-DC cap = 2x the tier's single-DC media budget.
    pub fn global(premium: bool) -> Self {
        let single = Self::single_dc(premium, true);
        Self {
            max_connections: single.max_connections * MULTI_DC_GLOBAL_BUDGET_MULTIPLIER,
            max_in_flight_bytes: single.max_in_flight_bytes
                * MULTI_DC_GLOBAL_BUDGET_MULTIPLIER as u64,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DcRoute {
    pub dc_id: i32,
    pub address: String,
    pub port: u16,
    pub media_only: bool,
    pub is_static: bool,
}

impl DcRoute {
    pub fn budget(&self, premium: bool) -> AccountBudget {
        AccountBudget::single_dc(premium, self.media_only)
    }
}

/// Selects one route per DC from this account's own runtime `dc_options`:
/// prefer a media-only option when present, otherwise fall back to a regular
/// option (with lower caps). Pure function; no shared/global route table.
pub fn select_dc_routes(options: &[DcOptionInfo]) -> Vec<DcRoute> {
    select_dc_routes_with(options, true)
}

/// Capability-aware route selection. When `media_only_supported` is false
/// (e.g. grammers 0.12 drops media-only DC endpoints and dials the regular
/// connection), prefer the regular option and never mark the route/media
/// budget as media-only so traffic is budgeted at regular fallback caps.
pub fn select_dc_routes_with(options: &[DcOptionInfo], media_only_supported: bool) -> Vec<DcRoute> {
    let mut by_dc: BTreeMap<i32, (Option<&DcOptionInfo>, Option<&DcOptionInfo>)> = BTreeMap::new();
    for option in options {
        if option.id <= 0 || option.address.is_empty() || option.port == 0 {
            continue;
        }
        let slot = by_dc.entry(option.id).or_insert((None, None));
        if option.media_only {
            if slot.0.is_none() {
                slot.0 = Some(option);
            }
        } else if slot.1.is_none() {
            slot.1 = Some(option);
        }
    }
    by_dc
        .into_iter()
        .filter_map(|(dc_id, (media_only, regular))| {
            let chosen = if media_only_supported {
                media_only.or(regular)
            } else {
                regular.or(media_only)
            }?;
            Some(DcRoute {
                dc_id,
                address: chosen.address.clone(),
                port: chosen.port,
                media_only: media_only_supported && chosen.media_only,
                is_static: chosen.is_static,
            })
        })
        .collect()
}

/// Parses `help.getConfig` `dc_options` JSON. Entries that cannot be used by
/// the basic sender pool (`cdn`, `tcpo_only`) or are malformed are skipped.
pub fn parse_dc_options_json(json: &str) -> Vec<DcOptionInfo> {
    let root: Value = match serde_json::from_str(json) {
        Ok(value) => value,
        Err(err) => {
            log::warn!("[telegram][scheduler] invalid dc_options json: {err}");
            return Vec::new();
        }
    };
    let list = root
        .get("dc_options")
        .or_else(|| root.get("dcOptions"))
        .or(Some(&root));
    let Some(Value::Array(entries)) = list else {
        return Vec::new();
    };
    entries
        .iter()
        .filter_map(parse_dc_option)
        .collect()
}

fn parse_dc_option(value: &Value) -> Option<DcOptionInfo> {
    if value.get("cdn").and_then(Value::as_bool).unwrap_or(false)
        || value
            .get("tcpo_only")
            .or_else(|| value.get("tcpoOnly"))
            .and_then(Value::as_bool)
            .unwrap_or(false)
    {
        return None;
    }
    let id = value.get("id")?.as_i64()?;
    if id <= 0 || id > i32::MAX as i64 {
        return None;
    }
    let address = value
        .get("ip_address")
        .or_else(|| value.get("ipAddress"))
        .or_else(|| value.get("address"))?
        .as_str()?
        .trim();
    if address.is_empty() {
        return None;
    }
    let port = value.get("port")?.as_u64()?;
    if port == 0 || port > u16::MAX as u64 {
        return None;
    }
    Some(DcOptionInfo {
        id: id as i32,
        address: address.to_string(),
        port: port as u16,
        media_only: value
            .get("media_only")
            .or_else(|| value.get("mediaOnly"))
            .and_then(Value::as_bool)
            .unwrap_or(false),
        is_static: value
            .get("static")
            .or_else(|| value.get("static_only"))
            .and_then(Value::as_bool)
            .unwrap_or(false),
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SchedulerConfig {
    pub runtime_limits: RuntimeLimits,
    pub dc_routes: Vec<DcRoute>,
}

impl SchedulerConfig {
    pub fn from_runtime(app_config_json: &str, dc_options: &[DcOptionInfo]) -> Self {
        Self {
            runtime_limits: RuntimeLimits::from_app_config_json(app_config_json),
            dc_routes: select_dc_routes(dc_options),
        }
    }
}
