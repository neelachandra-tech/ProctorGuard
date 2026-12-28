import base64
import importlib.util
import json
import os
import threading
import unittest
import urllib.error
import urllib.request
from http.server import HTTPServer

import cv2
import numpy as np

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def load_worker_module(rel_path, module_name):
    full_path = os.path.join(ROOT_DIR, rel_path)
    spec = importlib.util.spec_from_file_location(module_name, full_path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


vision_mod = load_worker_module(os.path.join("services", "ai-vision-worker", "worker.py"), "vision_worker")
audio_mod = load_worker_module(os.path.join("services", "ai-audio-worker", "worker.py"), "audio_worker")
nlp_mod = load_worker_module(os.path.join("services", "ai-nlp-collusion", "worker.py"), "nlp_worker")


class TestAIWorkers(unittest.TestCase):
    def test_vision_onnx_blank_frame_and_mismatch(self):
        self.assertTrue(vision_mod.processor.session is not None)
        blank = np.zeros((240, 320, 3), dtype=np.uint8)
        ok, buf = cv2.imencode(".jpg", blank)
        self.assertTrue(ok)
        b64 = base64.b64encode(buf.tobytes()).decode("ascii")

        brief_res = vision_mod.processor.process_frame(
            examinee_id="EX-9042",
            frame_id=9,
            enrolled_face_embedding=[1.0, 0.0, 0.0],
            current_landmarks=[],
            gaze_vector={"yaw": 30.0, "pitch": 0.0},
            current_face_embedding=[0.0, 1.0, 0.0],
            image_b64=b64,
            gaze_duration_s=0.5,
        )
        brief_types = {a["event_type"] for a in brief_res["anomalies"]}
        self.assertNotIn("GAZE_STRAY", brief_types)

        res = vision_mod.processor.process_frame(
            examinee_id="EX-9042",
            frame_id=10,
            enrolled_face_embedding=[1.0, 0.0, 0.0],
            current_landmarks=[],
            gaze_vector={"yaw": 30.0, "pitch": 0.0},
            current_face_embedding=[0.0, 1.0, 0.0],
            image_b64=b64,
            gaze_duration_s=2.0,
        )
        self.assertTrue(res["onnx_active"])
        self.assertEqual(res["face_count"], 0)
        self.assertFalse(res["reauth_passed"])
        by_type = {a["event_type"]: a for a in res["anomalies"]}
        self.assertIn("GAZE_STRAY", by_type)
        self.assertEqual(by_type["GAZE_STRAY"]["weight"], 0.45)
        self.assertIn("FACE_MISSING", by_type)
        self.assertEqual(by_type["FACE_MISSING"]["weight"], 0.70)
        self.assertIn("FACE_MISMATCH", by_type)
        self.assertEqual(by_type["FACE_MISMATCH"]["weight"], 0.85)

    def test_audio_silero_onnx_and_whisper(self):
        self.assertTrue(audio_mod.processor.session is not None)
        pcm = (np.sin(2 * np.pi * 440.0 * np.arange(1024) / 16000.0) * 0.25).astype(np.float32).tolist()
        res = audio_mod.processor.analyze_audio_chunk(
            examinee_id="EX-9042",
            chunk_id=1,
            audio_fft_spectrum=[],
            enrolled_pitch_freq=140.0,
            audio_samples=pcm,
        )
        self.assertTrue(res["onnx_active"])
        self.assertIsNotNone(res["vad_probability"])

        whisper_fft = [0.01, 0.01, 0.08, 0.09, 0.08, 0.04] + [0.001] * 58
        whisper_res = audio_mod.processor.analyze_audio_chunk(
            examinee_id="EX-9042",
            chunk_id=2,
            audio_fft_spectrum=whisper_fft,
            enrolled_pitch_freq=140.0,
        )
        self.assertTrue(whisper_res["is_whispering"])
        self.assertEqual(whisper_res["anomalies"][0]["event_type"], "AUDIO_WHISPER")

    def test_nlp_deberta_onnx_collusion_flagging(self):
        self.assertTrue(nlp_mod.detector.session is not None)
        self.assertTrue(nlp_mod.detector.wordpiece_active)
        subs = {
            "EX-2004": "In Raft, leader election relies on randomized heartbeat timers and candidate term increments.",
            "EX-2012": "In Raft, leader election relies on randomized heartbeat timers and candidate term increments.",
            "EX-2099": "Photosynthesis converts solar photons into chemical ATP inside plant chloroplasts.",
        }
        res = nlp_mod.detector.analyze_cross_examinee_submissions("Q-ESSAY-02", subs)
        self.assertTrue(res["onnx_active"])
        self.assertTrue(res["tokenizer_active"])
        self.assertEqual(res["embedding_dim"], 768)
        self.assertEqual(len(res["flagged_collusion_pairs"]), 1)
        pair = res["flagged_collusion_pairs"][0]
        self.assertEqual(pair["examinee_a"], "EX-2004")
        self.assertEqual(pair["examinee_b"], "EX-2012")
        self.assertGreaterEqual(pair["similarity_score"], 0.99)

    def test_audio_autocorrelation_pitch_estimator(self):
        pcm_220 = (np.sin(2 * np.pi * 220.0 * np.arange(1600) / 16000.0) * 0.25).astype(np.float32).tolist()
        est = audio_mod.processor.estimate_pitch_hz_pcm(pcm_220, sample_rate=16000)
        self.assertIsNotNone(est)
        self.assertAlmostEqual(est, 220.0, delta=6.0)

    def test_http_post_unknown_path_returns_404(self):
        server = HTTPServer(("127.0.0.1", 0), vision_mod.VisionHTTPHandler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            req = urllib.request.Request(
                f"http://127.0.0.1:{port}/api/v1/unknown",
                data=b"{}",
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with self.assertRaises(urllib.error.HTTPError) as ctx:
                urllib.request.urlopen(req, timeout=2)
            self.assertEqual(ctx.exception.code, 404)
            ctx.exception.close()
        finally:
            server.shutdown()
            server.server_close()

    def test_audio_second_speaker_and_healthz(self):
        # Peak at bin 6 => ~300Hz vs enrolled 140Hz (+160Hz delta) with high energy
        fft = [0.05] * 64
        fft[6] = 0.85
        res = audio_mod.processor.analyze_audio_chunk(
            examinee_id="EX-9042",
            chunk_id=3,
            audio_fft_spectrum=fft,
            enrolled_pitch_freq=140.0,
        )
        self.assertTrue(res["second_speaker_detected"])
        self.assertEqual(res["anomalies"][0]["event_type"], "SECOND_SPEAKER")

        server = HTTPServer(("127.0.0.1", 0), nlp_mod.NLPHTTPHandler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            health = json.loads(urllib.request.urlopen(f"http://127.0.0.1:{port}/healthz", timeout=2).read())
            self.assertEqual(health["status"], "healthy")
            self.assertTrue(health["onnx_active"])

            req = urllib.request.Request(
                f"http://127.0.0.1:{port}/api/v1/nlp/analyze",
                data=json.dumps({
                    "question_id": "Q-1",
                    "submissions": {"EX-1": "Paxos quorum consensus", "EX-2": "Paxos quorum consensus"}
                }).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            body = json.loads(urllib.request.urlopen(req, timeout=2).read())
            self.assertEqual(len(body["flagged_collusion_pairs"]), 1)
        finally:
            server.shutdown()
            server.server_close()

    def test_vision_and_audio_http_endpoints(self):
        v_srv = HTTPServer(("127.0.0.1", 0), vision_mod.VisionHTTPHandler)
        a_srv = HTTPServer(("127.0.0.1", 0), audio_mod.AudioHTTPHandler)
        v_port = v_srv.server_address[1]
        a_port = a_srv.server_address[1]
        threading.Thread(target=v_srv.serve_forever, daemon=True).start()
        threading.Thread(target=a_srv.serve_forever, daemon=True).start()
        try:
            v_health = json.loads(urllib.request.urlopen(f"http://127.0.0.1:{v_port}/healthz", timeout=2).read())
            self.assertEqual(v_health["status"], "healthy")
            self.assertTrue(v_health["onnx_active"])

            v_req = urllib.request.Request(
                f"http://127.0.0.1:{v_port}/api/v1/vision/process",
                data=json.dumps({
                    "examinee_id": "EX-9042",
                    "frame_id": 5,
                    "enrolled_face_embedding": [1.0, 0.0, 0.0],
                    "gaze_vector": {"yaw": 4.0, "pitch": -2.0},
                }).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            v_body = json.loads(urllib.request.urlopen(v_req, timeout=2).read())
            self.assertTrue(v_body["reauth_passed"])
            self.assertEqual(v_body["gaze_target"], "CENTER_SCREEN")

            a_health = json.loads(urllib.request.urlopen(f"http://127.0.0.1:{a_port}/healthz", timeout=2).read())
            self.assertEqual(a_health["status"], "healthy")
            self.assertTrue(a_health["onnx_active"])

            pcm = (np.sin(2 * np.pi * 440.0 * np.arange(512) / 16000.0) * 0.2).astype(np.float32).tolist()
            a_req = urllib.request.Request(
                f"http://127.0.0.1:{a_port}/api/v1/audio/process",
                data=json.dumps({
                    "examinee_id": "EX-9042",
                    "chunk_id": 7,
                    "audio_fft_spectrum": [],
                    "enrolled_pitch_freq": 140.0,
                    "audio_samples": pcm,
                }).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            a_body = json.loads(urllib.request.urlopen(a_req, timeout=2).read())
            self.assertTrue(a_body["onnx_active"])
            self.assertIsNotNone(a_body["vad_probability"])
        finally:
            v_srv.shutdown()
            v_srv.server_close()
            a_srv.shutdown()
            a_srv.server_close()

    def test_audio_1024_fft_band_ratio(self):
        t = np.arange(1024) / 16000.0
        tone_440 = (np.sin(2 * np.pi * 440.0 * t) * 0.25).astype(np.float32).tolist()
        ratio_low, spec_low = audio_mod.processor.compute_whisper_band_ratio_pcm(tone_440, sample_rate=16000)
        self.assertIsNotNone(ratio_low)
        self.assertEqual(len(spec_low), 64)
        self.assertGreater(ratio_low, 0.90)

        tone_2000 = (np.sin(2 * np.pi * 2000.0 * t) * 0.25).astype(np.float32).tolist()
        ratio_high, _ = audio_mod.processor.compute_whisper_band_ratio_pcm(tone_2000, sample_rate=16000)
        self.assertIsNotNone(ratio_high)
        self.assertLess(ratio_high, 0.05)

    def test_nlp_strict_collusion_threshold(self):
        orig_compute = nlp_mod.detector.compute_embedding_similarity
        try:
            nlp_mod.detector.compute_embedding_similarity = lambda *_args, **_kwargs: 0.82
            res_eq = nlp_mod.detector.analyze_cross_examinee_submissions("Q-BOUND", {"EX-1": "a", "EX-2": "b"})
            self.assertEqual(len(res_eq["flagged_collusion_pairs"]), 0)

            nlp_mod.detector.compute_embedding_similarity = lambda *_args, **_kwargs: 0.8201
            res_gt = nlp_mod.detector.analyze_cross_examinee_submissions("Q-BOUND", {"EX-1": "a", "EX-2": "b"})
            self.assertEqual(len(res_gt["flagged_collusion_pairs"]), 1)
        finally:
            nlp_mod.detector.compute_embedding_similarity = orig_compute


if __name__ == "__main__":
    unittest.main()
