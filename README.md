# ProctorGuard: Multi-Agent Biometric Proctoring & AI Anomaly Fusion Platform

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Tauri](https://img.shields.io/badge/Tauri-v2.0-blueviolet.svg)](https://tauri.app/)
[![React](https://img.shields.io/badge/React-18-61dafb.svg)](https://react.dev/)
[![Go](https://img.shields.io/badge/Go-1.22-00ADD8.svg)](https://go.dev/)
[![ONNX Runtime](https://img.shields.io/badge/ONNX_Runtime-1.30-yellow.svg)](https://onnxruntime.ai/)

**ProctorGuard** is an enterprise-grade, multi-agent remote proctoring architecture designed to detect cheating across visual, audio, keystroke biometric, and NLP text channels in real time.

---

## 🏛️ System Architecture

```mermaid
graph TD
    subgraph Client Tier
        DC["Desktop Kiosk App (React 18 + Tauri v2 Rust Hooks)"]
        EP["Examiner Web Portal (Standalone React 18 + Tailwind)"]
    end

    subgraph Core Services Tier (Go)
        GW["API Gateway (Port 8080 • LiveKit JWT)"]
        FE["Anomaly Fusion Engine (Port 8081 • SSE + MinIO + TimescaleDB)"]
    end

    subgraph AI Microservice Workers (Python + ONNX)
        VW["FaceNet Vision Worker (Headcount & Gaze Vector)"]
        AW["Silero VAD Audio Worker (Voice Activity & Pitch)"]
        NW["DeBERTa NLP Collusion Worker (Answer Similarity)"]
    end

    subgraph Message Broker & Persistence
        KAFKA[("Apache Kafka (Port 9092)")]
        REDIS[("Redis State Store (Port 6379)")]
    end

    DC -->|POST /api/v1/session/verify| GW
    DC -->|Keystroke, Frame & Audio Telemetry| GW
    GW -->|HTTP Proxy / Events| VW & AW & NW
    KAFKA -->|Consume Raw Streams| VW & AW & NW
    VW & AW & NW -->|Produce exam.anomalies| KAFKA
    VW & AW & NW -->|POST /api/v1/fusion/ingest| FE
    FE -->|Persist Session State| REDIS
    EP -->|SSE /api/v1/fusion/stream & Evidence Bundles| FE
```

---

## 🚀 Key Features & Capabilities

1. **Desktop OS Lockdown (Tauri v2 + Rust)**:
   - Low-level keyboard hook (`WH_KEYBOARD_LL`) blocking unauthorized keys (`Win` `91/92`, `PrintScreen` `44`, `Alt+Tab`, `Alt+Esc`).
   - Hardware CPUID hypervisor leaf check (`0x1` ECX bit 31, `0x40000000` signatures) aborting VM entry with `CRITICAL_RISK_VM_DETECTED`.
   - SetupAPI PnP audit flagging virtual camera/audio drivers (OBS Virtual Camera, ManyCam, VoiceMeeter, VB-Audio Cable, DroidCam) and blocking entry.
   - `process_watchdog.rs` scanning active processes against disallowed capture/remote-desktop binaries.

2. **Multi-Modal AI Anomaly Workers (HTTP + Kafka Consumers -> `exam.anomalies`)**:
   - **Vision (`facenet.onnx`)**: Bounding-box face detection, 16×16 luminance + Sobel descriptor cosine verification (`< 0.78`), and box-based gaze checks (`|yaw|>25°` or `|pitch|>20°` for `≥ 1.8 s`).
   - **Audio (`silero_vad.onnx`)**: Voice activity gating, 1024-point FFT `[200, 800]` Hz energy ratio ($\epsilon = 10^{-7}$, `> 0.65` triggers `AUDIO_WHISPER`), and autocorrelation pitch jump detection (`> 80 Hz` triggers `SECOND_SPEAKER`).
   - **NLP (`deberta_collusion.onnx`)**: Microsoft DeBERTa-v3-base **768-d** ONNX embeddings fused with 3-gram Jaccard overlap ($\alpha = 0.70$, `> 0.82` triggers `COLLUSION_PAIR`).

3. **Temporal Decay Risk Score Fusion (Go)**:
   - Evaluates multi-channel risk using $R(t) = \min\left(1.0, \frac{1}{\beta} \sum w_i e^{-\lambda (t - t_i)}\right)$ with $\beta = 3.0$, $\lambda = 0.00005\,\text{ms}^{-1}$ ($t_{1/2} \approx 13.86\,\text{s}$).
   - Operational bands: `CLEAR` (`< 0.35`), `SUSPICIOUS` (`0.35–0.70`), `CRITICAL` (`≥ 0.70`).
   - Reaching `CRITICAL` automatically persists a SHA-256-hashed JSON `EvidenceBundle` (events, actions, integrity hash over canonical JSON) to MinIO S3 and TimescaleDB without archiving raw video/audio clips.

4. **Forensic Examiner Portal**:
   - Live concurrent session grid subscribed to `/api/v1/fusion/stream` (SSE).
   - DeBERTa-v3 pairwise collusion matrix viewer and SHA-256 `EvidenceBundle` inspector.

---

## 💻 Quick Start & Commands

```bash
# 1. Initialize ONNX model directory stubs
npm run setup:models

# 2. Build all frontend client & portal bundles
npm run build

# 3. Run full test suite (Go microservices + Python AI workers)
npm test

# 4. Launch Entire Platform (All 7 tiers with live health checks)
npm run start:all

# Alternatively, launch individual layers:
npm run dev:desktop   # Desktop Candidate Kiosk (http://localhost:5173)
npm run dev:examiner  # Standalone Examiner Portal (http://localhost:5174)
```

### 🔌 Microservice Ports & REST API Endpoints
- **API Gateway (`:8080`)**:
  - `POST /api/v1/auth/login` & `POST /api/v1/auth/register` (PBKDF2 + HS256 JWT issuance; `EXAMINEE` / `PROCTOR` RBAC)
  - `GET  /api/v1/auth/me` (Authenticated profile metadata)
  - `POST /api/v1/biometrics/enroll` (Persist real captured 512-d face descriptor, voice pitch $F_0$, and keystroke baselines)
  - `GET/POST /api/v1/exams` (Fetch scheduled exams / publish new exam questions as `PROCTOR`)
  - `POST /api/v1/exam/submit` & `GET /api/v1/exam/submissions` (Submit answers & trigger cross-examinee NLP collusion check)
  - `POST /api/v1/session/verify` (Candidate session auth, LiveKit JWT issuance & hypervisor barrier)
  - `GET  /api/v1/sessions` (`PROCTOR`: Active candidate sessions list)
  - `POST /api/v1/telemetry/event` & `POST /api/v1/telemetry/keystroke` (Lockdown & typing telemetry)
  - `POST/GET /api/v1/appeals` (Post-exam candidate grievance appeal submission & retrieval)
  - `POST /api/v1/ai/vision/process`, `/api/v1/ai/audio/process`, `/api/v1/ai/nlp/analyze` & `/api/v1/fusion/*` (Authenticated gateway reverse-proxy routes)
- **Seeded Local Accounts (Development)**:
  - Candidate (`:5173`): `alex.rivera@university.edu` / `exam2026` (or register any new candidate account)
  - Proctor (`:5174`): `proctor@university.edu` / `proctor2026`
- **Anomaly Fusion Engine (`:8081`)**:
  - `POST /api/v1/fusion/session/register` (Register verified session metadata before anomalies)
  - `POST /api/v1/fusion/ingest` (Ingest anomaly event & calculate exponential decay)
  - `GET  /api/v1/fusion/states` (Real-time active candidate threat grid)
  - `GET  /api/v1/fusion/state?session_id=...` (Single session risk status)
  - `GET  /api/v1/fusion/evidence?session_id=...` (Cryptographic SHA-256 evidence bundle)
  - `GET  /api/v1/fusion/bundles?session_id=...` (`PROCTOR`: List archived `EvidenceBundle` snapshots from memory/TimescaleDB)
  - `POST /api/v1/fusion/intervene` (Examiner actions: WARN, PAUSE, TERMINATE)
  - `GET  /api/v1/fusion/stream` (Live Server-Sent Events stream for examiner portal)
- **AI Vision Worker (`:8082`)**:
  - `POST /api/v1/vision/process` (FaceNet re-auth & L2CS gaze pitch/yaw vector)
- **AI Audio Worker (`:8083`)**:
  - `POST /api/v1/audio/process` (Silero VAD whisper & secondary voiceprint detection)
- **AI NLP Collusion Worker (`:8084`)**:
  - `POST /api/v1/nlp/analyze` (DeBERTa cross-candidate text similarity matrix)


---

## 📂 Project Structure

```
ProctorGuard/
├── apps/
│   ├── desktop-client/      # React 18 + Tauri v2 Kiosk Application (Win32 hooks & SetupDi PnP audit)
│   └── examiner-portal/     # Standalone React 18 Examiner Web Portal
├── services/
│   ├── api-gateway/         # Go HTTP Session Verification, LiveKit JWT & Keystroke Service
│   ├── fusion-engine/       # Go Temporal Decay Engine, SSE, Redis, MinIO & TimescaleDB Vault
│   ├── ai-vision-worker/    # Python ONNX facenet.onnx Box + 16x16 Sobel + Box Gaze Worker
│   ├── ai-audio-worker/     # Python ONNX Silero VAD + 1024-pt FFT Whisper Worker
│   ├── ai-nlp-collusion/    # Python ONNX DeBERTa-v3 (768-d) Text Collusion Worker
│   ├── requirements.txt     # Shared Python worker dependencies (matches CI)
│   └── test_workers.py      # AI Worker Unit Test Suite
├── infra/
│   ├── db/init.sql          # TimescaleDB Audit & Evidence Schema
│   ├── docker-compose.dev.yml
│   └── k8s/                 # Kubernetes Manifests
├── scripts/
│   ├── download_models.py   # ONNX Model Weight Manager
│   ├── evaluate_benchmarks.py # Offline Evaluation Harness (user-supplied datasets)
│   ├── smoke_test_e2e.py    # End-to-End Live Stack Smoke Test
│   ├── run_backend_tests.py # Go Backend Vet & Test Runner (with Docker fallback)
│   └── start_platform.py    # Unified 7-Tier Platform Orchestrator
├── package.json
└── README.md
```

### Production Environment Secrets
Set `PROCTORGUARD_ENV=production` to enforce startup secret validation (services fail fast if any required variable is unset):
- **API Gateway (`:8080`):** `AUTH_JWT_SECRET`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`
- **Fusion Engine (`:8081`):** `MINIO_ACCESS_KEY`, `MINIO_SECRET_KEY`, `TIMESCALE_PASSWORD`

---

## 📄 License

Distributed under the MIT License. See `LICENSE` for details.
