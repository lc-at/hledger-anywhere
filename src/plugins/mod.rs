//! Plugins: commands the app does not implement itself, loaded at runtime.
//!
//! A plugin is not compiled in. A **repository** is a manifest, fetched by URL or path,
//! listing plugins with the words they answer to, how they read in the help, what they
//! add to completion, and the module that implements them. The module is imported the
//! first time one of its commands is run, so a repository that is installed but unused
//! costs nothing and runs no code.
//!
//! The manifest is authoritative for everything the app needs before running anything:
//!
//! ```json
//! {
//!   "manifest": 1,
//!   "name": "examples",
//!   "plugins": [
//!     {
//!       "name": "chart",
//!       "group": "Reports",
//!       "summary": "open a balance chart in a window",
//!       "completes": ["balance", "expenses"],
//!       "module": "./chart.js",
//!       "themes": [
//!         {"name": "midnight", "colors": {"background": "#0b1021", "accent": "#7aa2f7"}}
//!       ]
//!     }
//!   ]
//! }
//! ```
//!
//! A plugin module exports `run(arguments, host)`, where `host` is the app's own API:
//! `host.hledger(command)` to run a read-only hledger command, `host.say(text)` to
//! print, `host.window(title)` to open a window before an `await`, `host.setting(key)`
//! and `host.remember(key, value)` for its own settings. See `docs/plugins.md`.
//!
//! What this module holds is the registry: what is installed, what it claims, and the
//! rules that keep the answers honest. Fetching, importing and running live in
//! [`loader`], which is the wasm side of the same thing.

// Natively only the tests read most of this: the registry is driven by the wasm app.
#![cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]

use serde::Deserialize;
use std::collections::BTreeMap;

use crate::terminal;

/// The manifest format this app reads. A manifest without a number is the first one.
const MANIFEST_VERSION: u32 = 1;

/// Where a plugin is filed in the help when it does not say.
const DEFAULT_GROUP: &str = "Plugins";

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
pub struct ThemeInfo {
    pub name: String,
    /// Colours by role: `background`, `foreground`, `cursor`, `accent`, `dim`.
    /// A colour the app does not recognise is ignored rather than refused, so a theme
    /// written for a later version still applies what it can.
    #[serde(default)]
    pub colors: BTreeMap<String, String>,
}

/// What a plugin says about itself, from its repository's manifest.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
pub struct PluginInfo {
    /// The word that invokes it.
    pub name: String,
    #[serde(default)]
    pub group: String,
    #[serde(default)]
    pub summary: String,
    /// Extra words it adds to completion, such as the arguments it expects.
    #[serde(default)]
    pub completes: Vec<String>,
    /// The word with its arguments, as `chart?` shows it. Falls back to the name.
    #[serde(default)]
    pub usage: String,
    /// The paragraph `chart?` prints. Falls back to the summary, so a repository that
    /// predates per-command help still gets a page rather than nothing.
    #[serde(default)]
    pub help: String,
    /// Further sections of the page, each a heading over forms and what they do: the
    /// presets a command offers, the keys of a window it opens.
    #[serde(default)]
    pub sections: Vec<HelpSection>,
    /// Commands worth trying, shown last, under Examples, as the app's own pages do.
    #[serde(default)]
    pub examples: Vec<(String, String)>,
    #[serde(default)]
    pub themes: Vec<ThemeInfo>,
    /// The module that implements it, as the manifest named it.
    #[serde(default)]
    pub module: String,
    /// The repository it came from, filled in when the manifest is installed.
    #[serde(default)]
    pub repository: String,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq)]
pub struct HelpSection {
    pub title: String,
    #[serde(default)]
    pub rows: Vec<(String, String)>,
}

impl PluginInfo {
    pub fn group_or_default(&self) -> &str {
        if self.group.trim().is_empty() {
            DEFAULT_GROUP
        } else {
            self.group.trim()
        }
    }
}

