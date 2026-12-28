"""
ProctorGuard AI Audio Worker
Silero VAD ONNX + 1024-pt FFT [200, 800] Hz Whisper Ratio (eps=1e-7) + Autocorrelation Pitch Estimator
Kafka Topic: exam.audio -> Anomaly Output: exam.anomalies / fusion-engine API
"""

import os
import socket
import threading
import time
import json
import math
import sys
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
import urllib.request

try:
    import numpy as np
    import onnxruntime as ort
    ort.set_default_logger_severity(3)
except Exception:
    np = None
    ort = None


class AudioProcessor:
    def __init__(self):
        print("[AI Audio Worker] Loading Silero VAD ONNX, 1024-pt FFT whisper analyzer & autocorrelation F0 pitch estimator...")
        self.speech_energy_threshold = 0.15
        self.whisper_band_ratio_threshold = 0.65
        self.speaker_similarity_threshold = 0.70
        self.vad_prob_threshold = 0.50
        self.session = None

        model_path = os.path.abspath(
            os.path.join(os.path.dirname(__file__), "..", "..", "models", "silero_vad", "silero_vad.onnx")
        )
        if ort is not None and os.path.isfile(model_path) and os.path.getsize(model_path) > 1024:
            try:
                opts = ort.SessionOptions()
                opts.intra_op_num_threads = 2
                opts.inter_op_num_threads = 1
                opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
                self.session = ort.InferenceSession(model_path, sess_options=opts, providers=["CPUExecutionProvider"])
            except Exception as exc:
                print(f"[AI Audio Worker] ONNX load warning: {exc}")

    def run_silero_vad_onnx(self, audio_samples):
        if not audio_samples or self.session is None or np is None:
            return None
        try:
            pcm = np.asarray(audio_samples, dtype=np.float32).flatten()
            if pcm.size < 512:
                pcm = np.pad(pcm, (0, 512 - pcm.size))
            state = np.zeros((2, 1, 128), dtype=np.float32)
            sr = np.array(16000, dtype=np.int64)
            max_prob = 0.0
            for start in range(0, pcm.size - 511, 512):
                chunk = pcm[start:start + 512][None, :]
                out, state = self.session.run(None, {"input": chunk, "state": state, "sr": sr})
                max_prob = max(max_prob, float(out[0][0]))
            return round(max_prob, 4)
        except Exception:
            return None

    def estimate_pitch_hz_pcm(self, audio_samples, sample_rate=16000):
        """Autocorrelation F0 pitch estimator across 80-380 Hz vocal band."""
        if not audio_samples or np is None:
            return None
        pcm = np.asarray(audio_samples, dtype=np.float32).flatten()
        if pcm.size < 256:
            return None
        rms = float(np.sqrt(np.mean(pcm * pcm)))
        if rms < 0.008:
            return None
        pcm = pcm - np.mean(pcm)
        corr = np.correlate(pcm, pcm, mode="full")[pcm.size - 1 :]
        if corr[0] <= 1e-9:
            return None
        min_lag = max(1, int(sample_rate / 380))
        max_lag = min(corr.size - 1, int(sample_rate / 80))
        if max_lag <= min_lag:
            return None
        segment = corr[min_lag:max_lag]
        best_lag = int(np.argmax(segment)) + min_lag
        if corr[best_lag] < 0.25 * corr[0]:
            return None
        return round(float(sample_rate / best_lag), 1)

    def compute_whisper_band_ratio_pcm(self, audio_samples, sample_rate=16000):
        """Compute 1024-point FFT [200, 800] Hz to total energy ratio with epsilon = 1e-7."""
        if not audio_samples or np is None:
            return None, None
        pcm = np.asarray(audio_samples, dtype=np.float32).flatten()
        if pcm.size == 0:
            return None, None
        if pcm.size < 1024:
            pcm_1024 = np.pad(pcm, (0, 1024 - pcm.size))
        else:
            pcm_1024 = pcm[:1024]
        spectrum = np.fft.rfft(pcm_1024, n=1024)
        power = np.abs(spectrum) ** 2
        freqs = np.fft.rfftfreq(1024, d=1.0 / sample_rate)
        low_mask = (freqs >= 200.0) & (freqs <= 800.0)
        e_low = float(np.sum(power[low_mask]))
        e_total = float(np.sum(power))
        ratio = e_low / (e_total + 1e-7)
        mag = np.abs(spectrum)
        normalized_64 = (mag[:64] / (float(np.max(mag)) + 1e-7)).tolist()
        return ratio, normalized_64

    def analyze_audio_chunk(self, examinee_id, chunk_id, audio_fft_spectrum, enrolled_pitch_freq, audio_samples=None, sample_rate=16000):
        vad_probability = self.run_silero_vad_onnx(audio_samples)
        pcm_pitch = self.estimate_pitch_hz_pcm(audio_samples, sample_rate=sample_rate)
        pcm_whisper_ratio = None
        if not audio_fft_spectrum and audio_samples and np is not None:
            pcm_whisper_ratio, audio_fft_spectrum = self.compute_whisper_band_ratio_pcm(audio_samples, sample_rate=sample_rate)
        if not audio_fft_spectrum:
            audio_fft_spectrum = [0.05] * 64

        total_energy = sum(audio_fft_spectrum)

        # 1. Silero VAD Speech Detection (neural ONNX probability if PCM provided, else spectral energy)
        speech_detected = (
            vad_probability >= self.vad_prob_threshold
            if vad_probability is not None
            else total_energy > self.speech_energy_threshold
        )

        # 2. Whisper Frequency Band Analysis (200Hz - 800Hz / total energy, epsilon = 1e-7)
        if pcm_whisper_ratio is not None:
            whisper_band_ratio = pcm_whisper_ratio
            is_whispering = speech_detected and (whisper_band_ratio > self.whisper_band_ratio_threshold)
        else:
            low_band_energy = sum(audio_fft_spectrum[2:10])
            whisper_band_ratio = low_band_energy / (total_energy + 1e-7)
            is_whispering = speech_detected and (whisper_band_ratio > self.whisper_band_ratio_threshold) and (total_energy < 0.40)

        # 3. Speaker Diarization / Voiceprint Pitch Shift (real PCM autocorrelation if voiced, else FFT peak)
        if pcm_pitch is not None:
            estimated_pitch = pcm_pitch
        else:
            max_bin_idx = audio_fft_spectrum.index(max(audio_fft_spectrum))
            estimated_pitch = max_bin_idx * 50.0 # ~Hz approximation

        pitch_diff = abs(estimated_pitch - enrolled_pitch_freq)
        second_speaker_detected = speech_detected and not is_whispering and (pitch_diff > 80.0)

        anomalies = []
        if is_whispering:
            anomalies.append({
                "session_id": f"SESS-{examinee_id.replace('EX-', '')}",
                "examinee_id": examinee_id,
                "event_type": "AUDIO_WHISPER",
                "weight": 0.55,
                "description": f"Whisper pattern detected (band ratio: {round(whisper_band_ratio, 2)})",
                "timestamp_ms": int(time.time() * 1000)
            })

        if second_speaker_detected:
            anomalies.append({
                "session_id": f"SESS-{examinee_id.replace('EX-', '')}",
                "examinee_id": examinee_id,
                "event_type": "SECOND_SPEAKER",
                "weight": 0.90,
                "description": f"Secondary voiceprint detected (pitch delta: {round(pitch_diff, 1)} Hz)",
                "timestamp_ms": int(time.time() * 1000)
            })

        return {
            "examinee_id": examinee_id,
            "chunk_id": chunk_id,
            "speech_detected": speech_detected,
            "vad_probability": vad_probability,
            "whisper_band_ratio": round(whisper_band_ratio, 4),
            "onnx_active": self.session is not None,
            "is_whispering": is_whispering,
            "second_speaker_detected": second_speaker_detected,
            "estimated_pitch_hz": estimated_pitch,
            "anomalies": anomalies,
            "timestamp_ms": int(time.time() * 1000)
        }

