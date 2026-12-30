#!/usr/bin/env python3
"""
ProctorGuard Rust / Tauri Verification Runner
Runs `cargo check` and `cargo test --lib` for apps/desktop-client/src-tauri.
Falls back seamlessly to WSL2 Ubuntu or a cached Linux Docker container when
host execution is unavailable or blocked by Windows Application Control (os error 4551).
"""

import os
import shutil
import subprocess
import sys

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TAURI_DIR = os.path.join(BASE_DIR, "apps", "desktop-client", "src-tauri")
DIST_DIR = os.path.join(BASE_DIR, "apps", "desktop-client", "dist")
CI_IMAGE = "proctorguard/rust-ci:stable-v3"

RUST_CI_DOCKERFILE = """FROM rust:1-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends \\
    pkg-config \\
    mingw-w64 \\
    libgtk-3-dev \\
    libwebkit2gtk-4.1-dev \\
    libjavascriptcoregtk-4.1-dev \\
    libsoup-3.0-dev \\
    libayatana-appindicator3-dev \\
    librsvg2-dev \\
    && rm -rf /var/lib/apt/lists/*
RUN rustup target add x86_64-pc-windows-msvc
"""


def run_cmd(cmd, cwd=BASE_DIR, input_text=None):
    return subprocess.run(cmd, cwd=cwd, input=input_text, text=True, capture_output=True)


def docker_daemon_ready():
    if not shutil.which("docker"):
        return False
    return subprocess.run(["docker", "info"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0


def ensure_frontend_dist():
    if os.path.isdir(DIST_DIR) and os.path.isfile(os.path.join(DIST_DIR, "index.html")):
        return True
    print("[*] apps/desktop-client/dist missing; building desktop bundle first...")
    npm_bin = "npm.cmd" if os.name == "nt" else "npm"
    res = subprocess.run([npm_bin, "run", "build:desktop"], cwd=BASE_DIR)
    return res.returncode == 0


def wsl_cargo_available():
    if os.name != "nt" or not shutil.which("wsl"):
        return False
    probe = run_cmd(["wsl", "-d", "Ubuntu", "--", "bash", "-lc", "command -v cargo >/dev/null 2>&1"])
    return probe.returncode == 0


def run_in_wsl():
    drive, rest = os.path.splitdrive(BASE_DIR)
    drive_letter = drive.rstrip(":").lower()
    wsl_repo = f"/mnt/{drive_letter}{rest.replace(os.sep, '/')}"
    script = (
        f"set -e\n"
        f"cd '{wsl_repo}/apps/desktop-client/src-tauri'\n"
        f"CARGO_TARGET_DIR=/tmp/pg-wsl-target cargo check\n"
        f"CARGO_TARGET_DIR=/tmp/pg-wsl-target cargo test --lib\n"
    )
    print("[*] Running Rust check & unit tests inside WSL2 Ubuntu...")
    return subprocess.run(["wsl", "-d", "Ubuntu", "--", "bash", "-lc", script]).returncode


def ensure_docker_image():
    check = run_cmd(["docker", "image", "inspect", CI_IMAGE])
    if check.returncode == 0:
        return True
    print(f"[*] Building cached Rust CI verification image ({CI_IMAGE})...")
    build = subprocess.run(
        ["docker", "build", "-t", CI_IMAGE, "-"],
        input=RUST_CI_DOCKERFILE,
        text=True,
    )
    return build.returncode == 0


def run_in_docker():
    if not ensure_docker_image():
        print("[!] Failed to build Docker Rust CI image.")
        return 1
    print("[*] Running Rust Windows cross-check + Linux unit tests inside Docker...")
    shell_cmd = (
        "set -e; "
        "export CARGO_TARGET_DIR=/tmp/pg-target; "
        "export RC=x86_64-w64-mingw32-windres RC_x86_64_pc_windows_msvc=x86_64-w64-mingw32-windres; "
        "cargo check --manifest-path apps/desktop-client/src-tauri/Cargo.toml --target x86_64-pc-windows-msvc; "
        "cargo check --manifest-path apps/desktop-client/src-tauri/Cargo.toml; "
        "cargo test --lib --manifest-path apps/desktop-client/src-tauri/Cargo.toml"
    )
    cmd = [
        "docker", "run", "--rm",
        "-v", f"{BASE_DIR}:/workspace",
        "-v", "proctorguard-cargo-registry:/usr/local/cargo/registry",
        "-v", "proctorguard-cargo-git:/usr/local/cargo/git",
        "-v", "proctorguard-rust-target:/tmp/pg-target",
        "-w", "/workspace",
        CI_IMAGE,
        "bash", "-c", shell_cmd,
    ]
    return subprocess.run(cmd).returncode


def is_app_control_blocked(output):
    lowered = output.lower()
    return (
        "os error 4551" in lowered
        or "application control policy" in lowered
        or "0x800711c7" in lowered
        or "output path is not a writable directory" in lowered
    )


def main():
    if not ensure_frontend_dist():
        print("[!] Could not prepare apps/desktop-client/dist for tauri::generate_context!().")
        return 1

    force_docker = "--docker" in sys.argv
    if not force_docker and shutil.which("cargo"):
        print("[*] Checking Rust/Tauri workspace on host...")
        check = run_cmd(["cargo", "check"], cwd=TAURI_DIR)
        combined = (check.stdout or "") + (check.stderr or "")
        if is_app_control_blocked(combined):
            print("[!] Host Rust proc-macro execution blocked by Windows Application Control (os error 4551).")
        else:
            if check.stdout:
                print(check.stdout, end="")
            if check.stderr:
                print(check.stderr, end="")
            if check.returncode != 0:
                return check.returncode
            print("[*] Running Rust unit tests on host...")
            test = run_cmd(["cargo", "test", "--lib"], cwd=TAURI_DIR)
            test_combined = (test.stdout or "") + (test.stderr or "")
            if is_app_control_blocked(test_combined):
                print("[!] Host Rust test binary blocked by Windows Application Control (os error 4551).")
            else:
                if test.stdout:
                    print(test.stdout, end="")
                if test.stderr:
                    print(test.stderr, end="")
                return test.returncode
    elif not force_docker:
        print("[!] `cargo` binary not found in host PATH.")

    if not force_docker and wsl_cargo_available():
        return run_in_wsl()

    if docker_daemon_ready():
        return run_in_docker()

    print("[!] Neither unrestricted host Cargo, WSL2 Cargo, nor a running Docker daemon is available.")
    return 1


if __name__ == "__main__":
    sys.exit(main())
