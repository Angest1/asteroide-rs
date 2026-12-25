//! Incremental reading of append-only JSONL files. A line is only delivered once its line break
//! arrives; until then its first part waits in memory.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

/// Most bytes read from one file per visit, so a big file never blocks the others.
const CHUNK: u64 = 2 * 1024 * 1024;
/// A longer line (an image, for example) is skipped, not kept in memory.
const MAX_LINE: usize = 8 * 1024 * 1024;
const MARK: usize = 64;

#[derive(Debug, PartialEq, Eq)]
pub struct Line {
    /// Position of its first byte: identifies lines without an id.
    pub offset: u64,
    pub text: String,
}

#[derive(Debug, Default)]
pub struct TailRead {
    pub lines: Vec<Line>,
    /// The file was cut or replaced: what was read before is no longer valid.
    pub restarted: bool,
    /// There are more bytes to read right now.
    pub more: bool,
}

#[derive(Debug, Default)]
pub struct JsonlTail {
    offset: u64,
    /// Start of a line that is still being written.
    partial: Vec<u8>,
    /// Discard until the next line break.
    skipping: bool,
    /// Last bytes read, to notice a file replaced by a longer one.
    mark: Vec<u8>,
}

impl JsonlTail {
    /// Start `keep` bytes before the end; the first line, probably cut, is skipped.
    pub fn from_end(len: u64, keep: u64) -> Self {
        let offset = len.saturating_sub(keep);
        Self {
            offset,
            skipping: offset > 0,
            ..Default::default()
        }
    }

    pub fn offset(&self) -> u64 {
        self.offset
    }

    pub fn read(&mut self, path: &Path) -> std::io::Result<TailRead> {
        let mut out = TailRead::default();
        let mut file = File::open(path)?;
        let len = file.metadata()?.len();
        if len < self.offset || !self.mark_matches(&mut file)? {
            *self = Self::default();
            out.restarted = true;
        }
        if len == self.offset {
            return Ok(out);
        }
        file.seek(SeekFrom::Start(self.offset))?;
        let mut fresh = Vec::new();
        file.take(CHUNK).read_to_end(&mut fresh)?;
        self.push(&fresh, &mut out.lines);
        out.more = self.offset < len;
        Ok(out)
    }

    fn mark_matches(&self, file: &mut File) -> std::io::Result<bool> {
        if self.mark.is_empty() {
            return Ok(true);
        }
        file.seek(SeekFrom::Start(self.offset - self.mark.len() as u64))?;
        let mut now = vec![0; self.mark.len()];
        file.read_exact(&mut now)?;
        Ok(now == self.mark)
    }

    fn push(&mut self, fresh: &[u8], out: &mut Vec<Line>) {
        for piece in fresh.split_inclusive(|b| *b == b'\n') {
            let start = self.offset - self.partial.len() as u64;
            self.offset += piece.len() as u64;
            let complete = piece.ends_with(b"\n");
            if self.skipping {
                self.skipping = !complete;
                continue;
            }
            self.partial.extend_from_slice(piece);
            if complete {
                let text = String::from_utf8_lossy(&self.partial).trim().to_string();
                if !text.is_empty() {
                    out.push(Line {
                        offset: start,
                        text,
                    });
                }
                self.partial.clear();
            } else if self.partial.len() > MAX_LINE {
                self.partial = Vec::new();
                self.skipping = true;
            }
        }
        self.mark
            .extend_from_slice(&fresh[fresh.len().saturating_sub(MARK)..]);
        let extra = self.mark.len().saturating_sub(MARK);
        self.mark.drain(..extra);
    }
}

/// Complete lines at the start of a long file: they hold the project and the first request.
pub fn head_lines(path: &Path, bytes: u64) -> Vec<Line> {
    let mut lines = Vec::new();
    let mut buf = Vec::new();
    if File::open(path)
        .and_then(|f| f.take(bytes).read_to_end(&mut buf))
        .is_ok()
    {
        JsonlTail::default().push(&buf, &mut lines);
    }
    lines
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::{self, OpenOptions};
    use std::io::Write;
    use std::path::PathBuf;

    fn file(content: &str) -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("log.jsonl");
        fs::write(&path, content).unwrap();
        (dir, path)
    }

    fn append(path: &Path, bytes: &[u8]) {
        let mut f = OpenOptions::new().append(true).open(path).unwrap();
        f.write_all(bytes).unwrap();
    }

    fn texts(read: TailRead) -> Vec<String> {
        read.lines.into_iter().map(|l| l.text).collect()
    }

    #[test]
    fn holds_a_half_written_line_until_its_line_break_arrives() {
        let (_dir, path) = file("{\"a\":1}\n{\"b\":");
        let mut tail = JsonlTail::default();
        assert_eq!(texts(tail.read(&path).unwrap()), ["{\"a\":1}"]);
        append(&path, b"2");
        assert!(texts(tail.read(&path).unwrap()).is_empty());
        append(&path, b"}\n{\"c\":3}\n");
        let read = tail.read(&path).unwrap();
        assert_eq!(read.lines[0].offset, 8);
        assert_eq!(texts(read), ["{\"b\":2}", "{\"c\":3}"]);
        assert!(texts(tail.read(&path).unwrap()).is_empty());
    }

    #[test]
    fn a_character_split_between_two_writes_is_not_damaged() {
        let (_dir, path) = file("");
        let mut tail = JsonlTail::default();
        let bytes = "{\"t\":\"ñ\"}\n".as_bytes();
        append(&path, &bytes[..7]);
        assert!(texts(tail.read(&path).unwrap()).is_empty());
        append(&path, &bytes[7..]);
        assert_eq!(texts(tail.read(&path).unwrap()), ["{\"t\":\"ñ\"}"]);
    }

    #[test]
    fn starting_near_the_end_skips_the_cut_line() {
        let (_dir, path) = file("{\"first\":1}\n{\"second\":2}\n{\"third\":3}\n");
        let len = fs::metadata(&path).unwrap().len();
        let mut tail = JsonlTail::from_end(len, 18);
        assert_eq!(texts(tail.read(&path).unwrap()), ["{\"third\":3}"]);
    }

    #[test]
    fn a_shorter_or_replaced_file_is_read_again_from_the_start() {
        let (_dir, path) = file("{\"old\":1}\n{\"old\":2}\n");
        let mut tail = JsonlTail::default();
        tail.read(&path).unwrap();
        fs::write(&path, "{\"new\":1}\n").unwrap();
        let read = tail.read(&path).unwrap();
        assert!(read.restarted);
        assert_eq!(texts(read), ["{\"new\":1}"]);

        fs::write(&path, "{\"other\":1}\n{\"longer\":2}\n").unwrap();
        let read = tail.read(&path).unwrap();
        assert!(read.restarted);
        assert_eq!(read.lines.len(), 2);
    }

    #[test]
    fn a_line_over_the_limit_is_skipped_and_the_next_one_is_read() {
        let mut tail = JsonlTail::default();
        let mut out = Vec::new();
        tail.push(&vec![b'x'; MAX_LINE + 1], &mut out);
        assert!(tail.partial.is_empty());
        tail.push(b"end\n{\"ok\":1}\n", &mut out);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].text, "{\"ok\":1}");
    }
}
