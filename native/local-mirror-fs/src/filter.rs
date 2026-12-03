const IGNORED_DIRS: &str = "node_modules target .venv venv __pycache__ dist build .next .nuxt .turbo .cache .gradle Pods DerivedData coverage .terraform .vite .parcel-cache .pnpm-store";

pub fn is_blocked_vcs_segment(seg: &str) -> bool {
    let b = seg
        .split(':')
        .next()
        .unwrap_or("")
        .trim_end_matches(['.', ' '])
        .to_ascii_uppercase();
    matches!(b.as_str(), ".GIT" | ".HG" | ".SVN")
        || b.strip_prefix("GIT~")
            .is_some_and(|r| !r.is_empty() && r.bytes().all(|c| c.is_ascii_digit()))
}

pub fn is_ignored_file_name(n: &str) -> bool {
    n.is_empty()
        || is_blocked_vcs_segment(n)
        || matches!(n, ".DS_Store" | ".Spotlight-V100" | ".fseventsd")
        || ["._", ".#", ".wino-stage-", ".wino-case-", ".wino-probe-"]
            .iter()
            .any(|p| n.starts_with(p))
        || (n.starts_with('#') && n.ends_with('#') && n.len() > 1)
        || ["~", ".swp", ".swo", "___jb_tmp___", "___jb_old___"]
            .iter()
            .any(|s| n.ends_with(s))
}

pub fn is_ignored_dir_segment(n: &str, extra: &[String]) -> bool {
    is_blocked_vcs_segment(n)
        || IGNORED_DIRS.split(' ').any(|d| d == n)
        || extra.iter().any(|e| e == n)
}

pub fn is_ignored_dir(pfx: &str, n: &str, extra: &[String]) -> bool {
    is_ignored_dir_segment(n, extra) || (pfx == ".yarn" && n == "cache")
}

pub fn is_ignored_relative_path(rel: &str, extra: &[String]) -> bool {
    let (mut prev, mut it) = ("", rel.split('/').peekable());
    if rel.is_empty() {
        return true;
    }
    while let Some(seg) = it.next() {
        if seg.is_empty()
            || matches!(seg, "." | "..")
            || is_ignored_dir(prev, seg, extra)
            || (it.peek().is_none() && is_ignored_file_name(seg))
        {
            return true;
        }
        prev = seg;
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn filters_vcs_temp_and_heavy_paths() {
        for s in ".git .GIT. .git::$DATA GIT~1 .hg .svn".split(' ') {
            assert!(is_blocked_vcs_segment(s));
        }
        for s in ".DS_Store ._a .#a #a# a~ a.swp a___jb_tmp___ .wino-stage-1".split(' ') {
            assert!(is_ignored_file_name(s));
        }
        assert!(is_ignored_file_name(""));
        for s in "app.ts .env .gitignore #".split(' ') {
            assert!(!is_ignored_file_name(s));
        }
        assert!(is_ignored_relative_path("pkg/node_modules/a/i.js", &[]));
        assert!(is_ignored_relative_path(".yarn/cache/a.zip", &[]));
        assert!(is_ignored_relative_path(
            "datasets/a.bin",
            &["datasets".into()]
        ));
        assert!(!is_ignored_relative_path("src/main.rs", &[]));
    }
}
