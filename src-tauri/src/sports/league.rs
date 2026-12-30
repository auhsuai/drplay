//! Competition registry for the sports data layer.
//!
//! Every tracked competition has a stable `key`, a canonical English display
//! name, an ESPN league code, an optional flag-icons country code (domestic
//! competitions only) and an optional competition icon key (non-domestic
//! competitions). Provider parsers map raw labels/stage names onto these keys
//! and drop everything that is not in this registry.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CompetitionType {
    League,
    Cup,
    SuperCup,
    Ucl,
    Uel,
    Uecl,
    ClubWorldCup,
    Intercontinental,
    NationalTeam,
    Qualifier,
    Friendly,
}

impl CompetitionType {
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::League => "league",
            Self::Cup => "cup",
            Self::SuperCup => "super_cup",
            Self::Ucl => "ucl",
            Self::Uel => "uel",
            Self::Uecl => "uecl",
            Self::ClubWorldCup => "club_world_cup",
            Self::Intercontinental => "intercontinental_cup",
            Self::NationalTeam => "national_team",
            Self::Qualifier => "qualifier",
            Self::Friendly => "friendly",
        }
    }
}

#[derive(Debug)]
pub(crate) struct LeagueDef {
    pub key: &'static str,
    pub name: &'static str,
    pub espn_code: &'static str,
    pub country_code: Option<&'static str>,
    pub competition_key: Option<&'static str>,
    pub competition_type: CompetitionType,
    /// Normalized label aliases (lowercase, single spaces).
    pub aliases: &'static [&'static str],
}

const fn domestic(
    key: &'static str,
    name: &'static str,
    espn_code: &'static str,
    country_code: &'static str,
    competition_type: CompetitionType,
    aliases: &'static [&'static str],
) -> LeagueDef {
    LeagueDef {
        key,
        name,
        espn_code,
        country_code: Some(country_code),
        competition_key: None,
        competition_type,
        aliases,
    }
}

const fn international(
    key: &'static str,
    name: &'static str,
    espn_code: &'static str,
    competition_key: &'static str,
    competition_type: CompetitionType,
    aliases: &'static [&'static str],
) -> LeagueDef {
    LeagueDef {
        key,
        name,
        espn_code,
        country_code: None,
        competition_key: Some(competition_key),
        competition_type,
        aliases,
    }
}

