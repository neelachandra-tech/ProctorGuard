/**
 * ProctorGuard Examiner Portal API Client
 * Connects exclusively to authenticated API Gateway (:8080)
 */

import { EvidenceBundle } from '../types/proctor';

export const GATEWAY_URL = 'http://localhost:8080';
const PROCTOR_TOKEN_KEY = 'proctorguard_proctor_jwt';

let inMemoryToken: string | null = null;

export function setProctorToken(token: string | null): void {
  inMemoryToken = token;
  try {
    if (token) {
      localStorage.setItem(PROCTOR_TOKEN_KEY, token);
    } else {
      localStorage.removeItem(PROCTOR_TOKEN_KEY);
    }
  } catch {
    // Ignore storage error
  }
}

export function getProctorToken(): string | null {
  if (inMemoryToken) return inMemoryToken;
  try {
    inMemoryToken = localStorage.getItem(PROCTOR_TOKEN_KEY);
    return inMemoryToken;
  } catch {
    return null;
  }
}

function authHeaders(): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const tok = getProctorToken();
  if (tok) headers['Authorization'] = `Bearer ${tok}`;
  return headers;
}

export interface ProctorUser {
  id: string;
  name: string;
  email: string;
  role: 'PROCTOR' | 'EXAMINEE';
}

export async function loginProctor(
  identifier: string,
  password: string
): Promise<{ ok: boolean; user?: ProctorUser; token?: string; livekitToken?: string; error?: string }> {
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
    if (data.user?.role !== 'PROCTOR') {
      return { ok: false, error: 'Access denied: Proctor role required for Examiner Portal.' };
    }
    setProctorToken(data.token);
    return { ok: true, user: data.user, token: data.token, livekitToken: data.livekit_token };
  } catch {
    return { ok: false, error: 'API Gateway (:8080) is unreachable.' };
  }
}

export interface BackendAnomalyState {
  session_id: string;
  examinee_id: string;
  examinee_name: string;
  course: string;
  risk_score: number;
  threat_status: 'CLEAR' | 'SUSPICIOUS' | 'CRITICAL';
  last_update_ms: number;
  events: Array<{
    event_type: string;
    weight: number;
    description?: string;
    timestamp_ms: number;
  }>;
  interventions: Array<{
    action: string;
    reason: string;
    examiner_id: string;
    timestamp_ms: number;
  }>;
}

export async function fetchFusionStates(): Promise<{ ok: boolean; states: BackendAnomalyState[] }> {
  try {
    const res = await fetch(`${GATEWAY_URL}/api/v1/fusion/states`, {
      method: 'GET',
      headers: authHeaders(),
    });
    if (!res.ok) return { ok: false, states: [] };
    const data = await res.json();
    return { ok: true, states: data.states || [] };
  } catch {
    return { ok: false, states: [] };
  }
}

function deriveVisualsFromBackendEvents(events: any[], examineeName: string, examineeId: string) {
  const gazeEvents = events.filter((e) => e.event_type === 'GAZE_STRAY');
  const audioEvents = events.filter((e) => e.event_type === 'AUDIO_WHISPER' || e.event_type === 'SECOND_SPEAKER');
  const keyEvents = events.filter((e) => e.event_type === 'KEY_ANOMALY' || e.event_type === 'KEYBOARD_ANOMALY');

  const gazeHeatmapData = [
    { x: 50, y: 50, count: Math.max(10, 40 - gazeEvents.length * 6) },
    ...(gazeEvents.length > 0
      ? gazeEvents.slice(0, 4).map((_: any, i: number) => ({
          x: i % 2 === 0 ? 82 : 24,
          y: i % 2 === 0 ? 22 : 78,
          count: 14 + i * 5,
        }))
      : []),
  ];

  const hasWhisper = audioEvents.some((e) => e.event_type === 'AUDIO_WHISPER');
  const hasSecond = audioEvents.some((e) => e.event_type === 'SECOND_SPEAKER');
  const audioSpectrumData = [
    { freqHz: 125, dB: hasWhisper ? -18 : -32 },
    { freqHz: 250, dB: hasWhisper ? -10 : -26 },
    { freqHz: 500, dB: hasSecond ? -4 : hasWhisper ? -14 : -24 },
    { freqHz: 1000, dB: hasSecond ? -8 : -30 },
    { freqHz: 2000, dB: -34 },
  ];

  const keystrokeGraphPoints = [
    { time: 1, dwellMs: 108, flightMs: 134, isAnomaly: false },
    { time: 2, dwellMs: 112, flightMs: 139, isAnomaly: false },
    {
      time: 3,
      dwellMs: keyEvents.length > 0 ? 215 : 106,
      flightMs: keyEvents.length > 0 ? 260 : 131,
      isAnomaly: keyEvents.length > 0,
    },
    { time: 4, dwellMs: 110, flightMs: 136, isAnomaly: false },
  ];

  const collusionEvents = events.filter(
    (e) => e.event_type === 'COLLUSION_PAIR' || (typeof e.description === 'string' && e.description.includes('collusion'))
  );
  const debertaMatches = collusionEvents.slice(0, 1).map((e) => ({
    examineeAId: examineeId,
    examineeAName: examineeName,
    examineeBId: 'PEER-FLAGGED',
    examineeBName: 'Matched Candidate',
    questionId: 'Q-ESSAY',
    questionTitle: 'Collusion Vector Alert',
    similarityScore: 0.92,
    snippetA: e.description,
    snippetB: 'Cross-examinee semantic similarity exceeded 0.82 threshold.',
    isCollusionFlagged: true,
  }));

  return { gazeHeatmapData, audioSpectrumData, keystrokeGraphPoints, debertaMatches };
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
    const visuals = deriveVisualsFromBackendEvents(rawEvents, examineeName, examineeId);

    return {
      sessionID: data.session_id || sessionId,
      examineeId,
      examineeName,
      examName: 'Live Proctored Examination',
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
      gazeHeatmapData: visuals.gazeHeatmapData,
      audioSpectrumData: visuals.audioSpectrumData,
      keystrokeGraphPoints: visuals.keystrokeGraphPoints,
      debertaMatches: visuals.debertaMatches,
    };
  } catch {
    return null;
  }
}

