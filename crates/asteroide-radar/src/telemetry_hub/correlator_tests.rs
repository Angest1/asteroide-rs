use super::*;

#[test]
fn merges_otlp_hook_and_transcript_for_same_tool_call_without_duplicates() {
    let mut corr = TelemetryCorrelator::default();

    let mut hook = CanonicalTelemetryEvent::new(
        TelemetrySourceKind::Hook,
        ProviderKind::Claude,
        "claude:s1",
        10_000,
        SemanticState::Running,
    );
    hook.tool_call_id = Some("call_42".into());
    hook.tool_name = Some("Edit".into());
    hook.target_path = Some(r"E:\Demo\src\main.rs".into());
    let (out1, _) = corr.correlate(&hook);
    assert!(matches!(out1, CorrelationOutcome::Inserted(_)));

    let mut otlp = CanonicalTelemetryEvent::new(
        TelemetrySourceKind::Otlp,
        ProviderKind::Claude,
        "claude:s1",
        10_050,
        SemanticState::Completed,
    );
    otlp.trace_id = Some("tr-1".into());
    otlp.span_id = Some("sp-1".into());
    otlp.parent_span_id = Some("sp-root".into());
    otlp.tool_call_id = Some("call_42".into());
    otlp.tool_name = Some("Edit".into());
    otlp.model = Some("claude-sonnet-4".into());
    otlp.end_ms = Some(11_200);
    otlp.cost_usd = Some(0.012);
    let (out2, merged) = corr.correlate(&otlp);
    assert!(matches!(out2, CorrelationOutcome::Merged(_)));
    assert_eq!(merged.parent_span_id.as_deref(), Some("sp-root"));
    assert_eq!(merged.model.as_deref(), Some("claude-sonnet-4"));
    assert_eq!(merged.end_ms, Some(11_200));

    let mut transcript = CanonicalTelemetryEvent::new(
        TelemetrySourceKind::Transcript,
        ProviderKind::Claude,
        "claude:s1",
        10_500,
        SemanticState::Completed,
    );
    transcript.tool_name = Some("edit".into());
    transcript.target_path = Some("/mnt/e/Demo/src/main.rs".into());
    let (out3, merged3) = corr.correlate(&transcript);
    assert!(matches!(out3, CorrelationOutcome::Merged(_)));
    assert_eq!(merged3.sources.len(), 3);

    let all = corr.spans_since(0, None, None, 100);
    assert_eq!(all.len(), 1);
}

#[test]
fn prioritizes_trace_and_span_id_over_everything_else() {
    let mut corr = TelemetryCorrelator::default();
    let mut a = CanonicalTelemetryEvent::new(
        TelemetrySourceKind::Otlp,
        ProviderKind::Codex,
        "codex:s1",
        1_000,
        SemanticState::Running,
    );
    a.trace_id = Some("t1".into());
    a.span_id = Some("s1".into());
    let (r1, _) = corr.correlate(&a);
    assert!(matches!(r1, CorrelationOutcome::Inserted(_)));

    let mut b = CanonicalTelemetryEvent::new(
        TelemetrySourceKind::Otlp,
        ProviderKind::Codex,
        "codex:s1",
        90_000,
        SemanticState::Completed,
    );
    b.trace_id = Some("t1".into());
    b.span_id = Some("s1".into());
    b.end_ms = Some(92_000);
    let (r2, sp) = corr.correlate(&b);
    assert!(matches!(r2, CorrelationOutcome::Merged(_)));
    assert_eq!(sp.end_ms, Some(92_000));
    assert_eq!(corr.spans_since(0, None, None, 50).len(), 1);
}