/// A repository's manifest, as far as the app reads it.
#[derive(Clone, Debug, Deserialize)]
pub struct Manifest {
    #[serde(default = "first_version")]
    pub manifest: u32,
    #[serde(default)]
    pub name: String,
    /// Themes the repository offers itself, whatever its plugins do.
    ///
    /// A theme is app-wide, so tying every one of them to a command would be wrong: a
    /// colour scheme is not part of whatever plugin happens to ship beside it.
    #[serde(default)]
    pub themes: Vec<ThemeInfo>,
    #[serde(default)]
    pub plugins: Vec<PluginInfo>,
}

fn first_version() -> u32 {
    1
}

/// What happened when a manifest was installed.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Installed {
    /// The plugin names that are now available.
    pub registered: Vec<String>,
    /// Plugins that could not be used, and why. One bad entry in a manifest does not cost
    /// the user the rest of the repository.
    pub refused: Vec<String>,
}

/// The plugins available this session, in the order they were registered.
#[derive(Debug, Default)]
pub struct Registry {
    plugins: Vec<PluginInfo>,
    /// Themes a repository offered, with the repository and the label the listing shows.
    themes: Vec<(String, String, ThemeInfo)>,
}

impl Registry {
    /// Read a manifest and take the plugins it offers.
    ///
    /// A manifest that is not readable is an error, because the user named that
    /// repository and deserves to know it is not one. A plugin inside a readable manifest
    /// that cannot be used is refused with a reason, and does not stop the rest.
    pub fn install(&mut self, manifest_json: &str, repository: &str) -> Result<Installed, String> {
        let manifest: Manifest = serde_json::from_str(manifest_json)
            .map_err(|error| format!("that is not a plugin manifest: {error}"))?;

        if manifest.manifest != MANIFEST_VERSION {
            return Err(format!(
                "the manifest is version {}, and this app reads version {MANIFEST_VERSION}",
                manifest.manifest
            ));
        }

        if manifest.plugins.is_empty() && manifest.themes.is_empty() {
            return Err(format!(
                "the manifest at {repository} lists no plugins and no themes"
            ));
        }

        // Read again rather than added to: a repository that is reloaded should not end up
        // offering everything twice. Its plugins are dropped the way its themes are, so a
        // manifest that renamed or dropped one leaves no stale copy beside the new one.
        // A name another source already holds is not this repository's to replace, and is
        // still refused below, exactly as before.
        self.themes.retain(|(from, _, _)| from != repository);
        self.plugins.retain(|plugin| plugin.repository != repository);
        let label = if manifest.name.trim().is_empty() {
            repository.to_string()
        } else {
            manifest.name.trim().to_string()
        };
        for theme in manifest.themes {
            self.themes
                .push((repository.to_string(), label.clone(), theme));
        }

        let mut installed = Installed::default();
        for mut plugin in manifest.plugins {
            plugin.repository = repository.to_string();
            if let Err(reason) = self.check(&plugin) {
                installed.refused.push(format!("{}: {reason}", plugin.name));
                continue;
            }
            installed.registered.push(plugin.name.clone());
            self.plugins.push(plugin);
        }
        Ok(installed)
    }

    /// Why a plugin cannot be registered, if it cannot.
    ///
    /// The rules exist because a plugin's word is a word the user types: it has to be one
    /// word, it cannot be a word the app answers to itself, and nothing can be claimed
    /// twice. Shadowing one of hledger's commands is allowed, since that is a plugin's
    /// business, and [`Registry::shadowed`] reports it so the listing can say so.
    fn check(&self, plugin: &PluginInfo) -> Result<(), String> {
        let name = plugin.name.trim();
        if name.is_empty() {
            return Err("it has no name".to_string());
        }
        if name.contains(char::is_whitespace) {
            return Err(format!("{name} is more than one word"));
        }
        if plugin.summary.trim().is_empty() {
            return Err(format!("{name} has no summary for the help"));
        }
        if terminal::COMMANDS.contains(&name) {
            return Err(format!("{name} is one of the app's own commands"));
        }
        if self.find(name).is_some() {
            return Err(format!("{name} is already provided by another plugin"));
        }
        Ok(())
    }

    pub fn find(&self, name: &str) -> Option<&PluginInfo> {
        self.plugins.iter().find(|plugin| plugin.name == name)
    }

    pub fn owner(&self, line: &str) -> Option<&PluginInfo> {
        let (head, _) = terminal::split_first_token(line);
        self.find(&head)
    }

