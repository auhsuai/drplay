use std::fs;
use std::path::Path;

fn valid_cache_key(kind: &str, key: &str) -> bool {
    let parts: Vec<&str> = key.split('/').collect();
    if parts.len() != 4 || parts[0] != kind {
        return false;
    }
    let source_id = parts[1];
    let version = parts[2];
    let file = parts[3];
    if source_id.is_empty() || source_id.contains('.') {
        return false;
    }
    let Some((size, md5)) = version.split_once('-') else {
        return false;
    };
    if size.parse::<u64>().is_err() || md5.is_empty() {
        return false;
    }
    if file.contains(".tmp-") {
        return false;
    }
    match kind {
        "pcm" => file
            .strip_suffix(".pcm")
            .map(|stem| !stem.is_empty() && stem.parse::<u64>().is_ok())
            .unwrap_or(false),
        "peaks" => file == "base.peaks.gz",
        "seek" => file == "seek-index.json",
        _ => false,
    }
}

pub(super) fn clean_and_collect_kind(
    dir: &Path,
    root: &Path,
    kind: &str,
    out: &mut Vec<(String, String, u64, std::time::SystemTime)>,
) {
    let Ok(read_dir) = fs::read_dir(dir) else {
        return;
    };
    for entry in read_dir.flatten() {
        let path = entry.path();
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if meta.is_dir() {
            let rel = path
                .strip_prefix(root)
                .ok()
                .map(|p| {
                    p.components()
                        .map(|c| c.as_os_str().to_string_lossy().to_string())
                        .collect::<Vec<_>>()
                        .join("/")
                })
                .unwrap_or_default();
            // Directory depth: kind/source or kind/source/version.
            let parts: Vec<&str> = rel.split('/').collect();
            let source_ok = parts
                .get(1)
                .map(|s| !s.is_empty() && !s.contains('.'))
                .unwrap_or(false);
            let valid_dir = match parts.len() {
                2 => source_ok,
                3 => {
                    source_ok
                        && parts[2]
                            .split_once('-')
                            .map(|(size, md5)| {
                                size.parse::<u64>().is_ok()
                                    && !md5.is_empty()
                                    && !md5.contains('.')
                            })
                            .unwrap_or(false)
                }
                _ => false,
            };
            if !valid_dir {
                let _ = fs::remove_dir_all(&path);
                continue;
            }
            clean_and_collect_kind(&path, root, kind, out);
            // Remove directory if cleanup left it empty.
            let _ = fs::remove_dir(&path);
        } else if meta.is_file() {
            let rel = match path.strip_prefix(root) {
                Ok(p) => p
                    .components()
                    .map(|c| c.as_os_str().to_string_lossy().to_string())
                    .collect::<Vec<_>>()
                    .join("/"),
                Err(_) => continue,
            };
            if valid_cache_key(kind, &rel) {
                let mtime = meta.modified().unwrap_or(std::time::UNIX_EPOCH);
                out.push((rel, kind.to_string(), meta.len(), mtime));
            } else {
                let _ = fs::remove_file(&path);
            }
        }
    }
}

pub(super) fn prune_empty_dirs(path: &Path, root: &Path) {
    let mut current = path.parent();
    while let Some(dir) = current {
        if dir == root || !dir.starts_with(root) {
            break;
        }
        if fs::remove_dir(dir).is_err() {
            break;
        }
        current = dir.parent();
    }
}