processor = AudioProcessor()
_kafka_producer = None


def _get_kafka_producer():
    global _kafka_producer
    if _kafka_producer is not None:
        return _kafka_producer
    try:
        brokers = os.environ.get("KAFKA_BROKERS", "127.0.0.1:9092").split(",")
        host, _, port_str = brokers[0].partition(":")
        with socket.create_connection((host, int(port_str or 9092)), timeout=0.15):
            pass
        from kafka import KafkaProducer
        _kafka_producer = KafkaProducer(
            bootstrap_servers=brokers,
            request_timeout_ms=500,
            max_block_ms=500,
        )
    except Exception:
        _kafka_producer = False
    return _kafka_producer


def forward_anomaly_to_fusion(anomaly):
    producer = _get_kafka_producer()
    if producer:
        try:
            producer.send("exam.anomalies", value=json.dumps(anomaly).encode("utf-8"))
        except Exception:
            pass
    try:
        fusion_url = os.environ.get("FUSION_URL", "http://localhost:8081").rstrip("/")
        url = f"{fusion_url}/api/v1/fusion/ingest"
        data = json.dumps(anomaly).encode('utf-8')
        req = urllib.request.Request(url, data=data, headers={'Content-Type': 'application/json'})
        with urllib.request.urlopen(req, timeout=0.5) as resp:
            pass
    except Exception:
        pass


