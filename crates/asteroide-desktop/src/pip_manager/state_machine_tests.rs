use super::*;

#[test]
fn on_minimize_shows_after_debounce_and_hides_on_restore() {
    let mut sm = PipStateMachine::new(PipTriggerMode::OnMinimize);
    assert_eq!(sm.state(), PipState::MainActive);

    // Blur without minimizing must not trigger OnMinimize mode.
    assert_eq!(sm.handle(PipEvent::MainBlurred), PipAction::None);
    assert_eq!(sm.handle(PipEvent::DebounceElapsed), PipAction::None);
    assert_eq!(sm.state(), PipState::MainActive);

    // Minimize schedules debounce, then opens PipAuto.
    assert_eq!(
        sm.handle(PipEvent::MainMinimized),
        PipAction::ScheduleDebounce(PIP_DEBOUNCE_MS)
    );
    assert_eq!(sm.state(), PipState::MainActive);
    assert_eq!(
        sm.handle(PipEvent::DebounceElapsed),
        PipAction::ShowPipNoActivate
    );
    assert_eq!(sm.state(), PipState::PipAuto);

    // Restoring main hides PiP and returns to MainActive.
    assert_eq!(sm.handle(PipEvent::MainRestored), PipAction::HidePip);
    assert_eq!(sm.state(), PipState::MainActive);
}

#[test]
fn dismiss_while_minimized_stays_dismissed_until_main_restores_and_minimizes_again() {
    let mut sm = PipStateMachine::new(PipTriggerMode::OnMinimize);
    sm.handle(PipEvent::MainMinimized);
    sm.handle(PipEvent::DebounceElapsed);
    assert_eq!(sm.state(), PipState::PipAuto);

    // User closes PiP manually while main is still minimized -> PipDismissed.
    assert_eq!(sm.handle(PipEvent::PipDismissedByUser), PipAction::HidePip);
    assert_eq!(sm.state(), PipState::PipDismissed);

    // Repeated minimize/blur/debounce events must NOT re-open PiP.
    assert_eq!(sm.handle(PipEvent::MainMinimized), PipAction::None);
    assert_eq!(sm.handle(PipEvent::MainBlurred), PipAction::None);
    assert_eq!(sm.handle(PipEvent::DebounceElapsed), PipAction::None);
    assert_eq!(sm.state(), PipState::PipDismissed);

    // Once main restores, state resets to MainActive so the next minimize works again.
    assert_eq!(sm.handle(PipEvent::MainRestored), PipAction::CancelDebounce);
    assert_eq!(sm.state(), PipState::MainActive);

    assert_eq!(
        sm.handle(PipEvent::MainMinimized),
        PipAction::ScheduleDebounce(PIP_DEBOUNCE_MS)
    );
    assert_eq!(
        sm.handle(PipEvent::DebounceElapsed),
        PipAction::ShowPipNoActivate
    );
    assert_eq!(sm.state(), PipState::PipAuto);
}

#[test]
fn on_blur_ignores_main_to_pip_focus_transitions_without_looping() {
    let mut sm = PipStateMachine::new(PipTriggerMode::OnBlur);

    // Main loses focus to an external app -> debounce -> PipAuto.
    assert_eq!(
        sm.handle(PipEvent::MainBlurred),
        PipAction::ScheduleDebounce(PIP_DEBOUNCE_MS)
    );
    assert_eq!(
        sm.handle(PipEvent::DebounceElapsed),
        PipAction::ShowPipNoActivate
    );
    assert_eq!(sm.state(), PipState::PipAuto);

    // User clicks inside PiP (drag/pin) and then clicks back to VS Code -> no hide/show loop.
    assert_eq!(sm.handle(PipEvent::PipFocused), PipAction::None);
    assert_eq!(sm.handle(PipEvent::PipBlurred), PipAction::None);
    assert_eq!(sm.state(), PipState::PipAuto);

    // User clicks main -> PiP hides cleanly.
    assert_eq!(sm.handle(PipEvent::MainFocused), PipAction::HidePip);
    assert_eq!(sm.state(), PipState::MainActive);

    // If main blurs specifically because user focused PiP within debounce, auto-show cancels.
    assert_eq!(
        sm.handle(PipEvent::MainBlurred),
        PipAction::ScheduleDebounce(PIP_DEBOUNCE_MS)
    );
    assert_eq!(sm.handle(PipEvent::PipFocused), PipAction::CancelDebounce);
    assert_eq!(sm.handle(PipEvent::DebounceElapsed), PipAction::None);
    assert_eq!(sm.state(), PipState::MainActive);
}

