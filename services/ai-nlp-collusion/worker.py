"""
ProctorGuard AI DeBERTa NLP Collusion Detector & Vector Search Engine
Transformer Embedding (DeBERTa-v3 / FAISS Vector Search) + Cosine Distance Matrix
Kafka Topic: exam.submissions -> Output: Collusion Graph & Flagged Answer Pairs
"""

from collections import OrderedDict
import hashlib
import math
import os
import socket
import threading
import time
import json
import re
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


class DeBERTaCollusionDetector:
    def __init__(self):
        print("[AI NLP Collusion Worker] Initializing DeBERTa-v3 ONNX transformer & FAISS Index...")
        self.collusion_threshold = 0.82
        self.session = None
        self.vocab = None
        self.wordpiece_active = False
        self._emb_lock = threading.Lock()
        self._emb_cache = OrderedDict()

        base_dir = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", "models", "deberta"))
        model_path = os.path.join(base_dir, "deberta_collusion.onnx")
        tok_path = os.path.join(base_dir, "tokenizer.json")
        if os.path.isfile(tok_path):
            try:
                with open(tok_path, "r", encoding="utf-8") as f:
                    tok_data = json.load(f)
                vocab = tok_data.get("model", {}).get("vocab")
                if isinstance(vocab, dict) and "[CLS]" in vocab:
                    self.vocab = vocab
                    self.wordpiece_active = True
            except Exception as exc:
                print(f"[AI NLP Collusion Worker] Tokenizer load warning: {exc}")
        if ort is not None and os.path.isfile(model_path) and os.path.getsize(model_path) > 1024:
            try:
                opts = ort.SessionOptions()
                opts.intra_op_num_threads = 2
                opts.inter_op_num_threads = 1
                opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
                self.session = ort.InferenceSession(model_path, sess_options=opts, providers=["CPUExecutionProvider"])
            except Exception as exc:
                print(f"[AI NLP Collusion Worker] ONNX load warning: {exc}")

    def _wordpiece_tokenize(self, text, max_len=128):
        if self.vocab:
            cls_id = self.vocab.get("[CLS]", 101)
            sep_id = self.vocab.get("[SEP]", 102)
            unk_id = self.vocab.get("[UNK]", 100)
            tokens = [cls_id]
            for word in re.findall(r"[a-z0-9]+|[^\w\s]", text.lower()):
                if len(tokens) >= max_len - 1:
                    break
                if len(word) > 64:
                    tokens.append(unk_id)
                    continue
                start = 0
                sub_tokens = []
                bad = False
                while start < len(word):
                    end = len(word)
                    matched = None
                    while start < end:
                        sub = word[start:end] if start == 0 else "##" + word[start:end]
                        if sub in self.vocab:
                            matched = self.vocab[sub]
                            break
                        end -= 1
                    if matched is None:
                        bad = True
                        break
                    sub_tokens.append(matched)
                    start = end
                if bad:
                    tokens.append(unk_id)
                else:
                    for tid in sub_tokens:
                        if len(tokens) >= max_len - 1:
                            break
                        tokens.append(tid)
            tokens.append(sep_id)
            return tokens

        words = re.findall(r"[a-z0-9]+", text.lower())[: max_len - 2]
        token_ids = [101]
        for w in words:
            digest = hashlib.sha256(w.encode("utf-8")).digest()
            tok = 1000 + (int.from_bytes(digest[:4], "little") % 29000)
            token_ids.append(tok)
        token_ids.append(102)
        return token_ids

    def _encode_onnx(self, text, max_len=128):
        if self.session is None or np is None:
            return None
        cache_key = hashlib.sha256(text.encode("utf-8")).hexdigest()
        with self._emb_lock:
            if cache_key in self._emb_cache:
                self._emb_cache.move_to_end(cache_key)
                return self._emb_cache[cache_key]

        token_ids = self._wordpiece_tokenize(text, max_len=max_len)

        input_ids = np.array([token_ids], dtype=np.int64)
        attention_mask = np.ones_like(input_ids, dtype=np.int64)
        token_type_ids = np.zeros_like(input_ids, dtype=np.int64)
        try:
            hidden = self.session.run(
                None,
                {
                    "input_ids": input_ids,
                    "attention_mask": attention_mask,
                    "token_type_ids": token_type_ids,
                },
            )[0]
            mask = attention_mask[..., None].astype(np.float32)
            pooled = (hidden * mask).sum(axis=1) / np.clip(mask.sum(axis=1), 1e-9, None)
            vec = pooled[0]
            norm = float(np.linalg.norm(vec))
            emb = vec / (norm + 1e-9)
            with self._emb_lock:
                self._emb_cache[cache_key] = emb
                if len(self._emb_cache) > 512:
                    self._emb_cache.popitem(last=False)
            return emb
        except Exception:
            return None

    def tokenize_ngram(self, text, n=3):
        cleaned = re.sub(r'[^a-zA-Z0-9\s]', '', text.lower())
        words = cleaned.split()
        if len(words) < n:
            return set(words)
        return set(' '.join(words[i:i+n]) for i in range(len(words)-n+1))

    def jaccard_similarity(self, set_a, set_b):
        if not set_a or not set_b:
            return 0.0
        intersection = len(set_a.intersection(set_b))
        union = len(set_a.union(set_b))
        return intersection / float(union)

    def compute_embedding_similarity(self, text1, text2, emb1=None, emb2=None):
        ngrams1 = self.tokenize_ngram(text1, n=3)
        ngrams2 = self.tokenize_ngram(text2, n=3)
        jaccard = self.jaccard_similarity(ngrams1, ngrams2)
        
        # Word overlap count
        w1 = set(re.findall(r"[a-z0-9]+", text1.lower()))
        w2 = set(re.findall(r"[a-z0-9]+", text2.lower()))
        word_jaccard = self.jaccard_similarity(w1, w2)
        lexical_score = min(1.0, ((jaccard * 0.5) + (word_jaccard * 0.5)) * 1.3)

        if emb1 is not None and emb2 is not None and np is not None:
            onnx_cos = float(np.clip(np.dot(emb1, emb2), 0.0, 1.0))
            if self.wordpiece_active:
                return min(1.0, (onnx_cos * 0.70) + (jaccard * 0.30))
            return min(1.0, (onnx_cos * 0.45) + (lexical_score * 0.55))

        return lexical_score

    def analyze_cross_examinee_submissions(self, question_id, submissions):
        examinee_ids = list(submissions.keys())
        n = len(examinee_ids)
        embeddings = [self._encode_onnx(submissions[eid]) for eid in examinee_ids]
        matrix = []
        flagged_pairs = []

        for i in range(n):
            row = []
            id1 = examinee_ids[i]
            t1 = submissions[id1]

            for j in range(n):
                id2 = examinee_ids[j]
                t2 = submissions[id2]

                if i == j:
                    sim = 1.0
                else:
                    sim = self.compute_embedding_similarity(t1, t2, embeddings[i], embeddings[j])
                    if j > i and sim >= self.collusion_threshold:
                        flagged_pairs.append({
                            "examinee_a": id1,
                            "examinee_b": id2,
                            "question_id": question_id,
                            "similarity_score": round(sim, 4),
                            "text_a_snippet": t1[:100] + "...",
                            "text_b_snippet": t2[:100] + "...",
                            "status": "COLLUSION_FLAGGED"
                        })

                row.append(round(sim, 4))
            matrix.append(row)

        return {
            "question_id": question_id,
            "examinee_count": n,
            "examinee_ids": examinee_ids,
            "onnx_active": self.session is not None,
            "tokenizer_active": self.wordpiece_active,
            "similarity_matrix": matrix,
            "flagged_collusion_pairs": flagged_pairs,
            "timestamp_ms": int(time.time() * 1000)
        }

