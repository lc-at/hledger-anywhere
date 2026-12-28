//! The prompt line, which may be several rows of the screen.
//!
//! A terminal wraps a line that is longer than the screen is wide and says nothing about it,
//! so returning to the start of the line means knowing how many rows up it began. That, and
//! whether there is a prompt on the screen at all, is what is kept here.

use super::{cells, plain};

#[derive(Default)]
pub struct PromptLine {
    drawn: Option<Rows>,
}

/// Where the cursor was left, in rows from either end of what was drawn.
struct Rows {
    above: usize,
    below: usize,
}

impl PromptLine {
    pub fn is_drawn(&self) -> bool {
        self.drawn.is_some()
    }

    /// The bytes that put the prompt and `line` where the last prompt was, or at the cursor.
    pub fn draw(&mut self, prompt: &str, line: &str, cursor: usize, columns: usize) -> String {
        let mut out = self.clear();
        out.push_str(prompt);
        out.push_str(line);

        let start = plain(prompt).chars().count();
        let shown: Vec<char> = plain(prompt).chars().chain(line.chars()).collect();
        let end = position(&shown, shown.len(), columns);
        let target = position(&shown, start + cursor, columns);
        // xterm holds the cursor on a row it has just filled until something else is
        // written. The space is that something, and is then taken off again.
        if end.1 == 0 && !shown.is_empty() {
            out.push_str(" \r\u{1b}[K");
        }
        let below = end.0 - target.0;
        if below > 0 {
            out.push_str(&format!("\u{1b}[{below}A"));
        }
        if target.1 < end.1 {
            out.push_str(&format!("\u{1b}[{}D", end.1 - target.1));
        } else if target.1 > end.1 {
            out.push_str(&format!("\u{1b}[{}C", target.1 - end.1));
        }
        self.drawn = Some(Rows { above: target.0, below });
        out
    }

    /// The bytes that take the prompt off the screen, leaving the cursor where it began.
    /// Nothing at all when there is no prompt, so what is there instead is not erased.
    pub fn clear(&mut self) -> String {
        match self.drawn.take() {
            None => String::new(),
            Some(Rows { above: 0, .. }) => "\r\u{1b}[J".to_string(),
            Some(Rows { above, .. }) => format!("\u{1b}[{above}A\r\u{1b}[J"),
        }
    }

    /// The bytes that leave the prompt on the screen and start the row under it.
    pub fn leave(&mut self) -> String {
        match self.drawn.take() {
            Some(Rows { below, .. }) if below > 0 => format!("\u{1b}[{below}B\r\n"),
            _ => "\r\n".to_string(),
        }
    }

    /// Something else was drawn from the prompt's row down, with the cursor left on its
    /// first row.
    pub fn replaced(&mut self, rows: usize) {
        self.drawn = Some(Rows {
            above: 0,
            below: rows.saturating_sub(1),
        });
    }
}

