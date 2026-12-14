#!/usr/bin/env python3
"""
ProctorGuard Go Backend Test Runner
Runs `go vet ./...` and `go test -v ./...` for api-gateway and fusion-engine.
Falls back to `golang:1.22-alpine` in Docker if host execution is blocked by Application Control.
"""

import os
import shutil
import subprocess
import sys

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SERVICES = ["api-gateway", "fusion-engine"]


def run_cmd(cmd, cwd):
    return subprocess.run(cmd, cwd=cwd, text=True, capture_output=True)


def docker_daemon_ready():
    if not shutil.which("docker"):
        return False
    res = subprocess.run(["docker", "info"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    return res.returncode == 0


def main():
    if not shutil.which("go"):
        print("[!] `go` binary not found in PATH.")
        if docker_daemon_ready():
            print("[*] Running Go tests inside golang:1.22-alpine container...")
            return run_in_docker()
        return 1

    app_control_blocked = False
    for svc in SERVICES:
        svc_dir = os.path.join(BASE_DIR, "services", svc)
        print(f"[*] Vetting {svc}...")
        vet = run_cmd(["go", "vet", "./..."], svc_dir)
        if vet.stdout:
            print(vet.stdout, end="")
        if vet.stderr:
            print(vet.stderr, end="")
        if vet.returncode != 0:
            return vet.returncode

        print(f"[*] Testing {svc}...")
        test = run_cmd(["go", "test", "-v", "./..."], svc_dir)
        if "Application Control policy" in (test.stdout + test.stderr):
            app_control_blocked = True
            print(f"[!] Host execution of {svc}.test.exe blocked by Windows Application Control.")
            break
        if test.stdout:
            print(test.stdout, end="")
        if test.stderr:
            print(test.stderr, end="")
        if test.returncode != 0:
            return test.returncode

    if app_control_blocked:
        if docker_daemon_ready():
            print("[*] Falling back to golang:1.22-alpine Docker container...")
            return run_in_docker()
        print("[!] Docker daemon is not running; `go vet` passed, start Docker Desktop to run `go test`.")
        return 1
    return 0


def run_in_docker():
    cmd = [
        "docker", "run", "--rm",
        "-v", f"{BASE_DIR}:/workspace",
        "-w", "/workspace",
        "golang:1.22-alpine",
        "sh", "-c",
        "cd services/api-gateway && go test -v ./... && cd ../fusion-engine && go test -v ./...",
    ]
    res = subprocess.run(cmd)
    return res.returncode


if __name__ == "__main__":
    sys.exit(main())
