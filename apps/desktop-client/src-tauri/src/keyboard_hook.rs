// Low-Level Win32 Keyboard Hook & Microsecond Keystroke Dynamics Engine
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Mutex;

#[cfg(target_os = "windows")]
use windows_sys::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
#[cfg(target_os = "windows")]
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
#[cfg(target_os = "windows")]
use windows_sys::Win32::System::Threading::GetCurrentThreadId;
#[cfg(target_os = "windows")]
use windows_sys::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, GetMessageW, PostThreadMessageW, SetWindowsHookExW, UnhookWindowsHookEx,
    KBDLLHOOKSTRUCT, LLKHF_ALTDOWN, MSG, WH_KEYBOARD_LL, WM_QUIT,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KeystrokeEvent {
    pub key_code: u32,
    pub key_char: String,
    pub event_type: String, // "KeyDown" | "KeyUp"
    pub timestamp_us: u64,
    pub dwell_time_ms: Option<f64>,
    pub flight_time_ms: Option<f64>,
    pub blocked: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KeystrokeDynamicsProfile {
    pub average_dwell_ms: f64,
    pub average_flight_ms: f64,
    pub dwell_variance: f64,
    pub total_events: usize,
    pub anomaly_score: f64, // 0.0 (perfect fit) to 1.0 (imposter)
}

static HOOK_ACTIVE: AtomicBool = AtomicBool::new(false);
static HOOK_THREAD_ID: AtomicU32 = AtomicU32::new(0);
static EVENT_BUFFER: Mutex<Option<VecDeque<KeystrokeEvent>>> = Mutex::new(None);

pub(crate) fn is_key_blocked(key_code: u32, alt_down: bool) -> bool {
    matches!(key_code, 91 | 92 | 44) || (matches!(key_code, 9 | 27) && alt_down)
}

#[cfg(target_os = "windows")]
unsafe extern "system" fn ll_keyboard_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code >= 0 && lparam != 0 && HOOK_ACTIVE.load(Ordering::SeqCst) {
        let kb = &*(lparam as *const KBDLLHOOKSTRUCT);
        let alt_down = (kb.flags & LLKHF_ALTDOWN) != 0;
        if is_key_blocked(kb.vkCode, alt_down) {
            return 1;
        }
    }
    CallNextHookEx(0, code, wparam, lparam)
}

pub fn is_hook_active() -> bool {
    HOOK_ACTIVE.load(Ordering::SeqCst)
}

pub fn init_keyboard_hook() -> bool {
    if let Ok(mut buffer) = EVENT_BUFFER.lock() {
        if buffer.is_none() {
            *buffer = Some(VecDeque::with_capacity(1000));
        }
    }
    if HOOK_ACTIVE.swap(true, Ordering::SeqCst) {
        return true;
    }

    #[cfg(target_os = "windows")]
    {
        std::thread::spawn(|| unsafe {
            if !HOOK_ACTIVE.load(Ordering::SeqCst) {
                return;
            }
            let tid = GetCurrentThreadId();
            HOOK_THREAD_ID.store(tid, Ordering::SeqCst);
            let hmod = GetModuleHandleW(std::ptr::null());
            let hook = SetWindowsHookExW(WH_KEYBOARD_LL, Some(ll_keyboard_proc), hmod, 0);
            if hook != 0 {
                let mut msg: MSG = std::mem::zeroed();
                while HOOK_ACTIVE.load(Ordering::SeqCst) && GetMessageW(&mut msg, 0, 0, 0) > 0 {}
                UnhookWindowsHookEx(hook);
            }
            HOOK_THREAD_ID.store(0, Ordering::SeqCst);
            HOOK_ACTIVE.store(false, Ordering::SeqCst);
        });
    }

    true
}

pub fn stop_keyboard_hook() -> bool {
    HOOK_ACTIVE.store(false, Ordering::SeqCst);
    #[cfg(target_os = "windows")]
    {
        let tid = HOOK_THREAD_ID.load(Ordering::SeqCst);
        if tid != 0 {
            unsafe {
                PostThreadMessageW(tid, WM_QUIT, 0, 0);
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = &HOOK_THREAD_ID;
    }
    true
}

pub fn record_keystroke_sample(
    key_code: u32,
    key_char: &str,
    event_type: &str,
    timestamp_us: u64,
    dwell_time_ms: Option<f64>,
    flight_time_ms: Option<f64>,
) -> KeystrokeEvent {
    let is_blocked = is_key_blocked(key_code, false);

    let evt = KeystrokeEvent {
        key_code,
        key_char: key_char.to_string(),
        event_type: event_type.to_string(),
        timestamp_us,
        dwell_time_ms,
        flight_time_ms,
        blocked: is_blocked,
    };

    if let Ok(mut lock) = EVENT_BUFFER.lock() {
        if let Some(ref mut queue) = *lock {
            if queue.len() >= 1000 {
                queue.pop_front();
            }
            queue.push_back(evt.clone());
        }
    }

    evt
}

pub fn calculate_dynamics_profile(events: &[KeystrokeEvent], baseline_dwell: f64, baseline_flight: f64) -> KeystrokeDynamicsProfile {
    let mut dwell_sum = 0.0;
    let mut dwell_count = 0;
    let mut flight_sum = 0.0;
    let mut flight_count = 0;

    for evt in events {
        if let Some(dwell) = evt.dwell_time_ms {
            dwell_sum += dwell;
            dwell_count += 1;
        }
        if let Some(flight) = evt.flight_time_ms {
            flight_sum += flight;
            flight_count += 1;
        }
    }

    let avg_dwell = if dwell_count > 0 { dwell_sum / dwell_count as f64 } else { baseline_dwell };
    let avg_flight = if flight_count > 0 { flight_sum / flight_count as f64 } else { baseline_flight };

    // Variance calculation
    let mut var_sum = 0.0;
    for evt in events {
        if let Some(dwell) = evt.dwell_time_ms {
            let diff = dwell - avg_dwell;
            var_sum += diff * diff;
        }
    }
    let dwell_var = if dwell_count > 0 { var_sum / dwell_count as f64 } else { 0.0 };

    // Distance metric against baseline
    let dwell_diff = (avg_dwell - baseline_dwell).abs() / (baseline_dwell + 1.0);
    let flight_diff = (avg_flight - baseline_flight).abs() / (baseline_flight + 1.0);

    let raw_score = (dwell_diff * 0.6) + (flight_diff * 0.4);
    let anomaly_score = raw_score.min(1.0).max(0.0);

    KeystrokeDynamicsProfile {
        average_dwell_ms: avg_dwell,
        average_flight_ms: avg_flight,
        dwell_variance: dwell_var,
        total_events: events.len(),
        anomaly_score,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocks_restricted_keys_and_alt_combos() {
        assert!(is_key_blocked(91, false));
        assert!(is_key_blocked(92, false));
        assert!(is_key_blocked(44, false));
        assert!(is_key_blocked(9, true));
        assert!(is_key_blocked(27, true));
        assert!(!is_key_blocked(9, false));
        assert!(!is_key_blocked(27, false));
        assert!(!is_key_blocked(65, false));
    }
}
