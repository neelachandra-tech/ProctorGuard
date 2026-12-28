# System Architecture

The following diagram illustrates the end-to-end data pipeline from the edge kiosk client through stream ingestion, neural inference workers, continuous risk scoring, and evidence storage.

```mermaid
flowchart LR

    subgraph "1. Edge & Client Tier (Tauri v2 / Rust)"
        Kiosk["React 18 / Tauri v2 Kiosk Client"]
        Hooks["Win32 Hooks (WH_KEYBOARD_LL) & process_watchdog.rs"]
        CPUID["CPUID Hypervisor & SetupAPI PnP Audit"]

        Kiosk --> Hooks
        Kiosk --> CPUID
    end

    subgraph "2. Ingestion & Streaming Bus"
        LiveKit["LiveKit SFU (WebRTC Media)"]
        Kafka["Apache Kafka (exam.frames / exam.audio / exam.submissions / exam.anomalies)"]
        Gateway["Go API Gateway (:8080 • Auth, HTTP/Proxy, LiveKit JWT)"]
    end

    subgraph "3. ONNX Inference Workers (HTTP + Kafka Consumers)"
        Vision["Vision Worker (facenet.onnx Box + 16x16 Sobel + Box Gaze)"]
        Audio["Audio Worker (Silero VAD + 1024-pt FFT [200,800] Hz, eps=1e-7)"]
        NLP["NLP Worker (DeBERTa-v3 768-d ONNX + 3-gram Jaccard, alpha=0.70)"]
    end

    subgraph "4. Scoring Engine (Go)"
        RiskEngine["Exponential Decay Risk Engine<br/>R(t) = min(1, (1/beta) * sum w_i e^(-lambda(t-t_i)))<br/>beta=3.0, lambda=0.00005 ms^-1"]
    end

    subgraph "5. Evidence Vault"
        Redis[("Redis 7.2 (Session State)")]
        TimescaleDB[("TimescaleDB / PG 16 (Audit Digests)")]
        MinIO[("MinIO S3 (SHA-256 JSON EvidenceBundle at R >= 0.70)")]
    end

    Kiosk -->|"A/V Tracks"| LiveKit
    Kiosk -->|"Telemetry, Keystrokes, Frames, Audio"| Gateway
    Gateway --> Kafka
    Gateway --> Vision
    Gateway --> Audio
    Gateway --> NLP
    Kafka --> Vision
    Kafka --> Audio
    Kafka --> NLP

    Vision -->|"exam.anomalies / HTTP"| RiskEngine
    Audio -->|"exam.anomalies / HTTP"| RiskEngine
    NLP -->|"exam.anomalies / HTTP"| RiskEngine

    RiskEngine --> Redis
    RiskEngine -->|"Event Digests"| TimescaleDB
    RiskEngine -->|"Auto JSON EvidenceBundle (R >= 0.70)"| MinIO
```
