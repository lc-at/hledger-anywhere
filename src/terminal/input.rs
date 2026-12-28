//! What was typed or pasted, waiting for its turn.
//!
//! xterm hands over one chunk per key, and a key is recognised by its whole chunk, so what
//! is typed ahead is kept as the chunks it arrived in: joined together, a Backspace is only
//! a control character in the middle of some text.

use std::collections::VecDeque;

#[derive(Default)]
pub struct Input {
    waiting: VecDeque<String>,
}

impl Input {
    pub fn push(&mut self, chunk: &str) {
        self.waiting.push_back(chunk.to_string());
    }

    pub fn clear(&mut self) {
        self.waiting.clear();
    }

    /// The next key or piece of text to handle.
    ///
    /// A paste of several lines is typed out: each line's text, then the Enter after it. The
    /// rest of it waits here like anything else typed ahead, so a line that starts a command
    /// holds back the ones under it. `whole` hands a paste over as it came, for a reader that
    /// takes a line break as text.
    pub fn next(&mut self, whole: bool) -> Option<String> {
        let chunk = self.waiting.pop_front()?;
        if whole || !is_paste(&chunk) {
            return Some(chunk);
        }
        for piece in typed_out(&chunk).into_iter().rev() {
            self.waiting.push_front(piece);
        }
        self.waiting.pop_front()
    }
}

/// A single character is never a paste, however it looks, so Enter stays Enter.
fn is_paste(chunk: &str) -> bool {
    chunk.contains(['\n', '\r']) && chunk.chars().count() > 1
}

fn typed_out(chunk: &str) -> Vec<String> {
    let mut pieces = Vec::new();
    // CRLF is one line break, not two.
    let text = chunk.replace("\r\n", "\r").replace('\n', "\r");
    for (index, line) in text.split('\r').enumerate() {
        if index > 0 {
            pieces.push("\r".to_string());
        }
        // Without its control characters, or a line holding only a tab would be the Tab key.
        let line: String = line.chars().filter(|character| !character.is_control()).collect();
        if !line.is_empty() {
            pieces.push(line);
        }
    }
    pieces
}

#[cfg(test)]
mod tests {
    use super::*;

    fn all(input: &mut Input) -> Vec<String> {
        std::iter::from_fn(|| input.next(false)).collect()
    }

    #[test]
    fn keys_typed_ahead_come_back_as_the_keys_they_were() {
        let mut input = Input::default();
        for key in ["s", "x", "\u{7f}", "\u{1b}[D", "\r"] {
            input.push(key);
        }
        assert_eq!(all(&mut input), ["s", "x", "\u{7f}", "\u{1b}[D", "\r"]);
    }

    #[test]
    fn a_paste_is_typed_a_line_at_a_time() {
        let mut input = Input::default();
        input.push("first\r\nsecond\n\nthird");
        // The blank line is an Enter of its own, and what follows the last line break stays
        // on the line being typed.
        assert_eq!(all(&mut input), ["first", "\r", "second", "\r", "\r", "third"]);

        input.push("balance --tree");
        assert_eq!(all(&mut input), ["balance --tree"]);
    }

    #[test]
    fn what_was_typed_after_a_paste_waits_for_all_of_it() {
        let mut input = Input::default();
        input.push("one\ntwo\n");
        assert_eq!(input.next(false).as_deref(), Some("one"));
        input.push("x");
        assert_eq!(all(&mut input), ["\r", "two", "\r", "x"]);
    }

    #[test]
    fn a_pasted_tab_is_not_the_tab_key() {
        let mut input = Input::default();
        input.push("\t\nbalance\n");
        assert_eq!(all(&mut input), ["\r", "balance", "\r"]);
    }

    #[test]
    fn a_paste_can_be_taken_whole() {
        let mut input = Input::default();
        input.push("one\ntwo\n");
        assert_eq!(input.next(true).as_deref(), Some("one\ntwo\n"));
        input.push("three");
        input.clear();
        assert_eq!(input.next(true), None);
    }
}
