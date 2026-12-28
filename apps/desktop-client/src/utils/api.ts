/**
 * ProctorGuard Desktop Client API Client
 * All authenticated traffic routes through the API Gateway (:8080)
 */

import { AuthenticatedUser, EvidenceBundle, ExamDefinition } from '../types/proctor';

export const GATEWAY_URL = 'http://localhost:8080';
const TOKEN_STORAGE_KEY = 'proctorguard_candidate_jwt';

let inMemoryToken: string | null = null;

export function setAuthToken(token: string | null): void {
  inMemoryToken = token;
  try {
    if (token) {
      localStorage.setItem(TOKEN_STORAGE_KEY, token);
    } else {
      localStorage.removeItem(TOKEN_STORAGE_KEY);
    }
  } catch {
    // Ignore storage failure
  }
}

export function getAuthToken(): string | null {
  if (inMemoryToken) return inMemoryToken;
  try {
    inMemoryToken = localStorage.getItem(TOKEN_STORAGE_KEY);
    return inMemoryToken;
  } catch {
    return null;
  }
}

function authHeaders(extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...extra,
  };
  const tok = getAuthToken();
  if (tok) {
    headers['Authorization'] = `Bearer ${tok}`;
  }
  return headers;
}

export async function loginCandidate(
  identifier: string,
  password: string
): Promise<{ ok: boolean; user?: AuthenticatedUser; token?: string; livekitToken?: string; error?: string }> {
  try {
    const res = await fetch(`${GATEWAY_URL}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier, password }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return { ok: false, error: data.error || `Login failed (HTTP ${res.status})` };
    }
    if (data.user?.role && data.user.role !== 'EXAMINEE') {
      return { ok: false, error: 'Please sign in with an Examinee account (Proctor accounts use the Examiner Portal).' };
    }
    setAuthToken(data.token);
    return { ok: true, user: data.user, token: data.token, livekitToken: data.livekit_token };
  } catch {
    return { ok: false, error: 'API Gateway (:8080) is unreachable. Ensure the ProctorGuard backend is running.' };
  }
}

export async function registerCandidate(
  name: string,
  email: string,
  password: string
): Promise<{ ok: boolean; user?: AuthenticatedUser; token?: string; error?: string }> {
  try {
    const res = await fetch(`${GATEWAY_URL}/api/v1/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, email, password }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return { ok: false, error: data.error || `Registration failed (HTTP ${res.status})` };
    }
    setAuthToken(data.token);
    return { ok: true, user: data.user, token: data.token };
  } catch {
    return { ok: false, error: 'API Gateway (:8080) is unreachable.' };
  }
}

export async function fetchAvailableExams(): Promise<ExamDefinition[]> {
  try {
    const res = await fetch(`${GATEWAY_URL}/api/v1/exams`, {
      headers: authHeaders(),
    });
    if (!res.ok) return [];
    const data = await res.json();
    return data.exams || [];
  } catch {
    return [];
  }
}

export async function enrollBiometricsBackend(params: {
  faceEmbedding: number[];
  pitchHz: number;
  dwellMs: number;
  flightMs: number;
}): Promise<boolean> {
  try {
    const res = await fetch(`${GATEWAY_URL}/api/v1/biometrics/enroll`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        face_embedding: params.faceEmbedding,
        pitch_hz: params.pitchHz,
        dwell_ms: params.dwellMs,
        flight_ms: params.flightMs,
      }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export interface VerifySessionParams {
  sessionId: string;
  examineeId: string;
  examineeName?: string;
  course?: string;
  examId?: string;
  deviceToken: string;
  isVm: boolean;
}

export interface VerifySessionResult {
  status: string;
  livekitToken?: string;
  kafkaStreamId?: string;
  maxDurationMs?: number;
  sessionJwt?: string;
  error?: string;
}

export async function verifySessionWithGateway(params: VerifySessionParams): Promise<VerifySessionResult> {
  try {
    const res = await fetch(`${GATEWAY_URL}/api/v1/session/verify`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        session_id: params.sessionId,
        examinee_id: params.examineeId,
        examinee_name: params.examineeName,
        course: params.course,
        exam_id: params.examId,
        device_token: params.deviceToken,
        is_vm: params.isVm,
      }),
    });

    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      return { status: 'DENIED', error: errData.error || `HTTP ${res.status}` };
    }

    const data = await res.json();
    return {
      status: data.status,
      livekitToken: data.livekit_token,
      kafkaStreamId: data.kafka_stream_id,
      maxDurationMs: data.max_duration_ms,
      sessionJwt: data.session_jwt,
    };
  } catch {
    return { status: 'UNREACHABLE', error: 'API Gateway unreachable' };
  }
}

