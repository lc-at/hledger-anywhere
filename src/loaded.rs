//! What is loaded: the files, the journal hledger reads, and the folder they came from.
//!
//! These are one state and change together. A folder that outlives its files would make a
//! file of the same name from anywhere else look writable, and saving it would write over
//! the one on disk; account names that outlive their journal complete words it never had.
//!
//! The folder is a type parameter because it is a browser handle, and this is not a browser
//! module.

// Natively this module exists for its tests: the only code that uses it is
// wasm-gated, so its items look unused to `cargo test`'s build.
#![cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]

use crate::hledger::JournalFile;
use crate::journal;

pub struct Loaded<F> {
    files: Vec<JournalFile>,
    main: Option<String>,
    folder: Option<F>,
    accounts: Option<Vec<String>>,
    revision: u64,
}

impl<F> Default for Loaded<F> {
    fn default() -> Self {
        Loaded {
            files: Vec::new(),
            main: None,
            folder: None,
            accounts: None,
            revision: 0,
        }
    }
}

impl<F> Loaded<F> {
    pub fn files(&self) -> &[JournalFile] {
        &self.files
    }

    pub fn paths(&self) -> Vec<String> {
        self.files.iter().map(|file| file.path.clone()).collect()
    }

    pub fn contents(&self, path: &str) -> Option<&str> {
        self.files
            .iter()
            .find(|file| file.path == path)
            .map(|file| file.contents.as_str())
    }

    /// The path of the journal hledger reads, if any file looked like one.
    pub fn main(&self) -> Option<&str> {
        self.main.as_deref()
    }

    /// The folder these files can be written back to, if they came from one.
    pub fn folder(&self) -> Option<&F> {
        self.folder.as_ref()
    }

    pub fn folder_mut(&mut self) -> Option<&mut F> {
        self.folder.as_mut()
    }

    /// Load these files in place of whatever was loaded, and return the folder that was.
    pub fn replace(
        &mut self,
        files: Vec<JournalFile>,
        main: Option<String>,
        folder: Option<F>,
    ) -> Option<F> {
        self.files = files;
        self.main = main;
        self.changed();
        std::mem::replace(&mut self.folder, folder)
    }

    /// Read another of the loaded files. False when none is called that.
    pub fn read_from(&mut self, path: &str) -> bool {
        if self.contents(path).is_none() {
            return false;
        }
        self.main = Some(path.to_string());
        self.changed();
        true
    }

    /// Put one file's text in, whether or not a file has that path yet.
    pub fn put(&mut self, path: &str, contents: String) {
        match self.files.iter_mut().find(|file| file.path == path) {
            Some(file) => file.contents = contents,
            None => {
                self.files.push(JournalFile::new(path, contents));
                self.files.sort_by(|left, right| left.path.cmp(&right.path));
            }
        }
        self.changed();
    }

    /// Take in files a run wrote. Each one's path, size, and whether it replaced another.
    pub fn absorb(&mut self, incoming: &[JournalFile]) -> Vec<(String, usize, bool)> {
        let mut sizes = Vec::new();
        for file in incoming {
            let replaced = self.contents(&file.path).is_some();
            sizes.push((file.path.clone(), file.contents.len(), replaced));
            self.put(&file.path, file.contents.clone());
        }
        // A journal that arrived this way is a journal like any other.
        if self.main.is_none() {
            self.main = journal::choose_main(&self.files);
        }
        sizes
    }

    pub fn accounts(&self) -> Option<&[String]> {
        self.accounts.as_deref()
    }

    /// Changes whenever the files do, for work that outlives the borrow it started from.
    pub fn revision(&self) -> u64 {
        self.revision
    }

    /// Keep the account names, unless what they were read from has been replaced since.
    pub fn set_accounts(&mut self, names: Vec<String>, revision: u64) {
        if self.revision == revision {
            self.accounts = Some(names);
        }
    }

    fn changed(&mut self) {
        self.accounts = None;
        self.revision += 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn opened() -> Loaded<&'static str> {
        let mut loaded = Loaded::default();
        loaded.replace(
            vec![JournalFile::new("a.journal", "old"), JournalFile::new("b.journal", "b")],
            Some("a.journal".to_string()),
            Some("books"),
        );
        loaded
    }

    #[test]
    fn loading_something_else_lets_go_of_the_folder() {
        let mut loaded = opened();
        let sample = vec![JournalFile::new("a.journal", "sample")];
        assert_eq!(loaded.replace(sample, Some("a.journal".to_string()), None), Some("books"));
        assert_eq!(loaded.folder(), None, "a file of the same name is not the folder's");
        assert_eq!(loaded.contents("a.journal"), Some("sample"));
        assert_eq!(loaded.contents("b.journal"), None);
    }

    #[test]
    fn account_names_go_with_the_journal_they_came_from() {
        let names = || vec!["assets".to_string()];
        let mut loaded = opened();
        let changes: [fn(&mut Loaded<&'static str>); 4] = [
            |loaded| loaded.put("a.journal", "new".to_string()),
            |loaded| assert!(loaded.read_from("b.journal")),
            |loaded| drop(loaded.absorb(&[JournalFile::new("out.csv", "1")])),
            |loaded| {
                let _ = loaded.replace(Vec::new(), None, None);
            },
        ];
        for change in changes {
            let revision = loaded.revision();
            loaded.set_accounts(names(), revision);
            assert!(loaded.accounts().is_some());
            change(&mut loaded);
            assert_eq!(loaded.accounts(), None);
            loaded.set_accounts(names(), revision);
            assert_eq!(loaded.accounts(), None, "read before the change, so already stale");
        }
    }

    #[test]
    fn what_a_run_wrote_joins_or_replaces_what_is_loaded() {
        let mut loaded = opened();
        let written = [JournalFile::new("a.journal", "newer"), JournalFile::new("a.csv", "1,2")];
        assert_eq!(
            loaded.absorb(&written),
            [("a.journal".to_string(), 5, true), ("a.csv".to_string(), 3, false)]
        );
        assert_eq!(loaded.paths(), ["a.csv", "a.journal", "b.journal"]);
        assert_eq!(loaded.main(), Some("a.journal"));

        let mut empty: Loaded<()> = Loaded::default();
        empty.absorb(&[JournalFile::new("new.journal", "")]);
        assert_eq!(empty.main(), Some("new.journal"), "the first journal is the one to read");
    }

    #[test]
    fn only_a_loaded_file_can_be_read_from() {
        let mut loaded = opened();
        assert!(!loaded.read_from("missing.journal"));
        assert_eq!(loaded.main(), Some("a.journal"));
        assert!(loaded.read_from("b.journal"));
        assert_eq!(loaded.main(), Some("b.journal"));
        assert_eq!(loaded.folder(), Some(&"books"), "still the same folder");
    }
}