#[test]
fn on_blur_dismiss_stays_dismissed_until_main_regains_focus() {
    let mut sm = PipStateMachine::new(PipTriggerMode::OnBlur);
    sm.handle(PipEvent::MainBlurred);
    sm.handle(PipEvent::DebounceElapsed);
    assert_eq!(sm.state(), PipState::PipAuto);

    assert_eq!(sm.handle(PipEvent::PipDismissedByUser), PipAction::HidePip);
    assert_eq!(sm.state(), PipState::PipDismissed);

    // Additional external focus shifts must not re-open PiP.
    assert_eq!(sm.handle(PipEvent::MainBlurred), PipAction::None);
    assert_eq!(sm.handle(PipEvent::DebounceElapsed), PipAction::None);
    assert_eq!(sm.state(), PipState::PipDismissed);

    // Returning focus to main resets to MainActive.
    assert_eq!(sm.handle(PipEvent::MainFocused), PipAction::CancelDebounce);
    assert_eq!(sm.state(), PipState::MainActive);
}

#[test]
fn manual_mode_ignores_minimize_and_blur_and_manual_toggle_keeps_main_open() {
    let mut sm = PipStateMachine::new(PipTriggerMode::Manual);
    assert_eq!(sm.handle(PipEvent::MainMinimized), PipAction::None);
    assert_eq!(sm.handle(PipEvent::MainBlurred), PipAction::None);
    assert_eq!(sm.state(), PipState::MainActive);

    // Manual toggle opens PipManual without hiding when main receives focus (`D-023`).
    assert_eq!(
        sm.handle(PipEvent::ManualToggle),
        PipAction::ShowPipNoActivate
    );
    assert_eq!(sm.state(), PipState::PipManual);
    assert_eq!(sm.handle(PipEvent::MainFocused), PipAction::CancelDebounce);
    assert_eq!(sm.state(), PipState::PipManual);

    // Second manual toggle closes PipManual.
    assert_eq!(sm.handle(PipEvent::ManualToggle), PipAction::HidePip);
    assert_eq!(sm.state(), PipState::MainActive);
}

#[test]
fn expand_main_always_hides_pip_and_restores_main() {
    let mut sm = PipStateMachine::new(PipTriggerMode::OnMinimize);
    sm.handle(PipEvent::MainMinimized);
    sm.handle(PipEvent::DebounceElapsed);
    assert_eq!(sm.state(), PipState::PipAuto);

    assert_eq!(
        sm.handle(PipEvent::ExpandMain),
        PipAction::HidePipAndFocusMain
    );
    assert_eq!(sm.state(), PipState::MainActive);

    // Works from PipManual too.
    sm.handle(PipEvent::ManualToggle);
    assert_eq!(sm.state(), PipState::PipManual);
    assert_eq!(
        sm.handle(PipEvent::ExpandMain),
        PipAction::HidePipAndFocusMain
    );
    assert_eq!(sm.state(), PipState::MainActive);
}

#[test]
fn switching_to_manual_hides_active_auto_pip() {
    let mut sm = PipStateMachine::new(PipTriggerMode::OnBlur);
    sm.handle(PipEvent::MainBlurred);
    sm.handle(PipEvent::DebounceElapsed);
    assert_eq!(sm.state(), PipState::PipAuto);

    assert_eq!(
        sm.handle(PipEvent::TriggerModeChanged(PipTriggerMode::Manual)),
        PipAction::HidePip
    );
    assert_eq!(sm.state(), PipState::MainActive);
}

#[test]
fn rapid_minimize_then_restore_cancels_pending_debounce() {
    let mut sm = PipStateMachine::new(PipTriggerMode::OnMinimize);
    assert_eq!(
        sm.handle(PipEvent::MainMinimized),
        PipAction::ScheduleDebounce(PIP_DEBOUNCE_MS)
    );
    assert_eq!(sm.handle(PipEvent::MainRestored), PipAction::CancelDebounce);
    assert_eq!(sm.handle(PipEvent::DebounceElapsed), PipAction::None);
    assert_eq!(sm.state(), PipState::MainActive);
}