/// The row and column of the character at `index`, once the terminal has wrapped the text.
fn position(text: &[char], index: usize, columns: usize) -> (usize, usize) {
    let columns = columns.max(2);
    let (mut row, mut column) = (0, 0);
    for (at, character) in text.iter().enumerate() {
        let width = cells::of(*character);
        // A wide character that does not fit in what is left of a row goes to the next.
        if column + width > columns {
            row += 1;
            column = 0;
        }
        if at == index {
            return (row, column);
        }
        column += width;
    }
    if column >= columns {
        (row + 1, 0)
    } else {
        (row, column)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A terminal of `columns`, holding what xterm would after the same bytes.
    struct Terminal {
        columns: usize,
        rows: Vec<Vec<char>>,
        row: usize,
        column: usize,
    }

    impl Terminal {
        fn new(columns: usize) -> Terminal {
            Terminal { columns, rows: vec![Vec::new()], row: 0, column: 0 }
        }

        fn write(&mut self, text: &str) {
            let mut characters = text.chars();
            while let Some(character) = characters.next() {
                match character {
                    '\r' => self.column = 0,
                    '\n' => self.down(1),
                    '\u{1b}' => {
                        characters.next();
                        let mut count = String::new();
                        let last = loop {
                            let next = characters.next().expect("a whole sequence");
                            if !next.is_ascii_digit() {
                                break next;
                            }
                            count.push(next);
                        };
                        let count = count.parse().unwrap_or(1);
                        self.column = self.column.min(self.columns - 1);
                        match last {
                            'A' => self.row = self.row.saturating_sub(count),
                            'B' => self.down(count),
                            'C' => self.column += count,
                            'D' => self.column = self.column.saturating_sub(count),
                            'K' => self.rows[self.row].truncate(self.column),
                            'J' => {
                                self.rows.truncate(self.row + 1);
                                self.rows[self.row].truncate(self.column);
                            }
                            other => panic!("not a sequence the prompt uses: {other}"),
                        }
                    }
                    typed => {
                        if self.column + cells::of(typed) > self.columns {
                            self.column = 0;
                            self.down(1);
                        }
                        let row = &mut self.rows[self.row];
                        row.resize(row.len().max(self.column + cells::of(typed)), ' ');
                        row[self.column] = typed;
                        self.column += cells::of(typed);
                    }
                }
            }
        }

        fn down(&mut self, count: usize) {
            self.row += count;
            while self.rows.len() <= self.row {
                self.rows.push(Vec::new());
            }
        }

        fn text(&self) -> Vec<String> {
            self.rows.iter().map(|row| row.iter().collect::<String>().trim_end().to_string()).collect()
        }
    }

    #[test]
    fn a_line_that_fits_is_redrawn_in_place() {
        let mut prompt = PromptLine::default();
        assert_eq!(prompt.draw("$ ", "balance", 7, 80), "$ balance");
        assert_eq!(prompt.draw("$ ", "balance", 5, 80), "\r\u{1b}[J$ balance\u{1b}[2D");
        assert_eq!(prompt.draw("$ ", "", 0, 80), "\r\u{1b}[J$ ");
    }

    #[test]
    fn a_wrapped_line_never_leaves_rows_behind() {
        // Every length across three rows, so each way of ending at an edge is among them.
        let mut terminal = Terminal::new(10);
        let mut prompt = PromptLine::default();
        let line: String = ('a'..='z').collect();
        for length in (0..=26).chain((0..=26).rev()) {
            terminal.write(&prompt.draw("$ ", &line[..length], length, 10));
            let whole = format!("$ {}", &line[..length]);
            assert_eq!(terminal.text().concat().trim_end(), whole.trim_end(), "at {length}");
            assert_eq!((terminal.row, terminal.column), ((length + 2) / 10, (length + 2) % 10));
        }
    }

    #[test]
    fn the_cursor_lands_on_its_character_wherever_the_line_wrapped() {
        let mut terminal = Terminal::new(10);
        let mut prompt = PromptLine::default();
        let line: String = ('a'..='z').collect();
        for cursor in (0..=26).chain((0..26).rev()) {
            terminal.write(&prompt.draw("$ ", &line, cursor, 10));
            assert_eq!((terminal.row, terminal.column), ((cursor + 2) / 10, (cursor + 2) % 10));
        }
        terminal.write(&prompt.clear());
        assert_eq!(terminal.text(), vec![""]);
        assert_eq!((terminal.row, terminal.column), (0, 0));
    }

    #[test]
    fn wide_characters_are_counted_in_cells_and_wrap_whole() {
        let mut terminal = Terminal::new(5);
        let mut prompt = PromptLine::default();
        // One cell is left after `$ ` and the first ideograph, which the second cannot use.
        let line = "\u{98df}\u{8d39}x";
        terminal.write(&prompt.draw("$ ", line, 1, 5));
        assert_eq!((terminal.row, terminal.column), (1, 0));
        terminal.write(&prompt.draw("$ ", line, 2, 5));
        assert_eq!((terminal.row, terminal.column), (1, 2));
    }

    #[test]
    fn an_accent_typed_on_its_own_does_not_move_the_cursor() {
        let mut prompt = PromptLine::default();
        assert_eq!(prompt.draw("$ ", "cafe\u{301}s", 5, 80), "$ cafe\u{301}s\u{1b}[1D");
    }

    #[test]
    fn a_colour_in_the_prompt_takes_no_room() {
        let mut prompt = PromptLine::default();
        let coloured = "\u{1b}[1m$\u{1b}[0m ";
        assert_eq!(prompt.draw(coloured, "ab", 0, 5), format!("{coloured}ab\u{1b}[2D"));
    }

    #[test]
    fn leaving_the_prompt_goes_under_all_of_it() {
        let mut terminal = Terminal::new(10);
        let mut prompt = PromptLine::default();
        terminal.write(&prompt.draw("$ ", "abcdefghijklmnopqrstuvwxyz", 3, 10));
        terminal.write(&prompt.leave());
        assert_eq!((terminal.row, terminal.column), (3, 0));
        assert!(!prompt.is_drawn());
        // With no prompt on the screen there is nothing to take off it.
        assert_eq!(prompt.clear(), "");
    }
}
