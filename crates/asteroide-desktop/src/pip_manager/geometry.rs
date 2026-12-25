//! Multi-monitor work-area validation and fallback placement for the PiP window (`ADR-0007`).

use asteroide_store::PipGeometry;

pub const PIP_DEFAULT_WIDTH: u32 = 360;
pub const PIP_DEFAULT_HEIGHT: u32 = 210;
pub const PIP_MIN_WIDTH: u32 = 280;
pub const PIP_MIN_HEIGHT: u32 = 150;
pub const PIP_MAX_WIDTH: u32 = 640;
pub const PIP_MAX_HEIGHT: u32 = 440;
pub const PIP_FALLBACK_MARGIN: i32 = 16;

/// Sentinel threshold below which Windows reports minimized/offscreen coordinates (`-32000`).
const MINIMIZED_COORD_SENTINEL: i32 = -10_000;

/// Visible work area of a display (excluding taskbar/dock) in physical screen pixels.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MonitorWorkArea {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub is_primary: bool,
}

impl MonitorWorkArea {
    pub fn right(self) -> i32 {
        self.x.saturating_add(self.width as i32)
    }

    pub fn bottom(self) -> i32 {
        self.y.saturating_add(self.height as i32)
    }

    pub fn contains_point(self, px: i32, py: i32) -> bool {
        px >= self.x && px < self.right() && py >= self.y && py < self.bottom()
    }

    pub fn contains_rect(self, rect: PipGeometry) -> bool {
        let r_right = rect.x.saturating_add(rect.width as i32);
        let r_bottom = rect.y.saturating_add(rect.height as i32);
        rect.x >= self.x && rect.y >= self.y && r_right <= self.right() && r_bottom <= self.bottom()
    }
}

/// Filter out transient invalid window geometries (e.g. minimized `-32000` sentinel) before saving.
pub fn sanitize_geometry_for_save(rect: PipGeometry) -> Option<PipGeometry> {
    if rect.x <= MINIMIZED_COORD_SENTINEL || rect.y <= MINIMIZED_COORD_SENTINEL {
        return None;
    }
    if rect.width == 0 || rect.height == 0 {
        return None;
    }
    Some(PipGeometry {
        x: rect.x,
        y: rect.y,
        width: rect.width.clamp(PIP_MIN_WIDTH, PIP_MAX_WIDTH),
        height: rect.height.clamp(PIP_MIN_HEIGHT, PIP_MAX_HEIGHT),
    })
}

/// Validate a saved PiP geometry against the currently connected monitors' visible work areas.
///
/// - Preserves exact saved coordinates if completely inside an available monitor's work area.
/// - Clamps cleanly inside the matching monitor's work area if the saved window's center still
///   belongs to a connected monitor (e.g. taskbar resized or window touched a monitor edge).
/// - Relocates to the bottom-right corner of the primary monitor's work area with a 16 px margin
///   if no saved geometry exists or the saved display was disconnected / coordinates are off-screen.
pub fn resolve_pip_geometry(
    saved: Option<PipGeometry>,
    monitors: &[MonitorWorkArea],
) -> PipGeometry {
    let valid_monitors: Vec<MonitorWorkArea> = monitors
        .iter()
        .copied()
        .filter(|m| m.width > 0 && m.height > 0)
        .collect();

    if valid_monitors.is_empty() {
        let (w, h) = match saved {
            Some(g) => (
                g.width.clamp(PIP_MIN_WIDTH, PIP_MAX_WIDTH),
                g.height.clamp(PIP_MIN_HEIGHT, PIP_MAX_HEIGHT),
            ),
            None => (PIP_DEFAULT_WIDTH, PIP_DEFAULT_HEIGHT),
        };
        return PipGeometry {
            x: PIP_FALLBACK_MARGIN,
            y: PIP_FALLBACK_MARGIN,
            width: w,
            height: h,
        };
    }

    let primary = valid_monitors
        .iter()
        .copied()
        .find(|m| m.is_primary)
        .unwrap_or(valid_monitors[0]);

    if let Some(raw) = saved {
        let normalized = PipGeometry {
            x: raw.x,
            y: raw.y,
            width: raw.width.clamp(PIP_MIN_WIDTH, PIP_MAX_WIDTH),
            height: raw.height.clamp(PIP_MIN_HEIGHT, PIP_MAX_HEIGHT),
        };

        // 1. Exact fit inside any available monitor work area -> keep untouched.
        if valid_monitors.iter().any(|m| m.contains_rect(normalized)) {
            return normalized;
        }

        // 2. Saved center still belongs to a connected monitor -> clamp inside its work area
        //    so the PiP never covers the taskbar or hangs off-edge.
        let center_x = normalized.x.saturating_add((normalized.width / 2) as i32);
        let center_y = normalized.y.saturating_add((normalized.height / 2) as i32);
        if let Some(host) = valid_monitors
            .iter()
            .copied()
            .find(|m| m.contains_point(center_x, center_y))
        {
            return clamp_into_work_area(normalized, host);
        }

        // 3. Saved monitor disconnected or out of range -> relocate to primary bottom-right
        //    while preserving the user's preferred dimensions (clamped to primary work area).
        return bottom_right_in_work_area(normalized.width, normalized.height, primary);
    }

    bottom_right_in_work_area(PIP_DEFAULT_WIDTH, PIP_DEFAULT_HEIGHT, primary)
}

fn clamp_into_work_area(rect: PipGeometry, area: MonitorWorkArea) -> PipGeometry {
    let width = rect.width.min(area.width);
    let height = rect.height.min(area.height);
    let max_x = area.right().saturating_sub(width as i32);
    let max_y = area.bottom().saturating_sub(height as i32);
    PipGeometry {
        x: rect.x.clamp(area.x, max_x.max(area.x)),
        y: rect.y.clamp(area.y, max_y.max(area.y)),
        width,
        height,
    }
}