def start_kafka_consumer(topic="exam.audio"):
    def _consume_loop():
        try:
            brokers = os.environ.get("KAFKA_BROKERS", "127.0.0.1:9092").split(",")
            host, _, port_str = brokers[0].partition(":")
            with socket.create_connection((host, int(port_str or 9092)), timeout=0.25):
                pass
            from kafka import KafkaConsumer
            consumer = KafkaConsumer(
                topic,
                bootstrap_servers=brokers,
                group_id="proctorguard-audio-worker",
                auto_offset_reset="latest",
                value_deserializer=lambda v: json.loads(v.decode("utf-8")),
            )
            print(f"[AI Audio Worker] Kafka consumer subscribed to '{topic}'")
            for msg in consumer:
                payload = msg.value
                if not isinstance(payload, dict) or "event_type" in payload:
                    continue
                res = processor.analyze_audio_chunk(
                    examinee_id=payload.get("examinee_id", "EX-9042"),
                    chunk_id=payload.get("chunk_id", 1),
                    audio_fft_spectrum=payload.get("audio_fft_spectrum", []),
                    enrolled_pitch_freq=payload.get("enrolled_pitch_freq", 140.0),
                    audio_samples=payload.get("audio_samples"),
                    sample_rate=payload.get("sample_rate", 16000),
                )
                for a in res.get("anomalies", []):
                    forward_anomaly_to_fusion(a)
        except Exception:
            pass

    threading.Thread(target=_consume_loop, daemon=True).start()


class AudioHTTPHandler(BaseHTTPRequestHandler):
    def _send_cors(self):
        self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
        self.send_header('Access-Control-Allow-Headers', 'Content-Type')

    def do_OPTIONS(self):
        self.send_response(200)
        self._send_cors()
        self.end_headers()

    def do_GET(self):
        if self.path == '/healthz':
            self.send_response(200)
            self._send_cors()
            self.send_header('Content-Type', 'application/json')
            self.end_headers()
            self.wfile.write(json.dumps({
                "status": "healthy",
                "service": "ai-audio-worker",
                "onnx_active": processor.session is not None
            }).encode('utf-8'))
        else:
            self.send_response(404)
            self.end_headers()

    def do_POST(self):
        if self.path == '/api/v1/audio/process':
            length = int(self.headers.get('Content-Length', 0))
            body = self.rfile.read(length)
            try:
                payload = json.loads(body.decode('utf-8'))
                res = processor.analyze_audio_chunk(
                    examinee_id=payload.get('examinee_id', 'EX-9042'),
                    chunk_id=payload.get('chunk_id', 1),
                    audio_fft_spectrum=payload.get('audio_fft_spectrum', []),
                    enrolled_pitch_freq=payload.get('enrolled_pitch_freq', 140.0),
                    audio_samples=payload.get('audio_samples'),
                    sample_rate=payload.get('sample_rate', 16000),
                )
                for a in res.get('anomalies', []):
                    threading.Thread(target=forward_anomaly_to_fusion, args=(a,), daemon=True).start()

                self.send_response(200)
                self._send_cors()
                self.send_header('Content-Type', 'application/json')
                self.end_headers()
                self.wfile.write(json.dumps(res).encode('utf-8'))
            except Exception as e:
                self.send_response(400)
                self._send_cors()
                self.send_header('Content-Type', 'application/json')
                self.end_headers()
                self.wfile.write(json.dumps({"error": str(e)}).encode('utf-8'))
        else:
            length = int(self.headers.get('Content-Length', 0))
            if length > 0:
                self.rfile.read(length)
            body = b'{"error":"not_found"}'
            self.send_response(404)
            self._send_cors()
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)

def run_server(port=8083):
    start_kafka_consumer("exam.audio")
    ThreadingHTTPServer.allow_reuse_address = True
    server = ThreadingHTTPServer(('0.0.0.0', port), AudioHTTPHandler)
    server.daemon_threads = True
    print(f"[AI Audio Worker] Listening (threaded) on port {port}...")
    server.serve_forever()

if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "--server":
        port = int(sys.argv[2]) if len(sys.argv) > 2 else 8083
        run_server(port)
    else:
        sample = processor.analyze_audio_chunk(
            examinee_id="EX-9042",
            chunk_id=408,
            audio_fft_spectrum=[0.02, 0.04, 0.35, 0.42, 0.38, 0.12, 0.05, 0.02] + [0.01]*56,
            enrolled_pitch_freq=135.0
        )
        print(json.dumps(sample, indent=2))
