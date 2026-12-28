"""
ProctorGuard AI Vision Worker
Face Bounding-Box Detection (facenet.onnx) + 16x16 Luminance/Sobel Descriptor + Box-Based Gaze Estimator
Kafka Topic: exam.frames -> Anomaly Output: exam.anomalies / fusion-engine API
"""

import base64
import math
import os
import socket
import threading
import time
import json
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

try:
    import cv2
except Exception:
    cv2 = None


def _nms_boxes(boxes, scores, iou_thresh=0.3):
    if len(boxes) == 0:
        return []
    x1, y1, x2, y2 = boxes[:, 0], boxes[:, 1], boxes[:, 2], boxes[:, 3]
    areas = (x2 - x1) * (y2 - y1)
    order = scores.argsort()[::-1]
    keep = []
    while order.size > 0:
        i = int(order[0])
        keep.append(i)
        xx1 = np.maximum(x1[i], x1[order[1:]])
        yy1 = np.maximum(y1[i], y1[order[1:]])
        xx2 = np.minimum(x2[i], x2[order[1:]])
        yy2 = np.minimum(y2[i], y2[order[1:]])
        w = np.maximum(0.0, xx2 - xx1)
        h = np.maximum(0.0, yy2 - yy1)
        inter = w * h
        iou = inter / (areas[i] + areas[order[1:]] - inter + 1e-9)
        order = order[np.where(iou <= iou_thresh)[0] + 1]
    return keep


