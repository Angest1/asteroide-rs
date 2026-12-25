use asteroide_workspace::{
    compute_file_diff, GitService, SearchOptions, WorkspaceFiles, WorkspaceSearch,
};
use tempfile::tempdir;

#[test]
fn workspace_files_crud_and_traversal_blocking() {
    let dir = tempdir().unwrap();
    WorkspaceFiles::write_file(
        dir.path(),
        "src/app.rs",
        "fn main() { println!(\"hello\"); }\n",
    )
    .unwrap();
    let content = WorkspaceFiles::read_file(dir.path(), "src/app.rs").unwrap();
    assert!(!content.binary);
    assert!(content.content.contains("hello"));

    let listing = WorkspaceFiles::list_directory(dir.path(), "src").unwrap();
    assert_eq!(listing.entries.len(), 1);
    assert_eq!(listing.entries[0].name, "app.rs");

    assert!(WorkspaceFiles::read_file(dir.path(), "../escape.txt").is_err());

    let diff = compute_file_diff("src/app.rs", "fn a() {}\n", "fn a() {}\nfn b() {}\n");
    assert_eq!(diff.additions, 1);
    assert_eq!(diff.deletions, 0);
}

#[test]
fn workspace_search_and_replace() {
    let dir = tempdir().unwrap();
    WorkspaceFiles::write_file(dir.path(), "a.txt", "alpha beta alpha\n").unwrap();
    let res = WorkspaceSearch::search(dir.path(), "alpha", &SearchOptions::default()).unwrap();
    assert_eq!(res.total_matches, 1);

    let rep = WorkspaceSearch::replace(
        dir.path(),
        "alpha",
        "gamma",
        &SearchOptions::default(),
        None,
    )
    .unwrap();
    assert_eq!(rep.files_changed, 1);
    assert_eq!(rep.replacements, 2);
    let updated = WorkspaceFiles::read_file(dir.path(), "a.txt").unwrap();
    assert_eq!(updated.content, "gamma beta gamma\n");
}

#[tokio::test]
async fn git_service_init_status_stage_commit_and_ref_validation() {
    let dir = tempdir().unwrap();
    GitService::init(dir.path()).await.unwrap();
    GitService::run_git(dir.path(), &["config", "user.name", "Test"])
        .await
        .unwrap();
    GitService::run_git(dir.path(), &["config", "user.email", "test@example.com"])
        .await
        .unwrap();

    WorkspaceFiles::write_file(dir.path(), "README.md", "# Demo\n").unwrap();
    let st = GitService::status(dir.path()).await.unwrap();
    assert!(st.is_repo);
    assert_eq!(st.files.iter().filter(|f| f.untracked).count(), 1);

    GitService::stage(dir.path(), &["README.md".into()])
        .await
        .unwrap();
    GitService::commit(dir.path(), "initial commit", false, false)
        .await
        .unwrap();

    let log = GitService::log(dir.path(), 10).await.unwrap();
    assert_eq!(log.len(), 1);
    assert_eq!(log[0].subject, "initial commit");
    assert!(GitService::validate_ref_name("--bad-flag").is_err());
}
