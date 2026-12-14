#!/usr/bin/env python3
"""
ProctorGuard Unified Multi-Agent Platform Orchestrator
Launches and monitors all 7 architectural tiers:
- Tier 1: Go API Gateway (:8080)
- Tier 2: Go Temporal Fusion Engine (:8081)
- Tier 3: AI FaceNet Vision Worker (:8082)
- Tier 4: AI Silero VAD Audio Worker (:8083)
- Tier 5: AI DeBERTa NLP Collusion Worker (:8084)
- Tier 6: Desktop Client Kiosk App (:5173)
- Tier 7: Standalone Examiner Portal (:5174)
"""

from collections import deque
import subprocess
import time
import sys
import os
import shutil
import threading
import urllib.request
import signal

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def _docker_image_exists(image_tag):
    if not shutil.which("docker"):
        return False
    try:
        res = subprocess.run(
            ["docker", "image", "inspect", image_tag],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=3,
        )
        return res.returncode == 0
    except Exception:
        return False


def resolve_go_cmd(service_dir, binary_name, port):
    image_tag = f"proctorguard/{binary_name}:2.4.0"
    if sys.platform == "win32" and _docker_image_exists(image_tag):
        container_name = f"pg-{binary_name}"
        return [
            "docker", "run", "--rm", "--name", container_name,
            "-e", "REDIS_ADDR=host.docker.internal:6379",
            "-e", "FUSION_URL=http://host.docker.internal:8081",
            "-e", "VISION_URL=http://host.docker.internal:8082",
            "-e", "AUDIO_URL=http://host.docker.internal:8083",
            "-e", "NLP_URL=http://host.docker.internal:8084",
            "-e", "MINIO_ENDPOINT=http://host.docker.internal:9000",
            "-e", "TIMESCALE_ADDR=host.docker.internal:5432",
            "-e", "LIVEKIT_URL=http://host.docker.internal:7880",
            "-p", f"{port}:{port}",
            image_tag,
        ]
    exe_name = f"{binary_name}.exe" if sys.platform == "win32" else binary_name
    exe_path = os.path.join(service_dir, exe_name)
    if shutil.which("go"):
        return ["go", "run", "."]
    if os.path.isfile(exe_path):
        return [exe_path]
    return ["go", "run", "main.go"]


SERVICES = [
    {
        "name": "API Gateway (Go)",
        "cmd": resolve_go_cmd(os.path.join(BASE_DIR, "services", "api-gateway"), "api-gateway", 8080),
        "cwd": os.path.join(BASE_DIR, "services", "api-gateway"),
        "url": "http://localhost:8080/healthz",
        "port": 8080,
        "container": "pg-api-gateway"
    },
    {
        "name": "Fusion Engine (Go)",
        "cmd": resolve_go_cmd(os.path.join(BASE_DIR, "services", "fusion-engine"), "fusion-engine", 8081),
        "cwd": os.path.join(BASE_DIR, "services", "fusion-engine"),
        "url": "http://localhost:8081/healthz",
        "port": 8081,
        "container": "pg-fusion-engine"
    },
    {
        "name": "AI Vision Worker",
        "cmd": [sys.executable, "worker.py", "--server", "8082"],
        "cwd": os.path.join(BASE_DIR, "services", "ai-vision-worker"),
        "url": "http://localhost:8082/healthz",
        "port": 8082
    },
    {
        "name": "AI Audio Worker",
        "cmd": [sys.executable, "worker.py", "--server", "8083"],
        "cwd": os.path.join(BASE_DIR, "services", "ai-audio-worker"),
        "url": "http://localhost:8083/healthz",
        "port": 8083
    },
    {
        "name": "AI NLP Collusion Worker",
        "cmd": [sys.executable, "worker.py", "--server", "8084"],
        "cwd": os.path.join(BASE_DIR, "services", "ai-nlp-collusion"),
        "url": "http://localhost:8084/healthz",
        "port": 8084
    },
    {
        "name": "Desktop Client Kiosk",
        "cmd": ["npm", "run", "dev:desktop"],
        "cwd": BASE_DIR,
        "url": "http://localhost:5173",
        "port": 5173
    },
    {
        "name": "Examiner Web Portal",
        "cmd": ["npm", "run", "dev:examiner"],
        "cwd": BASE_DIR,
        "url": "http://localhost:5174",
        "port": 5174
    }
]