export async function submitIntervention(
  sessionId: string,
  action: 'WARN' | 'PAUSE' | 'TERMINATE',
  reason: string,
  examinerId: string = 'PR-809'
): Promise<boolean> {
  try {
    const res = await fetch(`${GATEWAY_URL}/api/v1/fusion/intervene`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        session_id: sessionId,
        action,
        reason,
        examiner_id: examinerId,
      }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export function subscribeFusionSSE(onUpdate: (state: BackendAnomalyState) => void): () => void {
  const tok = getProctorToken();
  if (!tok) return () => {};
  try {
    const eventSource = new EventSource(`${GATEWAY_URL}/api/v1/fusion/stream?token=${encodeURIComponent(tok)}`);
    eventSource.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data);
        if (data && data.session_id) {
          onUpdate(data);
        }
      } catch {
        // ignore heartbeat parse error
      }
    };
    return () => {
      eventSource.close();
    };
  } catch {
    return () => {};
  }
}

export interface NlpCollusionPair {
  examinee_a: string;
  examinee_b: string;
  question_id: string;
  similarity_score: number;
  text_a_snippet: string;
  text_b_snippet: string;
  status: string;
}

export async function analyzeCollusionWithNLP(
  questionId: string,
  submissions: Record<string, string>
): Promise<{ onnx_active: boolean; tokenizer_active?: boolean; flagged_collusion_pairs: NlpCollusionPair[] } | null> {
  try {
    const res = await fetch(`${GATEWAY_URL}/api/v1/ai/nlp/analyze`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ question_id: questionId, submissions }),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

export interface ExamItem {
  id: string;
  course: string;
  title: string;
  duration_sec: number;
  questions: Array<{ id: string; title: string; type: string; prompt: string; options?: string[] }>;
}

export async function fetchExams(): Promise<ExamItem[]> {
  try {
    const res = await fetch(`${GATEWAY_URL}/api/v1/exams`, { headers: authHeaders() });
    if (!res.ok) return [];
    const data = await res.json();
    return data.exams || [];
  } catch {
    return [];
  }
}

export async function createExam(exam: {
  course: string;
  title: string;
  duration_sec: number;
  questions: Array<{ id: string; title: string; type: 'MULTIPLE_CHOICE' | 'SHORT_ANSWER' | 'ESSAY'; prompt: string; options?: string[] }>;
}): Promise<ExamItem | null> {
  try {
    const res = await fetch(`${GATEWAY_URL}/api/v1/exams`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify(exam),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

export async function fetchExamSubmissions(): Promise<{ combined_texts: Record<string, string>; total: number }> {
  try {
    const res = await fetch(`${GATEWAY_URL}/api/v1/exam/submissions`, { headers: authHeaders() });
    if (!res.ok) return { combined_texts: {}, total: 0 };
    const data = await res.json();
    return { combined_texts: data.combined_texts || {}, total: data.total || 0 };
  } catch {
    return { combined_texts: {}, total: 0 };
  }
}

export interface GrievanceAppealItem {
  reference_id: string;
  session_id: string;
  examinee_id: string;
  examinee_name?: string;
  appeal_text: string;
  audit_hash_sha256?: string;
  status?: 'SUBMITTED' | 'APPROVED' | 'DISMISSED';
  submitted_at_ms: number;
}

export async function fetchAppeals(): Promise<GrievanceAppealItem[]> {
  try {
    const res = await fetch(`${GATEWAY_URL}/api/v1/appeals`, { headers: authHeaders() });
    if (!res.ok) return [];
    const data = await res.json();
    return data.appeals || [];
  } catch {
    return [];
  }
}

export async function resolveAppeal(
  referenceId: string,
  status: 'APPROVED' | 'DISMISSED'
): Promise<GrievanceAppealItem | null> {
  try {
    const res = await fetch(`${GATEWAY_URL}/api/v1/appeals/resolve`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ reference_id: referenceId, status }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data.appeal || null;
  } catch {
    return null;
  }
}

export async function fetchLiveKitTokenForRoom(room: string): Promise<string | undefined> {
  try {
    const res = await fetch(`${GATEWAY_URL}/api/v1/livekit/token?room=${encodeURIComponent(room)}`, {
      headers: authHeaders(),
    });
    if (!res.ok) return undefined;
    const data = await res.json();
    return data.livekit_token;
  } catch {
    return undefined;
  }
}
