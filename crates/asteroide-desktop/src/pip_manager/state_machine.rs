//! Explicit, deterministic Picture-in-Picture lifecycle state machine (`ADR-0007`).

use asteroide_store::PipTriggerMode;
use serde::Serialize;

/// Debounce window (ms) before triggering automatic PiP on minimize/blur transitions.
pub const PIP_DEBOUNCE_MS: u64 = 200;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PipState {
    MainActive,
    PipAuto,
    PipManual,
    PipDismissed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PipEvent {
    MainMinimized,
    MainRestored,
    MainFocused,
    MainBlurred,
    PipFocused,
    PipBlurred,
    ManualToggle,
    PipDismissedByUser,
    ExpandMain,
    TriggerModeChanged(PipTriggerMode),
    DebounceElapsed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PipAction {
    None,
    ScheduleDebounce(u64),
    CancelDebounce,
    ShowPipNoActivate,
    HidePip,
    HidePipAndFocusMain,
}

#[derive(Debug, Clone)]
pub struct PipStateMachine {
    state: PipState,
    trigger_mode: PipTriggerMode,
    main_minimized: bool,
    main_focused: bool,
    pip_focused: bool,
    pending_auto_show: bool,
}

impl PipStateMachine {
    pub fn new(trigger_mode: PipTriggerMode) -> Self {
        Self {
            state: PipState::MainActive,
            trigger_mode,
            main_minimized: false,
            main_focused: true,
            pip_focused: false,
            pending_auto_show: false,
        }
    }

    pub fn state(&self) -> PipState {
        self.state
    }

    pub fn is_pip_visible(&self) -> bool {
        matches!(self.state, PipState::PipAuto | PipState::PipManual)
    }

    pub fn handle(&mut self, event: PipEvent) -> PipAction {
        match event {
            PipEvent::MainMinimized => self.on_main_minimized(),
            PipEvent::MainRestored => self.on_main_restored(),
            PipEvent::MainFocused => self.on_main_focused(),
            PipEvent::MainBlurred => self.on_main_blurred(),
            PipEvent::PipFocused => self.on_pip_focused(),
            PipEvent::PipBlurred => self.on_pip_blurred(),
            PipEvent::ManualToggle => self.on_manual_toggle(),
            PipEvent::PipDismissedByUser => self.on_pip_dismissed(),
            PipEvent::ExpandMain => self.on_expand_main(),
            PipEvent::TriggerModeChanged(mode) => self.on_trigger_mode_changed(mode),
            PipEvent::DebounceElapsed => self.on_debounce_elapsed(),
        }
    }

    fn on_main_minimized(&mut self) -> PipAction {
        self.main_minimized = true;
        self.main_focused = false;
        match self.state {
            PipState::PipDismissed | PipState::PipManual | PipState::PipAuto => PipAction::None,
            PipState::MainActive => match self.trigger_mode {
                PipTriggerMode::OnMinimize | PipTriggerMode::OnBlur => {
                    self.pending_auto_show = true;
                    PipAction::ScheduleDebounce(PIP_DEBOUNCE_MS)
                }
                PipTriggerMode::Manual => PipAction::None,
            },
        }
    }

    fn on_main_restored(&mut self) -> PipAction {
        self.main_minimized = false;
        self.pending_auto_show = false;
        match self.state {
            PipState::PipAuto => {
                self.state = PipState::MainActive;
                PipAction::HidePip
            }
            PipState::PipDismissed => {
                self.state = PipState::MainActive;
                PipAction::CancelDebounce
            }
            // Manual PiP stays visible until the user closes/toggles/expands it (`D-023`).
            PipState::PipManual => PipAction::CancelDebounce,
            PipState::MainActive => PipAction::CancelDebounce,
        }
    }

    fn on_main_focused(&mut self) -> PipAction {
        self.main_focused = true;
        self.main_minimized = false;
        self.pending_auto_show = false;
        match self.state {
            PipState::PipAuto => {
                self.state = PipState::MainActive;
                PipAction::HidePip
            }
            PipState::PipDismissed => {
                self.state = PipState::MainActive;
                PipAction::CancelDebounce
            }
            PipState::PipManual => PipAction::CancelDebounce,
            PipState::MainActive => PipAction::CancelDebounce,
        }
    }

    fn on_main_blurred(&mut self) -> PipAction {
        self.main_focused = false;
        // Ignore blur if focus moved directly into our own PiP window.
        if self.pip_focused {
            return PipAction::None;
        }
        match self.state {
            PipState::MainActive if self.trigger_mode == PipTriggerMode::OnBlur => {
                self.pending_auto_show = true;
                PipAction::ScheduleDebounce(PIP_DEBOUNCE_MS)
            }
            _ => PipAction::None,
        }
    }

    fn on_pip_focused(&mut self) -> PipAction {
        self.pip_focused = true;
        // Main blurring because the user interacted with PiP must never schedule/re-trigger auto-show.
        if self.pending_auto_show {
            self.pending_auto_show = false;
            return PipAction::CancelDebounce;
        }
        PipAction::None
    }

    fn on_pip_blurred(&mut self) -> PipAction {
        self.pip_focused = false;
        // Leaving PiP for another external app while main is unfocused never creates a focus loop:
        // - If PiP is already visible (PipAuto / PipManual), it stays visible.
        // - If PiP was dismissed, it stays dismissed.
        // - If main is active and unfocused in OnBlur mode (e.g. edge case), wait cleanly.
        PipAction::None
    }

    fn on_manual_toggle(&mut self) -> PipAction {
        self.pending_auto_show = false;
        if self.is_pip_visible() {
            self.state = if self.should_auto_show_now() {
                PipState::PipDismissed
            } else {
                PipState::MainActive
            };
            PipAction::HidePip
        } else {
            self.state = PipState::PipManual;
            PipAction::ShowPipNoActivate
        }
    }

    fn on_pip_dismissed(&mut self) -> PipAction {
        self.pending_auto_show = false;
        let was_visible = self.is_pip_visible();
        self.state = if self.main_minimized
            || (self.trigger_mode == PipTriggerMode::OnBlur && !self.main_focused)
        {
            PipState::PipDismissed
        } else {
            PipState::MainActive
        };
        if was_visible {
            PipAction::HidePip
        } else {
            PipAction::CancelDebounce
        }
    }

    fn on_expand_main(&mut self) -> PipAction {
        self.pending_auto_show = false;
        self.main_minimized = false;
        self.main_focused = true;
        self.pip_focused = false;
        self.state = PipState::MainActive;
        PipAction::HidePipAndFocusMain
    }

    fn on_trigger_mode_changed(&mut self, mode: PipTriggerMode) -> PipAction {
        self.trigger_mode = mode;
        self.pending_auto_show = false;
        match mode {
            PipTriggerMode::Manual => {
                if self.state == PipState::PipAuto {
                    self.state = PipState::MainActive;
                    PipAction::HidePip
                } else {
                    if self.state == PipState::PipDismissed {
                        self.state = PipState::MainActive;
                    }
                    PipAction::CancelDebounce
                }
            }
            PipTriggerMode::OnMinimize => {
                if self.state == PipState::PipAuto && !self.main_minimized {
                    self.state = PipState::MainActive;
                    PipAction::HidePip
                } else {
                    PipAction::CancelDebounce
                }
            }
            PipTriggerMode::OnBlur => PipAction::CancelDebounce,
        }
    }

    fn on_debounce_elapsed(&mut self) -> PipAction {
        if !self.pending_auto_show {
            return PipAction::None;
        }
        self.pending_auto_show = false;
        if self.state != PipState::MainActive {
            return PipAction::None;
        }
        if self.should_auto_show_now() {
            self.state = PipState::PipAuto;
            PipAction::ShowPipNoActivate
        } else {
            PipAction::None
        }
    }

    fn should_auto_show_now(&self) -> bool {
        if self.pip_focused {
            return false;
        }
        match self.trigger_mode {
            PipTriggerMode::OnMinimize => self.main_minimized,
            PipTriggerMode::OnBlur => self.main_minimized || !self.main_focused,
            PipTriggerMode::Manual => false,
        }
    }
}

#[cfg(test)]
#[path = "state_machine_tests.rs"]
mod tests;
