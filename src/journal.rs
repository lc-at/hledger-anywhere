//! Choosing which uploaded file hledger should read.
//!
//! Pure: no browser, no engine. Uploading a folder of journal files raises a
//! question the user should not have to answer every time, *which one is the
//! journal?*, and getting it wrong produces hledger's "no such file" rather than
//! a report, so the rules are worth stating once and testing here rather than
//! being buried in the upload handler.
//!
//! Deciding this is only a default. `journal <path>` overrides it, and the
//! terminal always says which file it chose.

// Natively this module exists for its tests: the only code that uses it is
// wasm-gated, so its items look unused to `cargo test`'s build.
#![cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]

use crate::hledger::JournalFile;

/// Names hledger's own tooling looks for, in preference order.
const CONVENTIONAL_NAMES: [&str; 3] = ["hledger.journal", ".hledger.journal", "hledger.hledger"];

fn is_journal_path(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    lower.ends_with(".journal") || lower.ends_with(".hledger") || lower.ends_with(".j")
}

fn basename(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

fn depth(path: &str) -> usize {
    path.matches('/').count()
}

/// The paths a journal's `include` directives mention.
///
/// Deliberately loose: an `include` line's operand is taken as written, comments
/// stripped. It only has to be good enough to tell a root journal from a leaf.
fn includes(contents: &str) -> Vec<String> {
    contents
        .lines()
        .filter_map(|line| {
            let line = line.split(';').next().unwrap_or("").trim();
            let rest = line.strip_prefix("include")?;
            // `include` must be the whole word: `included` is not a directive.
            if !rest.starts_with(char::is_whitespace) {
                return None;
            }
            let target = rest.trim().trim_matches('"');
            (!target.is_empty()).then(|| target.to_string())
        })
        .collect()
}

fn names_file(target: &str, file: &str) -> bool {
    let target = target.trim_start_matches("./");
    let file = file.trim_start_matches("./");
    target == file || target == basename(file) || file.ends_with(&format!("/{target}"))
}

/// Choose the journal to read from the uploaded files.
///
/// In order: the file that includes the most other uploaded files (a multi-file
/// setup's root is the one that pulls the rest in); a conventional name; the only
/// journal-shaped file; the shallowest of several with anything in it. `None` means nothing uploaded
/// looks like a journal at all, which the caller reports rather than guessing.
pub fn choose_main(files: &[JournalFile]) -> Option<String> {
    let mut journals: Vec<&JournalFile> = files
        .iter()
        .filter(|file| is_journal_path(&file.path))
        .collect();
    if journals.is_empty() {
        return None;
    }
    if journals.len() == 1 {
        return Some(journals[0].path.clone());
    }

    // Shallowest first, then alphabetically, so every later rule is deterministic.
    journals.sort_by(|left, right| {
        depth(&left.path)
            .cmp(&depth(&right.path))
            .then_with(|| left.path.cmp(&right.path))
    });

    let mut best: Option<(usize, &JournalFile)> = None;
    for file in &journals {
        let score = includes(&file.contents)
            .iter()
            .filter(|target| {
                journals
                    .iter()
                    .any(|other| other.path != file.path && names_file(target, &other.path))
            })
            .count();
        if score > 0 && best.is_none_or(|(best_score, _)| score > best_score) {
            best = Some((score, file));
        }
    }
    if let Some((_, file)) = best {
        return Some(file.path.clone());
    }

    for name in CONVENTIONAL_NAMES {
        if let Some(file) = journals.iter().find(|file| basename(&file.path) == name) {
            return Some(file.path.clone());
        }
    }

    // An empty file is loaded so that an `include` of it works, not to be read itself.
    let written = journals.iter().find(|file| !file.contents.trim().is_empty());
    Some(written.unwrap_or(&journals[0]).path.clone())
}

/// A file's bytes as text, or why it cannot be mounted.
///
/// Strict, because a mounted file may be saved back: a lossy reading would be written over
/// bytes nobody asked to change. A byte order mark is dropped, as a browser's own decoder
/// does, since hledger would read it as part of the first line.
pub fn decode(bytes: Vec<u8>) -> Result<String, String> {
    if bytes.contains(&0) {
        return Err("looks like a binary file".to_string());
    }
    let text = String::from_utf8(bytes)
        .map_err(|_| "not UTF-8 text, so convert it to UTF-8 first".to_string())?;
    Ok(match text.strip_prefix('\u{feff}') {
        Some(rest) => rest.to_string(),
        None => text,
    })
}

/// Whether a path goes through a directory whose name starts with a dot.
///
/// Those belong to tools rather than to the books, and `.git` alone can be past every limit
/// on what is mounted. A dotfile is not one: `.hledger.journal` is a journal.
pub fn in_hidden_directory(path: &str) -> bool {
    path.rsplit_once('/')
        .is_some_and(|(directories, _)| directories.split('/').any(|name| name.starts_with('.')))
}

/// Drop the picked directory's own name from every path.
///
/// `webkitRelativePath` includes the directory the user chose, so a pick of
/// `~/books` yields `books/hledger.journal`. Reports read better, and
/// `journal <path>` stays short, if paths are relative to what was actually
/// chosen rather than repeating the folder name.
///
/// Only stripped when *every* file agrees on the first component, which is what
/// distinguishes a chosen folder from a set of files that happen to share a
/// prefix.
pub fn strip_common_root(files: &mut [JournalFile]) {
    let Some(prefix) = files
        .iter()
        .map(|file| file.path.split_once('/').map(|(head, _)| head.to_string()))
        .collect::<Option<Vec<_>>>()
        .and_then(|heads| {
            let first = heads.first()?.clone();
            heads.iter().all(|head| *head == first).then_some(first)
        })
    else {
        return;
    };

    let prefix_with_slash = format!("{prefix}/");
    for file in files.iter_mut() {
        if let Some(rest) = file.path.strip_prefix(&prefix_with_slash) {
            file.path = rest.to_string();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn file(path: &str, contents: &str) -> JournalFile {
        JournalFile::new(path, contents)
    }

    #[test]
    fn only_text_that_can_be_written_back_unchanged_is_mounted() {
        assert_eq!(decode("Café ☕\n".into()).as_deref(), Ok("Café ☕\n"));
        assert_eq!(decode(b"\xef\xbb\xbf2026-01-01 x".to_vec()).as_deref(), Ok("2026-01-01 x"));
        // `Café` as Latin-1 writes it.
        let refused = decode(b"Caf\xe9".to_vec()).expect_err("not UTF-8");
        assert!(refused.contains("UTF-8"), "{refused}");
        // NUL is valid UTF-8, so it needs a refusal of its own.
        assert_eq!(decode(b"not\0journal".to_vec()), Err("looks like a binary file".to_string()));
    }

    #[test]
    fn a_tools_directory_is_not_part_of_the_books() {
        assert!(in_hidden_directory(".git/config"));
        assert!(in_hidden_directory("2024/.cache/old.journal"));
        assert!(!in_hidden_directory(".hledger.journal"));
        assert!(!in_hidden_directory("2024/.hledger.journal"));
    }

    #[test]
    fn a_single_journal_needs_no_guessing() {
        let files = [file("books.journal", ""), file("notes.txt", "x")];
        assert_eq!(choose_main(&files).as_deref(), Some("books.journal"));
    }

    #[test]
    fn an_empty_journal_is_the_last_one_to_guess() {
        let files = [file("2027.journal", "\n"), file("round.journal", "2026-01-01 x\n")];
        assert_eq!(choose_main(&files).as_deref(), Some("round.journal"));
        let empty = [file("a.journal", ""), file("b.journal", "")];
        assert_eq!(choose_main(&empty).as_deref(), Some("a.journal"));
    }

    #[test]
    fn the_root_of_an_include_graph_wins_over_its_leaves() {
        // The root is the file that pulls the others in, whatever it is called.
        let files = [
            file("2024.journal", "2024-01-01 x\n    a  1\n    b  -1\n"),
            file("root.journal", "include 2024.journal\ninclude 2025.journal\n"),
            file("2025.journal", "2025-01-01 y\n    a  1\n    b  -1\n"),
        ];
        assert_eq!(choose_main(&files).as_deref(), Some("root.journal"));
    }

    #[test]
    fn an_include_matches_a_bare_name_or_a_relative_path() {
        let files = [
            file("books/2024.journal", ""),
            file("root.journal", "include books/2024.journal\n"),
        ];
        assert_eq!(choose_main(&files).as_deref(), Some("root.journal"));

        let files = [
            file("books/2024.journal", ""),
            file("root.journal", "include 2024.journal\n"),
        ];
        assert_eq!(choose_main(&files).as_deref(), Some("root.journal"));
    }

    #[test]
    fn included_is_not_an_include_directive() {
        let files = [
            file("a.journal", "included b.journal\n"),
            file("b.journal", ""),
            file("hledger.journal", ""),
        ];
        // No real include, so the conventional name is what decides.
        assert_eq!(choose_main(&files).as_deref(), Some("hledger.journal"));
    }

    #[test]
    fn a_conventional_name_beats_an_arbitrary_one() {
        let files = [file("aaa.journal", ""), file("hledger.journal", "")];
        assert_eq!(choose_main(&files).as_deref(), Some("hledger.journal"));
    }

    #[test]
    fn otherwise_the_shallowest_journal_wins_deterministically() {
        let files = [
            file("books/deep/2024.journal", ""),
            file("books/2025.journal", ""),
        ];
        assert_eq!(choose_main(&files).as_deref(), Some("books/2025.journal"));

        // Same depth: alphabetical, so the answer never changes between runs.
        let files = [file("b.journal", ""), file("a.journal", "")];
        assert_eq!(choose_main(&files).as_deref(), Some("a.journal"));
    }

    #[test]
    fn nothing_journal_shaped_means_no_guess() {
        let files = [file("notes.txt", "x"), file("data.csv", "a,b")];
        assert_eq!(choose_main(&files), None);
        assert_eq!(choose_main(&[]), None);
    }

    #[test]
    fn a_chosen_directorys_own_name_is_stripped_from_every_path() {
        let mut files = [
            file("books/hledger.journal", ""),
            file("books/2025.journal", ""),
            file("books/prices/2025.csv", "date,amount\n"),
        ];
        strip_common_root(&mut files);
        assert_eq!(
            files.iter().map(|file| file.path.as_str()).collect::<Vec<_>>(),
            ["hledger.journal", "2025.journal", "prices/2025.csv"]
        );
    }

    #[test]
    fn nothing_is_stripped_when_the_first_components_differ() {
        // Files picked individually, or a folder whose files disagree: stripping
        // would be guessing, and the paths would stop meaning anything.
        let mut files = [file("books/a.journal", ""), file("notes/b.journal", "")];
        strip_common_root(&mut files);
        assert_eq!(files[0].path, "books/a.journal");
        assert_eq!(files[1].path, "notes/b.journal");

        // A file at the root has no first component to agree on.
        let mut files = [file("a.journal", ""), file("books/b.journal", "")];
        strip_common_root(&mut files);
        assert_eq!(files[0].path, "a.journal");
        assert_eq!(files[1].path, "books/b.journal");
    }

    #[test]
    fn every_hledger_journal_extension_is_recognised() {
        assert!(is_journal_path("a.journal"));
        assert!(is_journal_path("a.hledger"));
        assert!(is_journal_path("a.j"));
        assert!(is_journal_path("A.JOURNAL"));
        assert!(!is_journal_path("a.journal.bak"));
        assert!(!is_journal_path("journal"));
    }
}