    pub fn remove_repository(&mut self, repository: &str) -> usize {
        let before = self.plugins.len();
        self.plugins.retain(|plugin| plugin.repository != repository);
        self.themes.retain(|(from, _, _)| from != repository);
        before - self.plugins.len()
    }

    /// The repositories that gave this visit a plugin or a theme.
    pub fn repositories(&self) -> Vec<&str> {
        let mut seen: Vec<&str> = Vec::new();
        let plugins = self.plugins.iter().map(|plugin| plugin.repository.as_str());
        let themes = self.themes.iter().map(|(from, _, _)| from.as_str());
        for repository in plugins.chain(themes) {
            if !repository.is_empty() && !seen.contains(&repository) {
                seen.push(repository);
            }
        }
        seen
    }

    pub fn listing(&self) -> Vec<(&str, &str, &str)> {
        self.plugins
            .iter()
            .map(|plugin| {
                (
                    plugin.name.as_str(),
                    plugin.summary.as_str(),
                    plugin.repository.as_str(),
                )
            })
            .collect()
    }

    /// A plugin's line in the help: the word, the group it asks for, and what it does.
    pub fn help_entries(&self) -> Vec<(&str, &str, &str)> {
        self.plugins
            .iter()
            .map(|plugin| {
                (
                    plugin.name.as_str(),
                    plugin.group_or_default(),
                    plugin.summary.as_str(),
                )
            })
            .collect()
    }

    /// Every theme offered, with the repository or plugin it came from.
    ///
    /// A repository's own themes come first, then the ones a plugin declared for itself.
    pub fn themes(&self) -> Vec<(&str, &ThemeInfo)> {
        let mut themes: Vec<(&str, &ThemeInfo)> = self
            .themes
            .iter()
            .map(|(_, label, theme)| (label.as_str(), theme))
            .collect();
        themes.extend(self.plugins.iter().flat_map(|plugin| {
            plugin
                .themes
                .iter()
                .map(move |theme| (plugin.name.as_str(), theme))
        }));
        themes
    }

    /// The theme with this name, and where it came from, if a plugin offers one.
    pub fn theme(&self, name: &str) -> Option<(&str, &ThemeInfo)> {
        self.themes().into_iter().find(|(_, theme)| theme.name == name)
    }

    /// Plugins whose word is also one of hledger's, worth saying out loud.
    pub fn shadowed(&self) -> Vec<&str> {
        self.plugins
            .iter()
            .filter(|plugin| terminal::HLEDGER_COMMANDS.contains(&plugin.name.as_str()))
            .map(|plugin| plugin.name.as_str())
            .collect()
    }

    pub fn len(&self) -> usize {
        self.plugins.len()
    }
}

pub mod loader;
pub mod refresh;

#[cfg(test)]
mod tests {
    use super::*;