pub(crate) static LEAGUES: &[LeagueDef] = &[
    // England
    domestic(
        "epl",
        "Premier League",
        "eng.1",
        "gb-eng",
        CompetitionType::League,
        &["premier league", "epl", "english premier league"],
    ),
    domestic(
        "fa_cup",
        "FA Cup",
        "eng.fa",
        "gb-eng",
        CompetitionType::Cup,
        &["fa cup", "english fa cup"],
    ),
    domestic(
        "efl_cup",
        "Carabao Cup",
        "eng.league_cup",
        "gb-eng",
        CompetitionType::Cup,
        &[
            "carabao cup",
            "efl cup",
            "league cup",
            "english carabao cup",
        ],
    ),
    domestic(
        "community_shield",
        "FA Community Shield",
        "eng.charity",
        "gb-eng",
        CompetitionType::SuperCup,
        &["fa community shield", "community shield"],
    ),
    domestic(
        "efl_trophy",
        "EFL Trophy",
        "eng.trophy",
        "gb-eng",
        CompetitionType::Cup,
        &["efl trophy", "football league trophy", "english efl trophy"],
    ),
    // Italy
    domestic(
        "seriea",
        "Serie A",
        "ita.1",
        "it",
        CompetitionType::League,
        &["serie a", "italian serie a"],
    ),
    domestic(
        "coppa_italia",
        "Coppa Italia",
        "ita.coppa_italia",
        "it",
        CompetitionType::Cup,
        &["coppa italia"],
    ),
    domestic(
        "supercoppa_italiana",
        "Supercoppa Italiana",
        "ita.super_cup",
        "it",
        CompetitionType::SuperCup,
        &[
            "supercoppa italiana",
            "supercoppa",
            "italian supercoppa",
            "italian super cup",
        ],
    ),
    // Germany
    domestic(
        "bundesliga",
        "Bundesliga",
        "ger.1",
        "de",
        CompetitionType::League,
        &["bundesliga", "german bundesliga"],
    ),
    domestic(
        "dfb_pokal",
        "DFB-Pokal",
        "ger.dfb_pokal",
        "de",
        CompetitionType::Cup,
        &["dfb pokal", "german cup", "german dfb pokal"],
    ),
    domestic(
        "dfl_supercup",
        "DFL-Supercup",
        "ger.super_cup",
        "de",
        CompetitionType::SuperCup,
        &[
            "dfl supercup",
            "german supercup",
            "german super cup",
            "dfb supercup",
        ],
    ),
    // Spain
    domestic(
        "laliga",
        "La Liga",
        "esp.1",
        "es",
        CompetitionType::League,
        &["laliga", "la liga", "spanish laliga", "spanish la liga"],
    ),
    domestic(
        "copa_del_rey",
        "Copa del Rey",
        "esp.copa_del_rey",
        "es",
        CompetitionType::Cup,
        &["copa del rey", "spanish copa del rey"],
    ),
    domestic(
        "supercopa_espana",
        "Supercopa de España",
        "esp.super_cup",
        "es",
        CompetitionType::SuperCup,
        &[
            "supercopa de espana",
            "supercopa de españa",
            "spanish supercopa",
            "spanish super cup",
            "supercopa",
        ],
    ),
    // France
    domestic(
        "ligue1",
        "Ligue 1",
        "fra.1",
        "fr",
        CompetitionType::League,
        &["ligue 1", "french ligue 1"],
    ),
    domestic(
        "coupe_de_france",
        "Coupe de France",
        "fra.coupe_de_france",
        "fr",
        CompetitionType::Cup,
        &["coupe de france"],
    ),
    domestic(
        "trophee_des_champions",
        "Trophée des Champions",
        "fra.super_cup",
        "fr",
        CompetitionType::SuperCup,
        &[
            "trophee des champions",
            "trophée des champions",
            "french trophee des champions",
            "french super cup",
        ],
    ),
    // UEFA club competitions
    international(
        "ucl",
        "Champions League",
        "uefa.champions",
        "ucl",
        CompetitionType::Ucl,
        &["champions league", "uefa champions league"],
    ),
    international(
        "uel",
        "Europa League",
        "uefa.europa",
        "uel",
        CompetitionType::Uel,
        &["europa league", "uefa europa league"],
    ),
    international(
        "uecl",
        "Conference League",
        "uefa.europa.conf",
        "uecl",
        CompetitionType::Uecl,
        &[
            "conference league",
            "uefa conference league",
            "europa conference league",
        ],
    ),
    international(
        "uefa_super_cup",
        "UEFA Super Cup",
        "uefa.super_cup",
        "uefa_super_cup",
        CompetitionType::SuperCup,
        &["uefa super cup", "european super cup"],
    ),
    // FIFA club competitions
    international(
        "fifa_cwc",
        "FIFA Club World Cup",
        "fifa.cwc",
        "fifa_cwc",
        CompetitionType::ClubWorldCup,
        &["fifa club world cup", "club world cup"],
    ),
    international(
        "fifa_intercontinental",
        "FIFA Intercontinental Cup",
        "fifa.intercontinental_cup",
        "fifa_intercontinental",
        CompetitionType::Intercontinental,
        &["fifa intercontinental cup"],
    ),
    // National teams
    international(
        "world_cup",
        "FIFA World Cup",
        "fifa.world",
        "world_cup",
        CompetitionType::NationalTeam,
        &["world cup", "fifa world cup"],
    ),
    international(
        "euro",
        "UEFA Euro",
        "uefa.euro",
        "euro",
        CompetitionType::NationalTeam,
        &[
            "uefa euro",
            "uefa european championship",
            "european championship",
        ],
    ),
    international(
        "nations_league",
        "UEFA Nations League",
        "uefa.nations",
        "nations_league",
        CompetitionType::NationalTeam,
        &["nations league", "uefa nations league"],
    ),
    international(
        "copa_america",
        "Copa América",
        "conmebol.america",
        "copa_america",
        CompetitionType::NationalTeam,
        &["copa america", "copa américa"],
    ),
    international(
        "afcon",
        "Africa Cup of Nations",
        "caf.nations",
        "afcon",
        CompetitionType::NationalTeam,
        &["africa cup of nations", "afcon"],
    ),
    international(
        "asian_cup",
        "AFC Asian Cup",
        "afc.asian.cup",
        "asian_cup",
        CompetitionType::NationalTeam,
        &["afc asian cup", "asian cup"],
    ),
    international(
        "wc_qual_uefa",
        "World Cup Qualifiers - UEFA",
        "fifa.worldq.uefa",
        "world_cup_qualifiers",
        CompetitionType::Qualifier,
        &[
            "fifa world cup qualifying uefa",
            "world cup qualifying uefa",
            "world cup qualifiers uefa",
        ],
    ),
    international(
        "wc_qual_conmebol",
        "World Cup Qualifiers - CONMEBOL",
        "fifa.worldq.conmebol",
        "world_cup_qualifiers",
        CompetitionType::Qualifier,
        &[
            "fifa world cup qualifying conmebol",
            "world cup qualifying conmebol",
        ],
    ),
    international(
        "wc_qual_concacaf",
        "World Cup Qualifiers - CONCACAF",
        "fifa.worldq.concacaf",
        "world_cup_qualifiers",
        CompetitionType::Qualifier,
        &[
            "fifa world cup qualifying concacaf",
            "world cup qualifying concacaf",
        ],
    ),
    international(
        "wc_qual_afc",
        "World Cup Qualifiers - AFC",
        "fifa.worldq.afc",
        "world_cup_qualifiers",
        CompetitionType::Qualifier,
        &["fifa world cup qualifying afc", "world cup qualifying afc"],
    ),
    international(
        "wc_qual_caf",
        "World Cup Qualifiers - CAF",
        "fifa.worldq.caf",
        "world_cup_qualifiers",
        CompetitionType::Qualifier,
        &["fifa world cup qualifying caf", "world cup qualifying caf"],
    ),
    international(
        "wc_qual_ofc",
        "World Cup Qualifiers - OFC",
        "fifa.worldq.ofc",
        "world_cup_qualifiers",
        CompetitionType::Qualifier,
        &["fifa world cup qualifying ofc", "world cup qualifying ofc"],
    ),
    international(
        "euro_qual",
        "Euro Qualifiers",
        "uefa.euroq",
        "euro_qualifiers",
        CompetitionType::Qualifier,
        &[
            "uefa european championship qualifying",
            "uefa euro qualifying",
            "euro qualifiers",
        ],
    ),
    international(
        "afcon_qual",
        "Africa Cup of Nations Qualifiers",
        "caf.nations_qual",
        "afcon_qualifiers",
        CompetitionType::Qualifier,
        &["africa cup of nations qualifying", "afcon qualifiers"],
    ),
    international(
        "asian_cup_qual",
        "AFC Asian Cup Qualifiers",
        "afc.cupq",
        "asian_cup_qualifiers",
        CompetitionType::Qualifier,
        &["afc asian cup qualifiers", "asian cup qualifiers"],
    ),
    international(
        "intl_friendly",
        "International Friendlies",
        "fifa.friendly",
        "international_friendlies",
        CompetitionType::Friendly,
        &[
            "international friendly",
            "international friendlies",
            "friendlies",
        ],
    ),
];