processes = []


def _drain_stderr(pipe, buffer):
    try:
        for line in pipe:
            buffer.append(line.rstrip())
    except Exception:
        pass
    finally:
        try:
            pipe.close()
        except Exception:
            pass

def check_service(url):
    try:
        req = urllib.request.Request(url, headers={'User-Agent': 'ProctorGuard-HealthCheck'})
        with urllib.request.urlopen(req, timeout=1.5) as resp:
            return resp.status in (200, 304)
    except Exception:
        return False

def shutdown_all(signum=None, frame=None):
    print("\n[!] Shutting down all ProctorGuard microservices...")
    for p, svc in processes:
        try:
            if svc.get("container") and svc["cmd"][0] == "docker":
                subprocess.run(
                    ["docker", "rm", "-f", svc["container"]],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
            if p.poll() is not None:
                continue
            if sys.platform == "win32":
                subprocess.run(
                    ["taskkill", "/F", "/T", "/PID", str(p.pid)],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
            else:
                p.terminate()
        except Exception:
            pass
    sys.exit(0)

def main():
    signal.signal(signal.SIGINT, shutdown_all)
    if hasattr(signal, "SIGTERM"):
        signal.signal(signal.SIGTERM, shutdown_all)

    print("==================================================================")
    print("   ProctorGuard: Unified Multi-Agent Proctoring Orchestrator      ")
    print("==================================================================")

    for svc in SERVICES:
        print(f"[*] Starting {svc['name']} (Port {svc['port']})...")
        if svc.get("container") and svc["cmd"][0] == "docker":
            subprocess.run(["docker", "rm", "-f", svc["container"]], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        shell_needed = sys.platform == "win32" and svc["cmd"][0] in ("npm", "go")
        try:
            p = subprocess.Popen(
                svc["cmd"],
                cwd=svc["cwd"],
                shell=shell_needed,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
                text=True
            )
            err_buf = deque(maxlen=15)
            if p.stderr:
                threading.Thread(target=_drain_stderr, args=(p.stderr, err_buf), daemon=True).start()
            svc["_err_buf"] = err_buf
            processes.append((p, svc))
        except FileNotFoundError as exc:
            print(f"  [!] Failed to launch {svc['name']}: {exc}")

    print("\n[*] Waiting for microservice warmup and health checks...\n")
    time.sleep(3)

    for attempt in range(1, 6):
        all_ready = True
        print(f"--- Health Check Round {attempt}/5 ---")
        for p, svc in processes:
            exit_code = p.poll()
            if exit_code is not None:
                err_buf = svc.get("_err_buf")
                err_msg = err_buf[-1] if err_buf else ""
                mark = f"EXITED (code {exit_code})" + (f" [{err_msg}]" if err_msg else "")
                all_ready = False
            else:
                status = check_service(svc["url"])
                mark = "READY [200 OK]" if status else "WAITING..."
                if not status:
                    all_ready = False
            print(f"  • {svc['name']:<28} -> {mark} ({svc['url']})")
        if all_ready:
            print("\n[+] All ProctorGuard microservices are healthy and actively streaming!")
            break
        time.sleep(2)

    print("\n==================================================================")
    print("  Active Endpoints:")
    print("  - Desktop Client Kiosk: http://localhost:5173")
    print("  - Examiner Web Portal:  http://localhost:5174")
    print("  - API Gateway:          http://localhost:8080")
    print("  - Fusion Anomaly Engine:http://localhost:8081")
    print("==================================================================")
    print("Press Ctrl+C to terminate all services.\n")

    try:
        while True:
            time.sleep(5)
    except KeyboardInterrupt:
        shutdown_all()

if __name__ == "__main__":
    main()