    // A raw string with two hashes: the manifest holds colours like "#0b1021", and
    // `"#` would end a one-hash raw string in the middle of one.
    const EXAMPLE: &str = r##"{
        "manifest": 1,
        "name": "examples",
        "plugins": [
            {
                "name": "chart",
                "group": "Reports",
                "summary": "open a balance chart in a window",
                "completes": ["balance", "expenses"],
                "module": "./chart.js",
                "themes": [
                    {"name": "midnight", "colors": {"background": "#0b1021", "accent": "#7aa2f7"}}
                ]
            }
        ]
    }"##;

    fn registry() -> Registry {
        let mut registry = Registry::default();
        registry
            .install(EXAMPLE, "https://example.invalid/plugins.json")
            .expect("a good manifest");
        registry
    }

    #[test]
    fn a_manifest_of_a_later_version_is_refused_rather_than_misread() {
        let mut registry = Registry::default();
        let of = |version: &str| format!(r#"{{{version}"plugins": [{{"name": "a", "summary": "b"}}]}}"#);
        let refused = registry.install(&of(r#""manifest": 2, "#), "./p.json").expect_err("later");
        assert!(refused.contains("version 2"), "{refused}");
        assert_eq!(registry.len(), 0);
        for version in ["", r#""manifest": 1, "#] {
            registry.install(&of(version), "./p.json").expect("the version this app reads");
        }
    }

    #[test]
    fn the_listing_names_each_plugin_its_summary_and_where_it_came_from() {
        let registry = registry();
        let listing = registry.listing();
        assert_eq!(listing.len(), 1);
        let (name, summary, repository) = listing[0];
        assert_eq!(name, "chart");
        assert!(!summary.is_empty());
        assert_eq!(repository, "https://example.invalid/plugins.json");
    }

    #[test]
    fn the_bundled_manifest_reads_and_every_page_in_it_is_terminal_text() {
        // The manifest that ships is the one people meet first, so its help pages are held
        // to the same rules as the app's own: no backticks, no em dashes, no line past the
        // terminal, and a page for every plugin that is more than its summary.
        let mut registry = Registry::default();
        registry
            .install(include_str!("../../assets/plugins/plugins.json"), "/plugins/plugins.json")
            .expect("the bundled manifest");
        assert!(registry.len() >= 2);
        for (name, _, _) in registry.listing() {
            let plugin = registry.find(name).expect("listed plugins are found");
            assert!(!plugin.sections.is_empty(), "{name} has no sections on its page");
            for width in [60, 100] {
                let page = crate::terminal::plain(&crate::help::plugin_page(plugin, width));
                assert!(!page.contains('`') && !page.contains('\u{2014}'), "{name}: {page}");
                for line in page.lines() {
                    assert!(line.chars().count() <= width, "{name} at {width}: {line:?}");
                }
            }
        }
    }

    #[test]
    fn a_manifest_installs_the_plugins_it_lists() {
        let registry = registry();
        assert_eq!(registry.len(), 1);

        let chart = registry.find("chart").expect("chart");
        assert_eq!(chart.summary, "open a balance chart in a window");
        assert_eq!(chart.group_or_default(), "Reports");
        assert_eq!(chart.repository, "https://example.invalid/plugins.json");
        assert_eq!(chart.module, "./chart.js");

        // The manifest is authoritative for everything the app needs before running
        // anything: completion, help, and who owns the word.
        assert_eq!(chart.completes, vec!["balance", "expenses"]);
        assert_eq!(
            registry.help_entries(),
            vec![("chart", "Reports", "open a balance chart in a window")]
        );
        assert_eq!(
            registry
                .owner("chart balance -M")
                .map(|plugin| plugin.name.as_str()),
            Some("chart")
        );
        assert!(registry.owner("charting").is_none());
        assert!(registry.owner("balance").is_none());
        assert_eq!(
            registry.repositories(),
            vec!["https://example.invalid/plugins.json"]
        );
    }

    #[test]
    fn a_plugin_may_offer_themes() {
        let registry = registry();
        assert_eq!(registry.themes().len(), 1);
        assert_eq!(registry.themes()[0].0, "chart");
        let (from, theme) = registry.theme("midnight").expect("the theme");
        assert_eq!(from, "chart");
        assert_eq!(theme.colors["background"], "#0b1021");
        assert!(registry.theme("no-such-theme").is_none());
    }

    #[test]
    fn a_repository_may_offer_themes_of_its_own() {
        // A colour scheme is not part of whichever plugin happens to ship beside it.
        let mut registry = Registry::default();
        registry
            .install(
                r##"{
                    "name": "hledger-anywhere plugins",
                    "themes": [
                        {"name": "gruvbox", "colors": {"background": "#282828"}}
                    ],
                    "plugins": [{"name": "chart", "summary": "chart"}]
                }"##,
                "/plugins/plugins.json",
            )
            .expect("a readable manifest");
        assert_eq!(registry.themes().len(), 1);
        assert_eq!(registry.themes()[0].0, "hledger-anywhere plugins");
        assert_eq!(
            registry.theme("gruvbox").expect("the theme").1.colors["background"],
            "#282828"
        );
        // And both kinds reach the same listing, the repository's first.
        let mut both = Registry::default();
        both.install(
            r##"{"name": "one", "themes": [{"name": "a"}]}"##,
            "/one/plugins.json",
        )
        .expect("themes only");
        both.install(
            r##"{"plugins": [{"name": "chart", "summary": "chart", "themes": [{"name": "b"}]}]}"##,
            "/two/plugins.json",
        )
        .expect("a plugin theme");
        let names: Vec<&str> = both.themes().into_iter().map(|(_, theme)| theme.name.as_str()).collect();
        assert_eq!(names, vec!["a", "b"]);

        // A repository that is reloaded offers its themes once, and removing it takes them.
        assert!(both.repositories().contains(&"/one/plugins.json"), "themes are enough to be listed");
        assert_eq!(both.remove_repository("/one/plugins.json"), 0);
        assert_eq!(both.themes().len(), 1);
        assert_eq!(both.repositories(), vec!["/two/plugins.json"]);
        both.install(r##"{"name": "one", "themes": [{"name": "a"}]}"##, "/one/plugins.json")
            .expect("reloaded");
        both.install(r##"{"name": "one", "themes": [{"name": "a"}]}"##, "/one/plugins.json")
            .expect("reloaded again");
        assert_eq!(both.themes().len(), 2);
    }

    #[test]
    fn a_manifest_with_nothing_in_it_says_so() {
        let mut registry = Registry::default();
        let error = registry
            .install(r#"{"name": "empty"}"#, "/empty/plugins.json")
            .expect_err("nothing to install");
        assert!(error.contains("no plugins and no themes"), "{error}");
    }

    #[test]
    fn a_plugin_that_cannot_work_is_refused_without_losing_the_rest() {
        let manifest = r#"{
            "plugins": [
                {"name": "good", "summary": "fine"},
                {"name": "", "summary": "nameless"},
                {"name": "two words", "summary": "not a word"},
                {"name": "quiet"},
                {"name": "upload", "summary": "the app owns this one"},
                {"name": "good", "summary": "again"}
            ]
        }"#;
        let mut registry = Registry::default();
        let installed = registry
            .install(manifest, "https://example.invalid/p.json")
            .expect("a readable manifest");
        assert_eq!(installed.registered, vec!["good"]);
        assert_eq!(installed.refused.len(), 5, "{:?}", installed.refused);
        // A plugin with no group is filed under the default rather than nowhere.
        assert_eq!(
            registry.find("good").expect("good").group_or_default(),
            "Plugins"
        );
    }

    #[test]
    fn a_manifest_that_is_not_one_is_an_error() {
        let mut registry = Registry::default();
        let error = registry
            .install("not json", "https://example.invalid/p.json")
            .expect_err("not a manifest");
        assert!(error.contains("not a plugin manifest"), "{error}");
        assert_eq!(registry.len(), 0);

        // A readable manifest with nothing in it is not worth installing either.
        let error = registry
            .install("{\"plugins\": []}", "https://example.invalid/p.json")
            .expect_err("nothing to install");
        assert!(error.contains("lists no plugins and no themes"), "{error}");
    }

    #[test]
    fn removing_a_repository_takes_its_plugins_with_it() {
        let mut registry = registry();
        registry
            .install(
                r#"{"plugins": [{"name": "other", "summary": "another"}]}"#,
                "https://example.invalid/other.json",
            )
            .expect("a second repository");
        assert_eq!(registry.len(), 2);

        assert_eq!(
            registry.remove_repository("https://example.invalid/other.json"),
            1
        );
        assert_eq!(registry.len(), 1);
        assert!(registry.find("other").is_none());
        assert!(registry.find("chart").is_some());
        // Removing what is not installed changes nothing, and is not an error.
        assert_eq!(
            registry.remove_repository("https://example.invalid/other.json"),
            0
        );
    }

    #[test]
    fn installing_a_repository_again_replaces_what_it_gave() {
        // The manifest is authoritative for what a repository offers, so reading it again
        // replaces the old plugins rather than leaving them beside the new ones: a rename
        // takes the old word away, and a summary that changed is the one on screen.
        let url = "https://example.invalid/p.json";
        let mut registry = Registry::default();
        registry
            .install(
                r#"{"plugins": [
                    {"name": "oldname", "summary": "before the rename"},
                    {"name": "kept", "summary": "unchanged by the rename"}
                ]}"#,
                url,
            )
            .expect("the first read");
        let installed = registry
            .install(
                r#"{"plugins": [
                    {"name": "newname", "summary": "after the rename"},
                    {"name": "kept", "summary": "the same word, said better"}
                ]}"#,
                url,
            )
            .expect("the second read");
        assert_eq!(installed.registered, vec!["newname", "kept"]);
        assert!(installed.refused.is_empty(), "{:?}", installed.refused);
        assert!(
            registry.find("oldname").is_none(),
            "the renamed plugin is still registered"
        );
        assert_eq!(
            registry.find("kept").expect("kept").summary,
            "the same word, said better"
        );
        assert_eq!(registry.find("newname").expect("newname").repository, url);
        assert_eq!(registry.len(), 2);
        assert_eq!(registry.repositories(), vec![url]);
    }

    #[test]
    fn reading_a_repository_again_leaves_the_other_repositories_alone() {
        // Only what this repository gave goes: the bundled manifest's own plugin is still
        // there, with its summary, while the second repository is read again.
        let mut registry = registry();
        registry
            .install(
                r#"{"plugins": [{"name": "probe", "summary": "from the probe"}]}"#,
                "https://probe.invalid/p.json",
            )
            .expect("a second repository");
        registry
            .install(
                r#"{"plugins": [{"name": "renamed", "summary": "from the probe, again"}]}"#,
                "https://probe.invalid/p.json",
            )
            .expect("the second repository read again");
        assert!(registry.find("probe").is_none());
        let chart = registry.find("chart").expect("the other repository's plugin");
        assert_eq!(chart.repository, "https://example.invalid/plugins.json");
        assert_eq!(chart.summary, "open a balance chart in a window");
        assert_eq!(registry.len(), 2);
        assert_eq!(
            registry.repositories(),
            vec![
                "https://example.invalid/plugins.json",
                "https://probe.invalid/p.json"
            ]
        );
    }

    #[test]
    fn a_name_another_repository_holds_is_still_refused() {
        // Dropping this repository's own plugins is not a claim on anyone else's: the
        // name is refused, and the repository that already had it keeps it untouched.
        let mut registry = registry();
        let installed = registry
            .install(
                r#"{"plugins": [{"name": "chart", "summary": "a second chart"}]}"#,
                "https://other.invalid/p.json",
            )
            .expect("a readable manifest");
        assert!(installed.registered.is_empty(), "{:?}", installed.registered);
        assert_eq!(
            installed.refused,
            vec!["chart: chart is already provided by another plugin"]
        );
        let chart = registry.find("chart").expect("chart");
        assert_eq!(chart.repository, "https://example.invalid/plugins.json");
        assert_eq!(chart.summary, "open a balance chart in a window");

        // The repository that owns the name reads it again without meeting its own old
        // copy: the drop runs before the checks, which still see everyone else's.
        let installed = registry
            .install(EXAMPLE, "https://example.invalid/plugins.json")
            .expect("its own manifest again");
        assert_eq!(installed.registered, vec!["chart"]);
        assert!(installed.refused.is_empty(), "{:?}", installed.refused);
        assert_eq!(registry.len(), 1);
    }

    #[test]
    fn shadowing_one_of_hledgers_commands_is_allowed_and_reported() {
        // A plugin that reimplements `balance` is the plugin's business, but the listing
        // should say so rather than leaving the user to find out.
        let mut registry = Registry::default();
        registry
            .install(
                r#"{"plugins": [{"name": "balance", "summary": "a different balance"}]}"#,
                "https://example.invalid/p.json",
            )
            .expect("a readable manifest");
        assert_eq!(registry.shadowed(), vec!["balance"]);
        assert!(registry.find("balance").is_some());
    }

    #[test]
    fn the_apps_own_words_are_never_a_plugins() {
        let mut registry = Registry::default();
        let installed = registry
            .install(
                r#"{"plugins": [
                    {"name": "upload", "summary": "no"},
                    {"name": "alias", "summary": "no"},
                    {"name": "clear", "summary": "no"}
                ]}"#,
                "https://example.invalid/p.json",
            )
            .expect("a readable manifest");
        assert!(installed.registered.is_empty(), "{:?}", installed.registered);
        assert_eq!(installed.refused.len(), 3);
        assert_eq!(registry.len(), 0);
    }
}
