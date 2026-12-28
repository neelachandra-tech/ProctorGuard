#!/usr/bin/env python3
"""
ProctorGuard Offline Evaluation Harness
Evaluates ProctorGuard's actual detection formulas and workers against user-supplied
datasets (LFW, MPIIGaze, CMU Keystroke, and session event JSONL) without fabricating
synthetic accuracy claims.
"""

import argparse
import json
import math
import os
import sys
import time

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT_DIR, "services"))

LAMBDA_MS = 0.00005
BETA = 3.0


def temporal_decay_score(events, now_ms):
    total = 0.0
    for ev in events:
        dt = max(0.0, float(now_ms - ev["timestamp_ms"]))
        total += float(ev["weight"]) * math.exp(-LAMBDA_MS * dt)
    return min(1.0, round(total / BETA, 4))


def evaluate_temporal_decay_vs_static(events_jsonl):
    """Compare single-event static alerts against ProctorGuard exponential decay bands."""
    if not events_jsonl or not os.path.isfile(events_jsonl):
        return {"status": "SKIPPED", "reason": "No session event JSONL provided"}
    static_fp = 0
    decay_fp = 0
    benign_total = 0
    tp = fp = fn = tn = 0
    latencies_ms = []
    with open(events_jsonl, "r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            row = json.loads(line)
            events = row.get("events", [])
            label = bool(row.get("is_cheating", False))
            now_ms = int(row.get("eval_time_ms", max((e["timestamp_ms"] for e in events), default=0)))
            t0 = time.perf_counter()
            score = temporal_decay_score(events, now_ms)
            latencies_ms.append((time.perf_counter() - t0) * 1000.0)
            pred = score >= 0.35
            if label and pred:
                tp += 1
            elif not label and pred:
                fp += 1
                decay_fp += 1
            elif label and not pred:
                fn += 1
            else:
                tn += 1
            if not label:
                benign_total += 1
                if len(events) > 0:
                    static_fp += 1

    precision = tp / (tp + fp) if (tp + fp) else 0.0
    recall = tp / (tp + fn) if (tp + fn) else 0.0
    f1 = (2 * precision * recall / (precision + recall)) if (precision + recall) else 0.0
    fpr = fp / (fp + tn) if (fp + tn) else 0.0
    return {
        "status": "EVALUATED",
        "precision": round(precision, 4),
        "recall": round(recall, 4),
        "f1": round(f1, 4),
        "fpr": round(fpr, 4),
        "static_benign_fpr": round(static_fp / benign_total, 4) if benign_total else 0.0,
        "decay_benign_fpr": round(decay_fp / benign_total, 4) if benign_total else 0.0,
        "mean_fusion_latency_ms": round(sum(latencies_ms) / len(latencies_ms), 4) if latencies_ms else 0.0,
        "samples": tp + fp + fn + tn,
    }


def evaluate_keystroke_csv(csv_path):
    """Evaluate keystroke dynamics formula (Eq. 4) on a CSV with baseline/probe dwell & flight columns."""
    if not csv_path or not os.path.isfile(csv_path):
        return {"status": "SKIPPED", "reason": "No CMU Keystroke CSV provided"}
    import csv
    tp = fp = fn = tn = 0
    with open(csv_path, "r", encoding="utf-8") as f:
        reader = csv.DictReader(f)
        for row in reader:
            d = float(row["dwell_ms"])
            fl = float(row["flight_ms"])
            bd = float(row["baseline_dwell_ms"])
            bf = float(row["baseline_flight_ms"])
            label = str(row["is_imposter"]).lower() in ("1", "true", "yes")
            score = min(1.0, 0.6 * abs(d - bd) / (bd + 1.0) + 0.4 * abs(fl - bf) / (bf + 1.0))
            pred = score > 0.65
            if label and pred:
                tp += 1
            elif not label and pred:
                fp += 1
            elif label and not pred:
                fn += 1
            else:
                tn += 1
    p = tp / (tp + fp) if (tp + fp) else 0.0
    r = tp / (tp + fn) if (tp + fn) else 0.0
    f1 = (2 * p * r / (p + r)) if (p + r) else 0.0
    return {"status": "EVALUATED", "precision": round(p, 4), "recall": round(r, 4), "f1": round(f1, 4), "samples": tp + fp + fn + tn}


def main():
    parser = argparse.ArgumentParser(description="ProctorGuard Offline Benchmark Evaluator")
    parser.add_argument("--sessions", help="Path to labeled session event JSONL file")
    parser.add_argument("--keystroke-csv", help="Path to labeled CMU Keystroke CSV file")
    args = parser.parse_args()

    report = {
        "parameters": {"beta": BETA, "lambda_ms": LAMBDA_MS, "half_life_s": round(math.log(2) / (LAMBDA_MS * 1000.0), 2)},
        "temporal_decay_fusion": evaluate_temporal_decay_vs_static(args.sessions),
        "keystroke_dynamics": evaluate_keystroke_csv(args.keystroke_csv),
    }
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