pub(crate) fn find_by_key(key: &str) -> Option<&'static LeagueDef> {
    LEAGUES.iter().find(|def| def.key == key)
}

#[cfg(test)]
pub(crate) fn find_by_espn_code(code: &str) -> Option<&'static LeagueDef> {
    LEAGUES.iter().find(|def| def.espn_code == code)
}

pub(crate) fn normalize_label(raw: &str) -> String {
    let mut out = String::new();
    for ch in raw.chars() {
        if ch.is_alphanumeric() {
            for lower in ch.to_lowercase() {
                out.push(lower);
            }
        } else {
            out.push(' ');
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub(crate) fn find_by_label(raw: &str) -> Option<&'static LeagueDef> {
    let norm = normalize_label(raw);
    if norm.is_empty() {
        return None;
    }
    LEAGUES
        .iter()
        .find(|def| def.aliases.iter().any(|alias| *alias == norm))
}

/// Longest alias contained in `text` as a whole phrase. Used for footybite
/// `data-search` values on cards that sit under an "Important Games" header.
pub(crate) fn find_in_text(text_normalized: &str) -> Option<&'static LeagueDef> {
    let padded = format!(" {text_normalized} ");
    let mut best: Option<(usize, &'static LeagueDef)> = None;
    for def in LEAGUES {
        for alias in def.aliases {
            if padded.contains(&format!(" {alias} ")) {
                let len = alias.len();
                if best.map(|(best_len, _)| len > best_len).unwrap_or(true) {
                    best = Some((len, def));
                }
            }
        }
    }
    best.map(|(_, def)| def)
}

fn strip_round_suffix(stage_norm: &str) -> &str {
    for marker in [
        " round ",
        " group ",
        " league phase",
        " knockout",
        " semi",
        " quarter",
        " final",
    ] {
        if let Some(idx) = stage_norm.find(marker) {
            return &stage_norm[..idx];
        }
    }
    stage_norm
}

/// Maps a Livescore `(Snm, Cnm, CompN)` triple onto a tracked competition.
/// Livescore puts the competition in `Cnm`/`CompN` for UEFA competitions and
/// rounds in `Snm` (e.g. `FA Cup: Round 3` + `England`).
pub(crate) fn match_livescore(
    stage: &str,
    country: &str,
    comp: Option<&str>,
) -> Option<&'static LeagueDef> {
    let sn = normalize_label(stage);
    let cn = normalize_label(country);
    let compn = comp.map(normalize_label).unwrap_or_default();
    let base = strip_round_suffix(&sn);
    // Livescore keeps UEFA competition names in `Cnm` (country column) in some
    // feeds and in `CompN` in others.
    let uefa_name = format!("{compn} {cn}");

    // UEFA club competitions (country/competition column carries the name).
    if uefa_name.contains("champions league")
        && !uefa_name.contains("afc")
        && !uefa_name.contains("women")
    {
        return find_by_key("ucl");
    }
    if uefa_name.contains("europa league") && !uefa_name.contains("women") {
        return find_by_key("uel");
    }
    if uefa_name.contains("conference league") && !uefa_name.contains("women") {
        return find_by_key("uecl");
    }
    if sn.contains("club world cup") || compn.contains("club world cup") {
        return find_by_key("fifa_cwc");
    }
    if sn.contains("intercontinental cup") && !sn.contains("u20") {
        return find_by_key("fifa_intercontinental");
    }
    if sn.contains("uefa super cup") || compn.contains("uefa super cup") {
        return find_by_key("uefa_super_cup");
    }

    // National teams.
    if sn.contains("world cup") || compn.contains("world cup") {
        if sn.contains("qualif") || compn.contains("qualif") {
            let confed = format!("{cn} {compn}");
            if confed.contains("europe") || confed.contains("uefa") {
                return find_by_key("wc_qual_uefa");
            }
            if confed.contains("south america") || confed.contains("conmebol") {
                return find_by_key("wc_qual_conmebol");
            }
            if confed.contains("north")
                || confed.contains("concacaf")
                || confed.contains("central america")
            {
                return find_by_key("wc_qual_concacaf");
            }
            if confed.contains("asia") || confed.contains("afc") {
                return find_by_key("wc_qual_afc");
            }
            if confed.contains("africa") || confed.contains("caf") {
                return find_by_key("wc_qual_caf");
            }
            if confed.contains("oceania") || confed.contains("ofc") {
                return find_by_key("wc_qual_ofc");
            }
            return None;
        }
        if cn == "world" || sn.starts_with("world cup") || compn == "world cup" {
            return find_by_key("world_cup");
        }
        return None;
    }
    if sn.contains("africa cup of nations") {
        return if sn.contains("qualif") {
            find_by_key("afcon_qual")
        } else {
            find_by_key("afcon")
        };
    }
    if sn.contains("asian cup") {
        return if sn.contains("qualif") {
            find_by_key("asian_cup_qual")
        } else {
            find_by_key("asian_cup")
        };
    }
    if sn.contains("european championship") || compn.contains("european championship") {
        return if sn.contains("qualif") {
            find_by_key("euro_qual")
        } else {
            find_by_key("euro")
        };
    }
    if sn.contains("nations league") && (cn.contains("europe") || compn.contains("uefa")) {
        return find_by_key("nations_league");
    }
    if sn.contains("copa america") {
        return find_by_key("copa_america");
    }
    if compn.contains("international friendl") || sn == "friendlies" {
        return find_by_key("intl_friendly");
    }

    // Domestic competitions by country.
    match cn.as_str() {
        "england" => {
            if base == "premier league" {
                return find_by_key("epl");
            }
            if base == "fa cup" {
                return find_by_key("fa_cup");
            }
            if base == "efl cup" || base == "carabao cup" || base == "league cup" {
                return find_by_key("efl_cup");
            }
            if base == "community shield" {
                return find_by_key("community_shield");
            }
            if base == "efl trophy" || base == "football league trophy" {
                return find_by_key("efl_trophy");
            }
            None
        }
        "spain" => {
            if base == "laliga" {
                return find_by_key("laliga");
            }
            if base == "copa del rey" {
                return find_by_key("copa_del_rey");
            }
            if base == "supercopa" || base == "super cup" || base == "spanish super cup" {
                return find_by_key("supercopa_espana");
            }
            None
        }
        "italy" => {
            if base == "serie a" {
                return find_by_key("seriea");
            }
            if base == "coppa italia" {
                return find_by_key("coppa_italia");
            }
            if base == "supercoppa" || base == "super cup" || base == "italian super cup" {
                return find_by_key("supercoppa_italiana");
            }
            None
        }
        "germany" => {
            if base == "bundesliga" {
                return find_by_key("bundesliga");
            }
            if base == "dfb pokal" {
                return find_by_key("dfb_pokal");
            }
            if base == "super cup" || base == "supercup" || base == "dfl supercup" {
                return find_by_key("dfl_supercup");
            }
            None
        }
        "france" => {
            if base == "ligue 1" {
                return find_by_key("ligue1");
            }
            if base == "coupe de france" {
                return find_by_key("coupe_de_france");
            }
            if base == "trophee des champions" || base == "super cup" {
                return find_by_key("trophee_des_champions");
            }
            None
        }
        _ => None,
    }
}
