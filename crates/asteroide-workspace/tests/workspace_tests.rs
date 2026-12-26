use asteroide_workspace::{
    compute_file_diff, GitService, SearchOptions, WorkspaceFiles, WorkspaceSearch,
};
use std::process::Command;
use tempfile::tempdir;

#[test]
fn workspace_files_readonly_and_traversal_blocking() {
    let dir = tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join("src")).unwrap();
    std::fs::write(
        dir.path().join("src/app.rs"),
        "fn main() { println!(\"hello\"); }\n",
    )
    .unwrap();

    let content = WorkspaceFiles::read_file(dir.path(), "src/app.rs").unwrap();
    assert!(!content.binary);
    assert!(content.content.contains("hello"));

    let listing = WorkspaceFiles::list_directory(dir.path(), "src").unwrap();
    assert_eq!(listing.entries.len(), 1);
    assert_eq!(listing.entries[0].name, "app.rs");
    assert_eq!(WorkspaceFiles::count_files(dir.path()).unwrap(), 1);

    assert!(WorkspaceFiles::read_file(dir.path(), "../escape.txt").is_err());

    let diff = compute_file_diff("src/app.rs", "fn a() {}\n", "fn a() {}\nfn b() {}\n");
    assert_eq!(diff.additions, 1);
    assert_eq!(diff.deletions, 0);
}

#[test]
fn workspace_search_readonly() {
    let dir = tempdir().unwrap();
    std::fs::write(dir.path().join("a.txt"), "alpha beta alpha\n").unwrap();
    let res = WorkspaceSearch::search(dir.path(), "alpha", &SearchOptions::default()).unwrap();
    assert_eq!(res.total_matches, 1);
    assert_eq!(res.total_files, 1);
}

#[tokio::test]
async fn git_service_readonly_status_log_and_commit_inspection() {
    let dir = tempdir().unwrap();
    let run = |args: &[&str]| {
        let out = Command::new("git")
            .args(args)
            .current_dir(dir.path())
            .output()
            .expect("git test fixture");
        assert!(out.status.success(), "git {:?} failed", args);
    };
    run(&["init"]);
    run(&["config", "user.name", "Test"]);
    run(&["config", "user.email", "test@example.com"]);
    std::fs::write(dir.path().join("README.md"), "# Demo\n").unwrap();
    run(&["add", "README.md"]);
    run(&["commit", "-m", "initial commit"]);
    std::fs::write(dir.path().join("README.md"), "# Demo\nLine 2\n").unwrap();

    let st = GitService::status(dir.path()).await.unwrap();
    assert!(st.is_repo);
    assert_eq!(st.files.len(), 1);
    assert_eq!(st.files[0].worktree_additions, 1);

    let log = GitService::log(dir.path(), 10).await.unwrap();
    assert_eq!(log.len(), 1);
    assert_eq!(log[0].subject, "initial commit");

    let files = GitService::commit_files(dir.path(), &log[0].hash)
        .await
        .unwrap();
    assert_eq!(files.len(), 1);
    assert_eq!(files[0].path, "README.md");

    let show = GitService::show_commit(dir.path(), &log[0].hash)
        .await
        .unwrap();
    assert!(show.contains("initial commit"));
    assert!(GitService::validate_commit_hash("--bad-flag").is_err());
}
