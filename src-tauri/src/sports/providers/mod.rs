//! HTTP providers for the sports list. Each provider is independent: a
//! failure in one is reported in `sourcesFailed` and never hides the others.

pub(crate) mod cakhia;
pub(crate) mod espn;
pub(crate) mod footybite;
pub(crate) mod livescore;
pub(crate) mod thapcam;

use crate::sports::client::SportsTransport;
use crate::sports::error::SportsError;
use crate::sports::types::{ProviderMatch, SOURCE_ESPN, SOURCE_FOOTYBITE, SOURCE_LIVESCORE};

/// Runs all providers concurrently. The order matches the list exposed to the
/// frontend: ESPN (primary), footybite, Livescore (fallback).
pub(crate) async fn fetch_all(
    transport: &dyn SportsTransport,
    now_epoch: i64,
) -> Vec<(&'static str, Result<Vec<ProviderMatch>, SportsError>)> {
    let (espn_result, footybite_result, livescore_result) = tokio::join!(
        espn::fetch(transport, now_epoch),
        footybite::fetch(transport, now_epoch),
        livescore::fetch(transport, now_epoch),
    );
    vec![
        (SOURCE_ESPN, espn_result),
        (SOURCE_FOOTYBITE, footybite_result),
        (SOURCE_LIVESCORE, livescore_result),
    ]
}
