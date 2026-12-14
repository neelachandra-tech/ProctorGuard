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
    DC -->|Keystroke & Stream Telemetry| GW
    GW -->|Publish Events| KAFKA
    VW & AW & NW -->|Produce Telemetry Streams| KAFKA
    FE -->|Consume Kafka Streams & Compute Exponential Decay Risk| REDIS
    EP -->|Fetch Real-Time Risk & Evidence Bundles| FE
```

---

## 🚀 Key Features & Capabilities

1. **Desktop OS Lockdown (Tauri v2 + Rust)**:
   - Low-level keyboard hook (`WH_KEYBOARD_LL`) blocking unauthorized key combinations (`Alt+Tab`, `Win`, `PrintScreen`).
   - Hardware CPUID hypervisor bit detection blocking Virtual Machines (`VMware`, `VirtualBox`, `KVM`).
   - Process watchdog auto-terminating blacklisted applications (`OBS`, `Discord`, `TeamViewer`).

2. **Multi-Modal AI Anomaly Workers**:
   - **FaceNet Vision**: Tracks gaze pitch/yaw vectors and headcount (missing or multiple faces).
   - **Silero VAD Audio**: Detects background whisper energy and secondary speaker pitch shifts.
   - **DeBERTa-v3 NLP**: Performs transformer embedding similarity analysis to detect copy-pasting and collusion across examinees.

3. **Temporal Decay Risk Score Fusion (Go)**:
   - Evaluates multi-channel risk using exponential decay $R(t) = \sum w_i e^{-\lambda \Delta t}$.
   - Categorizes examinee threat states: `CLEAR` (<35%), `SUSPICIOUS` (35%-70%), `CRITICAL` (>70%).

4. **Forensic Examiner Portal**:
   - Live concurrent session grid monitoring 1,000+ candidates.
   - DeBERTa pairwise collusion cluster graph visualizer.
   - Cryptographic SHA-256 evidence bundle inspector with gaze heatmaps, audio spectrums, and keystroke flight graphs.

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
│   ├── ai-vision-worker/    # Python ONNX FaceNet / UltraFace Gaze & Headcount Worker
│   ├── ai-audio-worker/     # Python ONNX Silero VAD Speech & Whisper Worker
│   ├── ai-nlp-collusion/    # Python ONNX DeBERTa/MiniLM Text Collusion Worker
│   └── test_workers.py      # AI Worker Unit Test Suite
├── infra/
│   ├── db/init.sql          # TimescaleDB Audit & Evidence Schema
│   ├── docker-compose.dev.yml
│   └── k8s/                 # Kubernetes Manifests
├── scripts/
│   ├── download_models.py   # ONNX Model Weight Manager
│   ├── run_backend_tests.py # Go Backend Vet & Test Runner (with Docker fallback)
│   └── start_platform.py    # Unified 7-Tier Platform Orchestrator
├── package.json
└── README.md
```

---

## 📄 License

Distributed under the MIT License. See `LICENSE` for details.