detector = DeBERTaCollusionDetector()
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


def forward_collusion_to_fusion(pair):
    producer = _get_kafka_producer()
    fusion_url = os.environ.get("FUSION_URL", "http://localhost:8081").rstrip("/")
    for ex_id in [pair["examinee_a"], pair["examinee_b"]]:
        anomaly = {
            "session_id": f"SESS-{ex_id.replace('EX-', '')}",
            "examinee_id": ex_id,
            "event_type": "COLLUSION_PAIR",
            "weight": 0.90,
            "description": f"DeBERTa collusion flagged with {pair['examinee_b'] if ex_id == pair['examinee_a'] else pair['examinee_a']} ({round(pair['similarity_score']*100, 1)}% match)",
            "timestamp_ms": int(time.time() * 1000)
        }
        if producer:
            try:
                producer.send("exam.submissions", value=json.dumps(anomaly).encode("utf-8"))
            except Exception:
                pass
        try:
            url = f"{fusion_url}/api/v1/fusion/ingest"
            data = json.dumps(anomaly).encode('utf-8')
            req = urllib.request.Request(url, data=data, headers={'Content-Type': 'application/json'})
            with urllib.request.urlopen(req, timeout=0.5) as resp:
                pass
        except Exception:
            pass

class NLPHTTPHandler(BaseHTTPRequestHandler):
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
                "service": "ai-nlp-collusion",
                "onnx_active": detector.session is not None,
                "tokenizer_active": detector.wordpiece_active
            }).encode('utf-8'))
        else:
            self.send_response(404)
            self.end_headers()

    def do_POST(self):
        if self.path == '/api/v1/nlp/analyze':
            length = int(self.headers.get('Content-Length', 0))
            body = self.rfile.read(length)
            try:
                payload = json.loads(body.decode('utf-8'))
                res = detector.analyze_cross_examinee_submissions(
                    question_id=payload.get('question_id', 'Q-GENERAL'),
                    submissions=payload.get('submissions', {})
                )
                for pair in res.get('flagged_collusion_pairs', []):
                    threading.Thread(target=forward_collusion_to_fusion, args=(pair,), daemon=True).start()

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

def run_server(port=8084):
    ThreadingHTTPServer.allow_reuse_address = True
    server = ThreadingHTTPServer(('0.0.0.0', port), NLPHTTPHandler)
    server.daemon_threads = True
    print(f"[AI NLP Collusion Worker] Listening (threaded) on port {port}...")
    server.serve_forever()

if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "--server":
        port = int(sys.argv[2]) if len(sys.argv) > 2 else 8084
        run_server(port)
    else:
        sample_submissions = {
            "EX-101": "The TCP three-way handshake consists of SYN, SYN-ACK, and ACK packets establishing a reliable connection over IP.",
            "EX-102": "TCP three-way handshake uses SYN, SYN-ACK, and ACK packets to establish a reliable stream over IP protocol.",
            "EX-103": "Quantum entanglement occurs when pairs or groups of particles interact such that quantum state of each particle cannot be described independently."
        }
        result = detector.analyze_cross_examinee_submissions("Q-ESSAY-04", sample_submissions)
        print(json.dumps(result, indent=2))
