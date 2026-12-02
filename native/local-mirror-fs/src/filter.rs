pub const DEFAULT_IGNORED_DIRS: &[&str] = &[
    "node_modules",
    "target",
    ".venv",
    "venv",
    "__pycache__",
    "dist",
    "build",
    ".next",
    ".nuxt",
    ".turbo",
    ".cache",
    ".gradle",
    "Pods",
    "DerivedData",
    "coverage",
    ".terraform",
    ".vite",
    ".parcel-cache",
    ".pnpm-store",
];

fn is_windows_git_short_name(upper: &str) -> bool {
    let Some(rest) = upper.strip_prefix("GIT~") else {
        return false;
    };
    !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit())
}

pub fn is_blocked_vcs_segment(segment: &str) -> bool {
    let without_ads = segment.split(':').next().unwrap_or("");
    let trimmed = without_ads.trim_end_matches(['.', ' ']);
    let upper = trimmed.to_ascii_uppercase();
    upper == ".GIT" || upper == ".HG" || upper == ".SVN" || is_windows_git_short_name(&upper)
}

pub fn is_ignored_file_name(name: &str) -> bool {
    if name.is_empty() {
        return true;
    }

    if is_blocked_vcs_segment(name) {
        return true;
    }

    name == ".DS_Store"
        || name == ".Spotlight-V100"
        || name == ".fseventsd"
        || name.starts_with("._")
        || name.starts_with(".#")
        || name.starts_with(".wino-stage-")
        || name.starts_with(".wino-case-")
        || name.starts_with(".wino-probe-")
        || (name.starts_with('#') && name.ends_with('#') && name.len() > 1)
        || name.ends_with('~')
        || name.ends_with(".swp")
        || name.ends_with(".swo")
        || name.ends_with("___jb_tmp___")
        || name.ends_with("___jb_old___")
}

pub fn is_default_ignored_dir(name: &str) -> bool {
    DEFAULT_IGNORED_DIRS.contains(&name)
}

pub fn is_ignored_dir_segment(name: &str, extra_ignored_dirs: &[String]) -> bool {
    is_blocked_vcs_segment(name)
        || is_default_ignored_dir(name)
        || extra_ignored_dirs.iter().any(|extra| extra == name)
}

pub fn is_ignored_relative_path(rel_path: &str, extra_ignored_dirs: &[String]) -> bool {
    if rel_path.is_empty() {
        return true;
    }

    let mut prev: Option<&str> = None;
    let segments: Vec<&str> = rel_path.split('/').collect();
    let last_idx = segments.len().saturating_sub(1);

    for (idx, segment) in segments.iter().enumerate() {
        if segment.is_empty() || *segment == "." || *segment == ".." {
            return true;
        }
        if is_blocked_vcs_segment(segment) {
            return true;
        }
        if prev == Some(".yarn") && *segment == "cache" {
            return true;
        }
        if idx < last_idx {
            if is_ignored_dir_segment(segment, extra_ignored_dirs) {
                return true;
            }
        } else if is_ignored_file_name(segment)
            || is_ignored_dir_segment(segment, extra_ignored_dirs)
        {
            return true;
        }
        prev = Some(segment);
    }

    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocks_vcs_directories_and_windows_aliases() {
        for name in [
            ".git",
            ".GIT",
            ".git.",
            ".git ",
            ".git::$DATA",
            "GIT~1",
            "git~2",
            ".hg",
            ".svn",
        ] {
            assert!(
                is_blocked_vcs_segment(name),
                "expected VCS block for {name}"
            );
            assert!(
                is_ignored_file_name(name),
                "expected file ignore for {name}"
            );
        }
        assert!(!is_blocked_vcs_segment(".gitignore"));
        assert!(!is_blocked_vcs_segment("github.ts"));
    }

    #[test]
    fn ignores_editor_temp_lock_and_os_metadata_files() {
        for name in [
            ".DS_Store",
            "._icon",
            ".Spotlight-V100",
            ".fseventsd",
            ".#app.ts",
            "#app.ts#",
            "app.ts~",
            "app.ts.swp",
            "app.ts.swo",
            "app.ts___jb_tmp___",
            "app.ts___jb_old___",
            ".wino-stage-1234",
            ".wino-case-5678",
            ".wino-probe-abcd",
            "",
        ] {
            assert!(is_ignored_file_name(name), "expected ignored file: {name}");
        }

        for keep in [
            "app.ts",
            ".env",
            ".env.local",
            ".gitignore",
            "README.md",
            "#",
        ] {
            assert!(!is_ignored_file_name(keep), "expected kept file: {keep}");
        }
    }

    #[test]
    fn ignores_default_heavy_dirs_and_nested_relative_paths() {
        for dir in [
            "node_modules",
            "target",
            ".venv",
            "venv",
            "__pycache__",
            "dist",
            "build",
            ".next",
            ".nuxt",
            ".turbo",
            ".cache",
            ".gradle",
            "Pods",
            "DerivedData",
            "coverage",
            ".terraform",
            ".vite",
            ".parcel-cache",
            ".pnpm-store",
        ] {
            assert!(is_default_ignored_dir(dir), "expected ignored dir: {dir}");
        }

        assert!(is_ignored_relative_path(
            "packages/app/node_modules/pkg/index.js",
            &[]
        ));
        assert!(is_ignored_relative_path(".yarn/cache/pkg.zip", &[]));
        assert!(is_ignored_relative_path("src/.#main.rs", &[]));
        assert!(is_ignored_relative_path(".git/index", &[]));
        assert!(is_ignored_relative_path(
            "datasets/large.bin",
            &["datasets".to_string()]
        ));
        assert!(!is_ignored_relative_path("src/main.rs", &[]));
        assert!(!is_ignored_relative_path(".env.local", &[]));
    }
}