class VisionProcessor:
    def __init__(self):
        print("[AI Vision Worker] Initializing facenet.onnx detector, 16x16 luminance/Sobel descriptor & box-based gaze estimator...")
        self.gaze_yaw_threshold_deg = 25.0
        self.gaze_pitch_threshold_deg = 20.0
        self.gaze_min_duration_sec = 1.8
        self.facenet_match_threshold = 0.78
        self.face_score_threshold = 0.70
        self._gaze_lock = threading.Lock()
        self._gaze_stray_since = {}
        self.session = None
        self.input_name = "input"
        self.eye_cascade = None

        if cv2 is not None:
            try:
                cascade_path = os.path.join(cv2.data.haarcascades, "haarcascade_eye.xml")
                if os.path.isfile(cascade_path):
                    self.eye_cascade = cv2.CascadeClassifier(cascade_path)
            except Exception:
                self.eye_cascade = None

        model_path = os.path.abspath(
            os.path.join(os.path.dirname(__file__), "..", "..", "models", "facenet", "facenet.onnx")
        )
        if ort is not None and os.path.isfile(model_path) and os.path.getsize(model_path) > 1024:
            try:
                opts = ort.SessionOptions()
                opts.intra_op_num_threads = 2
                opts.inter_op_num_threads = 1
                opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
                self.session = ort.InferenceSession(model_path, sess_options=opts, providers=["CPUExecutionProvider"])
                self.input_name = self.session.get_inputs()[0].name
            except Exception as exc:
                print(f"[AI Vision Worker] ONNX load warning: {exc}")

    def _extract_face_descriptor(self, frame, norm_box):
        """Extract deterministic 512-d L2-normalized multi-scale luminance + gradient descriptor from face crop."""
        h, w = frame.shape[:2]
        x1 = max(0, min(w - 1, int(norm_box[0] * w)))
        y1 = max(0, min(h - 1, int(norm_box[1] * h)))
        x2 = max(x1 + 2, min(w, int(norm_box[2] * w)))
        y2 = max(y1 + 2, min(h, int(norm_box[3] * h)))
        crop = frame[y1:y2, x1:x2]
        gray = cv2.cvtColor(cv2.resize(crop, (64, 64)), cv2.COLOR_BGR2GRAY).astype(np.float32) / 255.0

        # 16x16 mean luminance grid (256 dims) + 16x16 Sobel gradient magnitude grid (256 dims) = 512 dims
        lum_grid = cv2.resize(gray, (16, 16), interpolation=cv2.INTER_AREA).flatten()
        gx = cv2.Sobel(gray, cv2.CV_32F, 1, 0, ksize=3)
        gy = cv2.Sobel(gray, cv2.CV_32F, 0, 1, ksize=3)
        grad_mag = np.sqrt(gx * gx + gy * gy)
        grad_grid = cv2.resize(grad_mag, (16, 16), interpolation=cv2.INTER_AREA).flatten()

        vec = np.concatenate([lum_grid, grad_grid]).astype(np.float32)
        vec = vec - np.mean(vec)
        norm = float(np.linalg.norm(vec))
        if norm > 1e-6:
            vec = vec / norm
        return vec.tolist(), crop

    def analyze_frame_onnx(self, image_b64):
        if not image_b64 or self.session is None or np is None or cv2 is None:
            return None, None, None, None
        try:
            raw_b64 = image_b64.split(",", 1)[1] if "," in image_b64 else image_b64
            img_bytes = base64.b64decode(raw_b64)
            arr = np.frombuffer(img_bytes, dtype=np.uint8)
            frame = cv2.imdecode(arr, cv2.IMREAD_COLOR)
            if frame is None:
                return None, None, None, None
            rgb = cv2.cvtColor(cv2.resize(frame, (320, 240)), cv2.COLOR_BGR2RGB).astype(np.float32)
            tensor = np.transpose((rgb - 127.0) / 128.0, (2, 0, 1))[None, ...]
            scores, boxes = self.session.run(None, {self.input_name: tensor})
            face_scores = scores[0, :, 1]
            mask = face_scores >= self.face_score_threshold
            if not np.any(mask):
                return 0, None, None, None
            filtered_boxes = boxes[0][mask]
            filtered_scores = face_scores[mask]
            keep = _nms_boxes(filtered_boxes, filtered_scores)
            primary_box = filtered_boxes[keep[0]]
            descriptor, crop = self._extract_face_descriptor(frame, primary_box)

            cx = float((primary_box[0] + primary_box[2]) * 0.5)
            cy = float((primary_box[1] + primary_box[3]) * 0.5)
            est_yaw = round((cx - 0.5) * 90.0, 2)
            est_pitch = round((0.5 - cy) * 70.0, 2)

            eye_open = True
            if self.eye_cascade is not None and crop is not None:
                upper = cv2.cvtColor(crop[: max(2, crop.shape[0] // 2), :], cv2.COLOR_BGR2GRAY)
                eyes = self.eye_cascade.detectMultiScale(upper, scaleFactor=1.1, minNeighbors=2, minSize=(10, 10))
                eye_open = len(eyes) > 0

            return len(keep), descriptor, {"yaw": est_yaw, "pitch": est_pitch}, eye_open
        except Exception:
            return None, None, None, None

    def detect_faces_onnx(self, image_b64):
        face_count, _, _, _ = self.analyze_frame_onnx(image_b64)
        return face_count

    def fn_cosine_similarity(self, vec_a, vec_b):
        if not vec_a or not vec_b:
            return 0.0
        dot = sum(a * b for a, b in zip(vec_a, vec_b))
        norm_a = math.sqrt(sum(a * a for a in vec_a))
        norm_b = math.sqrt(sum(b * b for b in vec_b))
        return dot / (norm_a * norm_b + 1e-9)

    def process_frame(
        self,
        examinee_id,
        frame_id,
        enrolled_face_embedding,
        current_landmarks,
        gaze_vector,
        current_face_embedding=None,
        image_b64=None,
        gaze_duration_s=None,
    ):
        face_count, extracted_emb, est_gaze, eye_open = self.analyze_frame_onnx(image_b64)

        if gaze_vector and ("yaw" in gaze_vector or "pitch" in gaze_vector) and not gaze_vector.get("auto_estimate"):
            yaw = float(gaze_vector.get('yaw', 0.0))
            pitch = float(gaze_vector.get('pitch', 0.0))
        elif est_gaze is not None:
            yaw = est_gaze["yaw"]
            pitch = est_gaze["pitch"]
        else:
            yaw = 0.0
            pitch = 0.0

        # 1. Gaze Stray Evaluation (requires >= 1.8s sustained deviation)
        gaze_stray_raw = abs(yaw) > self.gaze_yaw_threshold_deg or abs(pitch) > self.gaze_pitch_threshold_deg
        if gaze_duration_s is not None:
            gaze_stray = gaze_stray_raw and float(gaze_duration_s) >= self.gaze_min_duration_sec
        else:
            now_sec = time.monotonic()
            with self._gaze_lock:
                if gaze_stray_raw:
                    since = self._gaze_stray_since.setdefault(examinee_id, now_sec)
                    gaze_stray = (now_sec - since) >= self.gaze_min_duration_sec
                else:
                    self._gaze_stray_since.pop(examinee_id, None)
                    gaze_stray = False
        
        # Determine Gaze Target Direction
        if yaw > 25.0:
            target = "LOOKING_RIGHT_OFFSCREEN"
        elif yaw < -25.0:
            target = "LOOKING_LEFT_OFFSCREEN"
        elif pitch < -20.0:
            target = "LOOKING_DOWN_DESK_PHONE"
        elif pitch > 20.0:
            target = "LOOKING_UP_CEILING"
        else:
            target = "CENTER_SCREEN"

        # 2. ONNX Multi-Face Headcount & Real Crop Face Re-Auth Cosine Distance
        if current_face_embedding is not None:
            probe_embedding = current_face_embedding
        elif extracted_emb is not None and enrolled_face_embedding:
            probe_embedding = extracted_emb
        else:
            probe_embedding = enrolled_face_embedding

        reauth_similarity = round(self.fn_cosine_similarity(enrolled_face_embedding, probe_embedding), 4)
        reauth_passed = reauth_similarity >= self.facenet_match_threshold and (face_count is None or face_count == 1)

        anomalies = []
        if gaze_stray:
            anomalies.append({
                "session_id": f"SESS-{examinee_id.replace('EX-', '')}",
                "examinee_id": examinee_id,
                "event_type": "GAZE_STRAY",
                "weight": 0.45,
                "description": f"Head/gaze deviated off-screen ({target}, yaw {yaw}°, pitch {pitch}°)",
                "target_direction": target,
                "yaw": yaw,
                "pitch": pitch,
                "timestamp_ms": int(time.time() * 1000)
            })

        if face_count == 0:
            anomalies.append({
                "session_id": f"SESS-{examinee_id.replace('EX-', '')}",
                "examinee_id": examinee_id,
                "event_type": "FACE_MISSING",
                "weight": 0.70,
                "description": "No face detected in camera frame",
                "face_count": face_count,
                "timestamp_ms": int(time.time() * 1000)
            })
        elif face_count is not None and face_count > 1:
            anomalies.append({
                "session_id": f"SESS-{examinee_id.replace('EX-', '')}",
                "examinee_id": examinee_id,
                "event_type": "MULTIPLE_FACES",
                "weight": 0.95,
                "description": f"Multiple faces detected in frame ({face_count} faces)",
                "face_count": face_count,
                "timestamp_ms": int(time.time() * 1000)
            })

        if reauth_similarity < self.facenet_match_threshold and (
            face_count is None or face_count >= 1 or current_face_embedding is not None
        ):
            anomalies.append({
                "session_id": f"SESS-{examinee_id.replace('EX-', '')}",
                "examinee_id": examinee_id,
                "event_type": "FACE_MISMATCH",
                "weight": 0.85,
                "description": f"Face descriptor similarity dropped to {reauth_similarity}",
                "similarity": reauth_similarity,
                "face_count": face_count,
                "timestamp_ms": int(time.time() * 1000)
            })

        return {
            "examinee_id": examinee_id,
            "frame_id": frame_id,
            "gaze_target": target,
            "gaze_vector": {"yaw": yaw, "pitch": pitch},
            "eye_open": eye_open if eye_open is not None else True,
            "face_count": face_count if face_count is not None else 1,
            "onnx_active": self.session is not None,
            "extracted_embedding": extracted_emb,
            "reauth_similarity": reauth_similarity,
            "reauth_passed": reauth_passed,
            "anomalies": anomalies,
            "timestamp_ms": int(time.time() * 1000)
        }

processor = VisionProcessor()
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


def start_kafka_consumer(topic="exam.frames"):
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
                group_id="proctorguard-vision-worker",
                auto_offset_reset="latest",
                value_deserializer=lambda v: json.loads(v.decode("utf-8")),
            )
            print(f"[AI Vision Worker] Kafka consumer subscribed to '{topic}'")
            for msg in consumer:
                payload = msg.value
                if not isinstance(payload, dict) or "event_type" in payload:
                    continue
                res = processor.process_frame(
                    examinee_id=payload.get("examinee_id", "EX-9042"),
                    frame_id=payload.get("frame_id", 1),
                    enrolled_face_embedding=payload.get("enrolled_face_embedding", [0.05] * 512),
                    current_landmarks=payload.get("current_landmarks", []),
                    gaze_vector=payload.get("gaze_vector", {}),
                    current_face_embedding=payload.get("current_face_embedding"),
                    image_b64=payload.get("image_b64"),
                    gaze_duration_s=payload.get("gaze_duration_s"),
                )
                for a in res.get("anomalies", []):
                    forward_anomaly_to_fusion(a)
        except Exception:
            pass

    threading.Thread(target=_consume_loop, daemon=True).start()


class VisionHTTPHandler(BaseHTTPRequestHandler):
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
                "service": "ai-vision-worker",
                "onnx_active": processor.session is not None
            }).encode('utf-8'))
        else:
            self.send_response(404)
            self.end_headers()

    def do_POST(self):
        if self.path == '/api/v1/vision/process':
            length = int(self.headers.get('Content-Length', 0))
            body = self.rfile.read(length)
            try:
                payload = json.loads(body.decode('utf-8'))
                res = processor.process_frame(
                    examinee_id=payload.get('examinee_id', 'EX-9042'),
                    frame_id=payload.get('frame_id', 1),
                    enrolled_face_embedding=payload.get('enrolled_face_embedding', [0.05]*512),
                    current_landmarks=payload.get('current_landmarks', []),
                    gaze_vector=payload.get('gaze_vector', {}),
                    current_face_embedding=payload.get('current_face_embedding'),
                    image_b64=payload.get('image_b64'),
                    gaze_duration_s=payload.get('gaze_duration_s'),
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

def run_server(port=8082):
    start_kafka_consumer("exam.frames")
    ThreadingHTTPServer.allow_reuse_address = True
    server = ThreadingHTTPServer(('0.0.0.0', port), VisionHTTPHandler)
    server.daemon_threads = True
    print(f"[AI Vision Worker] Listening (threaded) on port {port}...")
    server.serve_forever()

if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "--server":
        port = int(sys.argv[2]) if len(sys.argv) > 2 else 8082
        run_server(port)
    else:
        sample = processor.process_frame(
            examinee_id="EX-9042",
            frame_id=1024,
            enrolled_face_embedding=[0.01] * 512,
            current_landmarks=[],
            gaze_vector={"yaw": 32.4, "pitch": 5.1, "roll": 0.2}
        )
        print(json.dumps(sample, indent=2))