export interface TelemetryEventPayload {
  sessionId: string;
  examineeId: string;
  examineeName?: string;
  course?: string;
  eventType: string;
  severity: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
  description: string;
  metrics?: Record<string, unknown>;
  timestampMs?: number;
}

export async function postTelemetryEvent(payload: TelemetryEventPayload): Promise<boolean> {
  try {
    const res = await fetch(`${GATEWAY_URL}/api/v1/telemetry/event`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        session_id: payload.sessionId,
        examinee_id: payload.examineeId,
        examinee_name: payload.examineeName,
        course: payload.course,
        event_type: payload.eventType,
        severity: payload.severity,
        description: payload.description,
        metrics: payload.metrics,
        timestamp_ms: payload.timestampMs || Date.now(),
      }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export interface KeystrokePayload {
  sessionId: string;
  examineeId: string;
  averageDwellMs: number;
  averageFlightMs: number;
  baselineDwellMs?: number;
  baselineFlightMs?: number;
}

export async function postKeystrokeTelemetry(payload: KeystrokePayload): Promise<boolean> {
  try {
    const res = await fetch(`${GATEWAY_URL}/api/v1/telemetry/keystroke`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        session_id: payload.sessionId,
        examinee_id: payload.examineeId,
        average_dwell_ms: payload.averageDwellMs,
        average_flight_ms: payload.averageFlightMs,
        baseline_dwell_ms: payload.baselineDwellMs,
        baseline_flight_ms: payload.baselineFlightMs,
        timestamp_ms: Date.now(),
      }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function fetchExamDraft(sessionId: string): Promise<Record<string, string>> {
  try {
    const res = await fetch(`${GATEWAY_URL}/api/v1/exam/draft?session_id=${encodeURIComponent(sessionId)}`, {
      headers: authHeaders(),
    });
    if (!res.ok) return {};
    const data = await res.json();
    return data.answers || {};
  } catch {
    return {};
  }
}

export async function saveExamDraft(params: {
  sessionId: string;
  examId: string;
  answers: Record<string, string>;
}): Promise<boolean> {
  try {
    const res = await fetch(`${GATEWAY_URL}/api/v1/exam/draft`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        session_id: params.sessionId,
        exam_id: params.examId,
        answers: params.answers,
      }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function submitExamAnswers(params: {
  sessionId: string;
  examId: string;
  answers: Record<string, string>;
}): Promise<{ ok: boolean; submissionId?: string; peerCount?: number }> {
  try {
    const res = await fetch(`${GATEWAY_URL}/api/v1/exam/submit`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        session_id: params.sessionId,
        exam_id: params.examId,
        answers: params.answers,
      }),
    });
    if (!res.ok) return { ok: false };
    const data = await res.json();
    return { ok: true, submissionId: data.submission_id, peerCount: data.peer_count };
  } catch {
    return { ok: false };
  }
}

export interface FusionIntervention {
  action: 'WARN' | 'PAUSE' | 'TERMINATE';
  reason: string;
  examiner_id: string;
  timestamp_ms: number;
}

export interface FusionStateSummary {
  session_id: string;
  examinee_id: string;
  examinee_name: string;
  risk_score: number;
  threat_status: 'CLEAR' | 'SUSPICIOUS' | 'CRITICAL';
  events: Array<{ event_type: string; weight: number; description?: string; timestamp_ms: number }>;
  interventions?: FusionIntervention[];
}

export function subscribeFusionSSE(onUpdate: (state: FusionStateSummary) => void): () => void {
  const tok = getAuthToken();
  if (!tok) return () => {};
  try {
    const url = `${GATEWAY_URL}/api/v1/fusion/stream?token=${encodeURIComponent(tok)}`;
    const eventSource = new EventSource(url);
    eventSource.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data);
        if (data && data.session_id) {
          onUpdate(data);
        }
      } catch {
        // Ignore heartbeat parse error
      }
    };
    return () => {
      eventSource.close();
    };
  } catch {
    return () => {};
  }
}

