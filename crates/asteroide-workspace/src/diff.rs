use asteroide_domain::changes::{DiffHunk, DiffHunkLine, DiffLineKind};
use similar::{ChangeTag, TextDiff};

#[derive(Debug, Clone)]
pub struct DiffSummary {
    pub additions: usize,
    pub deletions: usize,
    pub hunks: Vec<DiffHunk>,
    pub unified: String,
}

pub fn compute_file_diff(path: &str, old_text: &str, new_text: &str) -> DiffSummary {
    let diff = TextDiff::from_lines(old_text, new_text);
    let mut additions = 0usize;
    let mut deletions = 0usize;
    let mut hunks = Vec::new();
    let unified = diff
        .unified_diff()
        .context_radius(3)
        .header(&format!("a/{}", path), &format!("b/{}", path))
        .to_string();

    for group in diff.grouped_ops(3) {
        let Some(first) = group.first() else { continue };
        let Some(last) = group.last() else { continue };
        let old_start = first.old_range().start + 1;
        let old_lines = last.old_range().end - first.old_range().start;
        let new_start = first.new_range().start + 1;
        let new_lines = last.new_range().end - first.new_range().start;
        let header = format!(
            "@@ -{},{} +{},{} @@",
            old_start, old_lines, new_start, new_lines
        );
        let mut lines = Vec::new();
        for op in group {
            for change in diff.iter_changes(&op) {
                let kind = match change.tag() {
                    ChangeTag::Insert => {
                        additions += 1;
                        DiffLineKind::Add
                    }
                    ChangeTag::Delete => {
                        deletions += 1;
                        DiffLineKind::Del
                    }
                    ChangeTag::Equal => DiffLineKind::Context,
                };
                lines.push(DiffHunkLine {
                    kind,
                    text: change
                        .value()
                        .trim_end_matches(&['\r', '\n'][..])
                        .to_string(),
                    old_line_number: change.old_index().map(|i| i + 1),
                    new_line_number: change.new_index().map(|i| i + 1),
                });
            }
        }
        hunks.push(DiffHunk {
            old_start,
            old_lines,
            new_start,
            new_lines,
            header,
            lines,
        });
    }

    DiffSummary {
        additions,
        deletions,
        hunks,
        unified,
    }
}
