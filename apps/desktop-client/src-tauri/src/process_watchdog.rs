// Process Watchdog Audit Module (Screen-Capture & Remote-Control Detector)
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DetectedProcess {
    pub pid: u32,
    pub name: String,
    pub category: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProcessAuditReport {
    pub total_scanned: usize,
    pub blacklisted_found: Vec<DetectedProcess>,
    pub status: String,
}

#[cfg(any(target_os = "windows", test))]
const BLACKLISTED_APPS: &[(&str, &str)] = &[
    ("obs64.exe", "SCREEN_RECORDER"),
    ("obs32.exe", "SCREEN_RECORDER"),
    ("obs.exe", "SCREEN_RECORDER"),
    ("teamviewer.exe", "REMOTE_DESKTOP"),
    ("anydesk.exe", "REMOTE_DESKTOP"),
    ("discord.exe", "VOICE_CHAT"),
    ("sharex.exe", "SCREEN_CAPTURE"),
    ("snippingtool.exe", "SCREEN_CAPTURE"),
    ("screenrec.exe", "SCREEN_RECORDER"),
];

#[cfg(any(target_os = "windows", test))]
fn classify_blacklisted(exe_name: &str) -> Option<&'static str> {
    let lower = exe_name.to_ascii_lowercase();
    for (pattern, category) in BLACKLISTED_APPS {
        if lower == *pattern {
            return Some(category);
        }
    }
    None
}

#[cfg(target_os = "windows")]
pub fn audit_running_processes() -> ProcessAuditReport {
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
    };

    let mut total_scanned: usize = 0;
    let mut blacklisted_found = Vec::new();

    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE || snapshot == 0 {
            return ProcessAuditReport {
                total_scanned: 0,
                blacklisted_found,
                status: "SNAPSHOT_UNAVAILABLE".to_string(),
            };
        }

        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;

        if Process32FirstW(snapshot, &mut entry) != 0 {
            loop {
                total_scanned += 1;
                let len = entry
                    .szExeFile
                    .iter()
                    .position(|&c| c == 0)
                    .unwrap_or(entry.szExeFile.len());
                let name = String::from_utf16_lossy(&entry.szExeFile[..len]);
                if let Some(category) = classify_blacklisted(&name) {
                    blacklisted_found.push(DetectedProcess {
                        pid: entry.th32ProcessID,
                        name,
                        category: category.to_string(),
                    });
                }
                if Process32NextW(snapshot, &mut entry) == 0 {
                    break;
                }
            }
        }
        CloseHandle(snapshot);
    }

    let status = if blacklisted_found.is_empty() {
        "PROCESS_AUDIT_CLEAN".to_string()
    } else {
        "BLACKLISTED_PROCESS_DETECTED".to_string()
    };

    ProcessAuditReport {
        total_scanned,
        blacklisted_found,
        status,
    }
}

#[cfg(not(target_os = "windows"))]
pub fn audit_running_processes() -> ProcessAuditReport {
    ProcessAuditReport {
        total_scanned: 0,
        blacklisted_found: Vec::new(),
        status: "NON_WINDOWS_HOST".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_blacklisted_tools_case_insensitively() {
        assert_eq!(classify_blacklisted("OBS64.EXE"), Some("SCREEN_RECORDER"));
        assert_eq!(classify_blacklisted("AnyDesk.exe"), Some("REMOTE_DESKTOP"));
        assert_eq!(classify_blacklisted("Discord.exe"), Some("VOICE_CHAT"));
        assert_eq!(classify_blacklisted("notepad.exe"), None);
    }
}