export async function fetchEvidenceBundleFromBackend(sessionId: string): Promise<EvidenceBundle | null> {
  try {
    const res = await fetch(`${GATEWAY_URL}/api/v1/fusion/evidence?session_id=${encodeURIComponent(sessionId)}`, {
      headers: authHeaders(),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const rawEvents = data.events || [];
    const examineeId = data.examinee_id || '';
    const examineeName = data.examinee_name || `Examinee ${examineeId}`;

    return {
      sessionID: data.session_id || sessionId,
      examineeId,
      examineeName,
      examName: 'Examination Audit Bundle',
      date: new Date(data.generated_at_ms || Date.now()).toLocaleDateString(),
      totalViolations: rawEvents.length,
      overallThreatLevel: (data.threat_status as 'CLEAR' | 'SUSPICIOUS' | 'CRITICAL') || 'CLEAR',
      sha256AuditHash: data.integrity_hash_sha256 || '',
      downloadUrl: '#',
      events: rawEvents.map((e: any, idx: number) => ({
        id: `EVT-${idx}`,
        examineeId,
        examineeName,
        timestampMs: e.timestamp_ms || Date.now(),
        formattedTime: new Date(e.timestamp_ms || Date.now()).toLocaleTimeString(),
        type: e.event_type || 'GAZE_STRAY',
        severity: e.weight >= 0.7 ? 'CRITICAL' : e.weight >= 0.4 ? 'HIGH' : 'MEDIUM',
        description: e.description || `Anomaly event ${e.event_type}`,
        metrics: {},
      })),
      gazeHeatmapData: [],
      audioSpectrumData: [],
      keystrokeGraphPoints: [],
      debertaMatches: [],
    };
  } catch {
    return null;
  }
}

export interface VisionCheckResult {
  face_count: number;
  onnx_active: boolean;
  extracted_embedding: number[] | null;
  reauth_similarity: number;
  reauth_passed: boolean;
  gaze_target: string;
  gaze_vector?: { yaw: number; pitch: number };
  eye_open?: boolean;
}

export async function postVisionFrame(params: {
  examineeId: string;
  frameId: number;
  enrolledEmbedding: number[];
  gazeVector?: { yaw?: number; pitch?: number; auto_estimate?: boolean };
  imageB64?: string;
}): Promise<VisionCheckResult | null> {
  try {
    const res = await fetch(`${GATEWAY_URL}/api/v1/ai/vision/process`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        examinee_id: params.examineeId,
        frame_id: params.frameId,
        enrolled_face_embedding: params.enrolledEmbedding,
        gaze_vector: params.gazeVector || { auto_estimate: true },
        image_b64: params.imageB64,
      }),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

export interface AudioCheckResult {
  speech_detected: boolean;
  vad_probability: number | null;
  onnx_active: boolean;
  is_whispering: boolean;
  second_speaker_detected: boolean;
  estimated_pitch_hz: number;
}

export async function postAudioChunk(params: {
  examineeId: string;
  chunkId: number;
  fftSpectrum: number[];
  enrolledPitchHz: number;
  audioSamples?: number[];
  sampleRate?: number;
}): Promise<AudioCheckResult | null> {
  try {
    const res = await fetch(`${GATEWAY_URL}/api/v1/ai/audio/process`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        examinee_id: params.examineeId,
        chunk_id: params.chunkId,
        audio_fft_spectrum: params.fftSpectrum,
        enrolled_pitch_freq: params.enrolledPitchHz,
        audio_samples: params.audioSamples,
        sample_rate: params.sampleRate,
      }),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

export async function submitGrievanceAppeal(params: {
  sessionId: string;
  examineeId: string;
  examineeName: string;
  appealText: string;
  auditHashSha256: string;
}): Promise<{ referenceId: string; synced: boolean }> {
  const fallbackRef = `GRV-${params.examineeId.replace('EX-', '')}-${Date.now() % 10000}`;
  try {
    const res = await fetch(`${GATEWAY_URL}/api/v1/appeals`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        session_id: params.sessionId,
        examinee_id: params.examineeId,
        examinee_name: params.examineeName,
        appeal_text: params.appealText,
        audit_hash_sha256: params.auditHashSha256,
      }),
    });
    if (!res.ok) {
      return { referenceId: fallbackRef, synced: false };
    }
    const data = await res.json();
    return {
      referenceId: data?.appeal?.reference_id || fallbackRef,
      synced: true,
    };
  } catch {
    return { referenceId: fallbackRef, synced: false };
  }
}
