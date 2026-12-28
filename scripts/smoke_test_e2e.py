#!/usr/bin/env python3
"""
ProctorGuard End-to-End Smoke Test
Verifies live API Gateway (:8080) -> Fusion Engine (:8081) -> SSE stream ->
auto-archived EvidenceBundle retrieval (/api/v1/fusion/bundles).
"""

import argparse
import json
import sys
import time
import urllib.error
import urllib.request


def http_json(url, method="GET", body=None, token=None, timeout=5):
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.status, json.loads(resp.read().decode("utf-8"))


def run_smoke_test(gateway_url, proctor_id, proctor_pw, examinee_id, examinee_pw):
    gw = gateway_url.rstrip("/")
    session_id = f"SESS-SMOKE-{int(time.time()) % 100000}"

    print("[1/6] Checking API Gateway healthz...")
    status, health = http_json(f"{gw}/healthz")
    assert status == 200 and health.get("status") == "healthy", f"Unexpected healthz: {health}"

    print("[2/6] Authenticating examinee & proctor...")
    _, ex_auth = http_json(f"{gw}/api/v1/auth/login", "POST", {"identifier": examinee_id, "password": examinee_pw})
    _, pr_auth = http_json(f"{gw}/api/v1/auth/login", "POST", {"identifier": proctor_id, "password": proctor_pw})
    ex_tok, pr_tok = ex_auth["token"], pr_auth["token"]

    print("[3/6] Verifying session and confirming VM rejection (403)...")
    try:
        http_json(f"{gw}/api/v1/session/verify", "POST", {"session_id": session_id + "-VM", "device_token": "DEV", "is_vm": True}, ex_tok)
        raise AssertionError("Expected HTTP 403 for VM session")
    except urllib.error.HTTPError as err:
        assert err.code == 403, f"Expected 403, got {err.code}"
        err.close()

    status, verify = http_json(
        f"{gw}/api/v1/session/verify",
        "POST",
        {"session_id": session_id, "device_token": "DEV-SMOKE", "is_vm": False},
        ex_tok,
    )
    assert status == 200 and verify.get("session_jwt"), f"Verify failed: {verify}"

    print("[4/6] Pushing CRITICAL burst to trigger auto-archived EvidenceBundle...")
    now_ms = int(time.time() * 1000)
    for ev_type in ("FACE_MISMATCH", "MULTIPLE_FACES", "SECOND_SPEAKER"):
        http_json(
            f"{gw}/api/v1/telemetry/event",
            "POST",
            {"session_id": session_id, "event_type": ev_type, "severity": "CRITICAL", "description": "smoke test", "timestamp_ms": now_ms},
            ex_tok,
        )
    time.sleep(0.6)

    print("[5/6] Verifying RBAC and archived EvidenceBundle listing...")
    try:
        http_json(f"{gw}/api/v1/fusion/bundles?session_id={session_id}", "GET", token=ex_tok)
        raise AssertionError("Expected HTTP 403 for EXAMINEE on /api/v1/fusion/bundles")
    except urllib.error.HTTPError as err:
        assert err.code == 403, f"Expected 403, got {err.code}"
        err.close()

    status, bundles_resp = http_json(f"{gw}/api/v1/fusion/bundles?session_id={session_id}", "GET", token=pr_tok)
    assert status == 200 and bundles_resp.get("total", 0) >= 1, f"Expected archived bundle, got {bundles_resp}"
    assert bundles_resp["bundles"][0].get("integrity_hash_sha256"), "Missing SHA-256 hash"

    print("[6/6] Checking SSE stream handshake (/api/v1/fusion/stream)...")
    sse_req = urllib.request.Request(f"{gw}/api/v1/fusion/stream?token={pr_tok}")
    with urllib.request.urlopen(sse_req, timeout=5) as resp:
        first_line = resp.readline().decode("utf-8").strip()
        assert "CONNECTED" in first_line, f"Unexpected SSE handshake: {first_line}"

    print(f"[PASS] End-to-end smoke test succeeded for session {session_id}!")


def main():
    parser = argparse.ArgumentParser(description="ProctorGuard E2E Smoke Test")
    parser.add_argument("--gateway-url", default="http://localhost:8080")
    parser.add_argument("--proctor-id", default="proctor@university.edu")
    parser.add_argument("--proctor-pw", default="proctor2026")
    parser.add_argument("--examinee-id", default="alex.rivera@university.edu")
    parser.add_argument("--examinee-pw", default="exam2026")
    args = parser.parse_args()
    run_smoke_test(args.gateway_url, args.proctor_id, args.proctor_pw, args.examinee_id, args.examinee_pw)


if __name__ == "__main__":
    main()