fn bottom_right_in_work_area(
    desired_width: u32,
    desired_height: u32,
    area: MonitorWorkArea,
) -> PipGeometry {
    let width = desired_width
        .clamp(PIP_MIN_WIDTH, PIP_MAX_WIDTH)
        .min(area.width);
    let height = desired_height
        .clamp(PIP_MIN_HEIGHT, PIP_MAX_HEIGHT)
        .min(area.height);
    let x = area
        .right()
        .saturating_sub(width as i32)
        .saturating_sub(PIP_FALLBACK_MARGIN)
        .max(area.x);
    let y = area
        .bottom()
        .saturating_sub(height as i32)
        .saturating_sub(PIP_FALLBACK_MARGIN)
        .max(area.y);
    PipGeometry {
        x,
        y,
        width,
        height,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn primary_1080p() -> MonitorWorkArea {
        // 1920x1080 display with 40 px bottom Windows taskbar -> work area 1920x1040.
        MonitorWorkArea {
            x: 0,
            y: 0,
            width: 1920,
            height: 1040,
            is_primary: true,
        }
    }

    fn right_secondary_1440p() -> MonitorWorkArea {
        MonitorWorkArea {
            x: 1920,
            y: 0,
            width: 2560,
            height: 1400,
            is_primary: false,
        }
    }

    fn left_secondary_1080p() -> MonitorWorkArea {
        MonitorWorkArea {
            x: -1920,
            y: 0,
            width: 1920,
            height: 1040,
            is_primary: false,
        }
    }

    #[test]
    fn defaults_to_primary_bottom_right_with_16px_margin_above_taskbar() {
        let resolved = resolve_pip_geometry(None, &[primary_1080p()]);
        assert_eq!(
            resolved,
            PipGeometry {
                x: 1920 - PIP_DEFAULT_WIDTH as i32 - 16,
                y: 1040 - PIP_DEFAULT_HEIGHT as i32 - 16,
                width: PIP_DEFAULT_WIDTH,
                height: PIP_DEFAULT_HEIGHT,
            }
        );
    }

    #[test]
    fn preserves_valid_position_on_connected_secondary_monitor() {
        let saved = PipGeometry {
            x: 4000,
            y: 1000,
            width: 400,
            height: 240,
        };
        let resolved =
            resolve_pip_geometry(Some(saved), &[primary_1080p(), right_secondary_1440p()]);
        assert_eq!(resolved, saved);
    }

    #[test]
    fn preserves_valid_position_on_negative_coordinate_left_monitor() {
        let saved = PipGeometry {
            x: -500,
            y: 700,
            width: 360,
            height: 210,
        };
        let resolved =
            resolve_pip_geometry(Some(saved), &[left_secondary_1080p(), primary_1080p()]);
        assert_eq!(resolved, saved);
    }

    #[test]
    fn relocates_to_primary_bottom_right_when_secondary_monitor_disconnects() {
        let saved_on_secondary = PipGeometry {
            x: 4000,
            y: 1000,
            width: 420,
            height: 240,
        };
        // Secondary monitor unplugged; only primary remains.
        let resolved = resolve_pip_geometry(Some(saved_on_secondary), &[primary_1080p()]);
        assert_eq!(
            resolved,
            PipGeometry {
                x: 1920 - 420 - 16,
                y: 1040 - 240 - 16,
                width: 420,
                height: 240,
            }
        );
    }

    #[test]
    fn relocates_when_left_monitor_disconnects() {
        let saved_on_left = PipGeometry {
            x: -1800,
            y: 200,
            width: 360,
            height: 210,
        };
        let resolved = resolve_pip_geometry(Some(saved_on_left), &[primary_1080p()]);
        assert_eq!(
            resolved,
            PipGeometry {
                x: 1920 - 360 - 16,
                y: 1040 - 210 - 16,
                width: 360,
                height: 210,
            }
        );
    }

    #[test]
    fn clamps_partially_overlapping_taskbar_back_into_work_area() {
        // Window bottom at 1070 overlaps the 40 px taskbar (work area bottom is 1040),
        // while center (1680, 965) is still inside the primary work area.
        let overlapping = PipGeometry {
            x: 1500,
            y: 860,
            width: 360,
            height: 210,
        };
        let resolved = resolve_pip_geometry(Some(overlapping), &[primary_1080p()]);
        assert_eq!(
            resolved,
            PipGeometry {
                x: 1500,
                y: 1040 - 210,
                width: 360,
                height: 210,
            }
        );
    }

    #[test]
    fn clamps_undersized_and_oversized_dimensions_to_limits() {
        let tiny = PipGeometry {
            x: 100,
            y: 100,
            width: 120,
            height: 80,
        };
        let resolved_tiny = resolve_pip_geometry(Some(tiny), &[primary_1080p()]);
        assert_eq!(
            (resolved_tiny.width, resolved_tiny.height),
            (PIP_MIN_WIDTH, PIP_MIN_HEIGHT)
        );

        let huge = PipGeometry {
            x: 100,
            y: 100,
            width: 1200,
            height: 900,
        };
        let resolved_huge = resolve_pip_geometry(Some(huge), &[primary_1080p()]);
        assert_eq!(
            (resolved_huge.width, resolved_huge.height),
            (PIP_MAX_WIDTH, PIP_MAX_HEIGHT)
        );
    }

    #[test]
    fn sanitize_rejects_windows_minimized_sentinel_coordinates() {
        let bogus = PipGeometry {
            x: -32000,
            y: -32000,
            width: 360,
            height: 210,
        };
        assert_eq!(sanitize_geometry_for_save(bogus), None);
    }
}
