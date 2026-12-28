import React, { useState, useEffect, useRef } from 'react';
import {
  ShieldCheck,
  Eye,
  Mic,
  Keyboard,
  AlertTriangle,
  Save,
  Clock,
  Lock,
  CheckCircle2,
  Send,
} from 'lucide-react';
import { ExamDefinition, ExamineeProfile, ExamQuestion, ThreatLevel, ViolationEvent } from '../types/proctor';
import { computeGazeDirection, evaluateKeystrokeDynamics } from '../utils/biometrics';
import {
  fetchExamDraft,
  FusionIntervention,
  postAudioChunk,
  postKeystrokeTelemetry,
  postVisionFrame,
  saveExamDraft,
  submitExamAnswers,
  subscribeFusionSSE,
} from '../utils/api';

interface ExamineeConsoleProps {
  profile: ExamineeProfile;
  exam: ExamDefinition;
  livekitToken?: string;
  onViolationTriggered: (evt: ViolationEvent) => void;
  onExamSubmitted: (submissionId?: string) => void;
}

export const ExamineeConsole: React.FC<ExamineeConsoleProps> = ({
  profile,
  exam,
  livekitToken,
  onViolationTriggered,
  onExamSubmitted,
}) => {
  // Real blank questions loaded from backend exam catalog
  const [questions, setQuestions] = useState<ExamQuestion[]>(() =>
    exam.questions.map((q) => ({ ...q, userAnswer: '' }))
  );
  const [activeQIndex, setActiveQIndex] = useState(0);

  // Live Telemetry State
  const [gazeYaw, setGazeYaw] = useState(0.0);
  const [gazePitch, setGazePitch] = useState(0.0);
  const [reauthSimilarity, setReauthSimilarity] = useState(1.0);
  const [audioLevel, setAudioLevel] = useState(0);
  const [isWhispering, setIsWhispering] = useState(false);
  const [isSecondSpeaker, setIsSecondSpeaker] = useState(false);
  const [keystrokeAnomalyScore, setKeystrokeAnomalyScore] = useState(0.0);

  const [threatLevel, setThreatLevel] = useState<ThreatLevel>('CLEAR');
  const [timerSec, setTimerSec] = useState(exam.duration_sec || 3600);
  const [lastAutoSave, setLastAutoSave] = useState('Not yet edited');
  const [activeIntervention, setActiveIntervention] = useState<FusionIntervention | null>(null);
  const [submitting, setSubmitting] = useState(false);

  // Live Hardware Video & Real Eye Blink State
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [webcamActive, setWebcamActive] = useState(false);
  const [livekitConnected, setLivekitConnected] = useState(false);
  const [blinkCount, setBlinkCount] = useState(0);
  const [eyeState, setEyeState] = useState<'OPEN' | 'BLINK'>('OPEN');

  // Keystroke dynamics tracking (zero per-keystroke React state allocations)
  const keyTimesRef = useRef<Record<string, number>>({});
  const lastKeyUpRef = useRef<number | null>(null);
  const typingDwellRef = useRef<number[]>([]);
  const typingFlightRef = useRef<number[]>([]);
  const dirtyDraftRef = useRef<boolean>(false);
  const questionsRef = useRef<ExamQuestion[]>(questions);
  questionsRef.current = questions;

  // Dynamic LiveKit WebRTC Publisher (lazy-loaded only when LiveKit token is present)
  useEffect(() => {
    if (!livekitToken) return;
    let active = true;
    let roomInstance: { disconnect: () => Promise<void> } | null = null;

    import('livekit-client')
      .then(({ Room }) => {
        if (!active) return;
        const room = new Room();
        roomInstance = room;
        return room.connect('ws://localhost:7880', livekitToken).then(async () => {
          if (!active) return;
          setLivekitConnected(true);
          await room.localParticipant.setCameraEnabled(true).catch(() => {});
          await room.localParticipant.setMicrophoneEnabled(true).catch(() => {});
        });
      })
      .catch(() => {
        if (active) setLivekitConnected(false);
      });

    return () => {
      active = false;
      roomInstance?.disconnect().catch(() => {});
    };
  }, [livekitToken]);

  // Restore saved draft answers if candidate refreshed mid-exam
  useEffect(() => {
    let active = true;
    const sessionId = `SESS-${profile.id.replace('EX-', '')}`;
    fetchExamDraft(sessionId).then((draft) => {
      if (!active || Object.keys(draft).length === 0) return;
      setQuestions((prev) =>
        prev.map((q) => {
          const restored = draft[q.id];
          if (!restored) return q;
          return { ...q, userAnswer: restored, wordCount: restored.trim() ? restored.trim().split(/\s+/).length : 0 };
        })
      );
      setLastAutoSave('Draft restored');
    });
    return () => {
      active = false;
    };
  }, [profile.id, exam.id]);

  // Debounced Answer Auto-Save Checkpointer every 15s when edited
  useEffect(() => {
    const saveTimer = setInterval(() => {
      if (!dirtyDraftRef.current) return;
      dirtyDraftRef.current = false;
      const answersMap: Record<string, string> = {};
      for (const q of questionsRef.current) {
        answersMap[q.id] = q.userAnswer || '';
      }
      saveExamDraft({
        sessionId: `SESS-${profile.id.replace('EX-', '')}`,
        examId: exam.id,
        answers: answersMap,
      });
    }, 15000);
    return () => clearInterval(saveTimer);
  }, [profile.id, exam.id]);

  // Continuous Hardware Video & Audio Capture Loop
  useEffect(() => {
    let stream: MediaStream | null = null;
    let audioCtx: AudioContext | null = null;
    let analyser: AnalyserNode | null = null;

    navigator.mediaDevices
      ?.getUserMedia({
        video: { width: { ideal: 640 }, height: { ideal: 480 } },
        audio: true,
      })
      .then((s) => {
        stream = s;
        if (videoRef.current) {
          videoRef.current.srcObject = s;
          videoRef.current.play().catch(() => {});
        }
        setWebcamActive(true);
        if (s.getAudioTracks().length > 0) {
          const Ctx = window.AudioContext || (window as any).webkitAudioContext;
          if (Ctx) {
            try {
              audioCtx = new Ctx({ sampleRate: 16000 });
            } catch {
              audioCtx = new Ctx();
            }
            const src = audioCtx.createMediaStreamSource(s);
            analyser = audioCtx.createAnalyser();
            analyser.fftSize = 1024;
            src.connect(analyser);
          }
        }
      })
      .catch(() => {
        setWebcamActive(false);
      });

    const timerInterval = setInterval(() => {
      setTimerSec((prev) => (prev > 0 ? prev - 1 : 0));
    }, 1000);

    let frameCounter = 1;
    let chunkCounter = 1;
    const telemetryInterval = setInterval(() => {
      const video = videoRef.current;
      if (video && video.readyState >= 2) {
        const canvas = document.createElement('canvas');
        canvas.width = 320;
        canvas.height = 240;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(video, 0, 0, 320, 240);
          const imageB64 = canvas.toDataURL('image/jpeg', 0.7);
          postVisionFrame({
            examineeId: profile.id,
            frameId: frameCounter++,
            enrolledEmbedding: profile.face.embeddingVector512,
            gazeVector: { auto_estimate: true },
            imageB64,
          }).then((res) => {
            if (!res) return;
            setReauthSimilarity(res.reauth_similarity);
            if (res.gaze_vector) {
              setGazeYaw(res.gaze_vector.yaw);
              setGazePitch(res.gaze_vector.pitch);
            }
            if (res.eye_open === false) {
              setEyeState('BLINK');
              setBlinkCount((prev) => prev + 1);
            } else {
              setEyeState('OPEN');
            }
            if (!res.reauth_passed) {
              setThreatLevel('CRITICAL');
              onViolationTriggered({
                id: `EVT-${Date.now()}`,
                examineeId: profile.id,
                examineeName: profile.name,
                timestampMs: Date.now(),
                formattedTime: new Date().toLocaleTimeString(),
                type:
                  res.face_count === 0
                    ? 'FACE_MISSING'
                    : res.face_count > 1
                      ? 'MULTIPLE_FACES'
                      : 'FACE_MISMATCH',
                severity: 'CRITICAL',
                description:
                  res.face_count !== 1
                    ? `Headcount anomaly (${res.face_count} face(s) detected in camera frame).`
                    : `Facial re-authentication similarity dropped to ${(res.reauth_similarity * 100).toFixed(1)}%.`,
                metrics: {},
              });
            }
          });
        }
      }

      if (analyser) {
        const bins = new Uint8Array(analyser.frequencyBinCount);
        analyser.getByteFrequencyData(bins);
        const normalized = Array.from(bins.slice(0, 64), (v) => Number((v / 255).toFixed(3)));
        const pcm = new Float32Array(analyser.fftSize);
        analyser.getFloatTimeDomainData(pcm);
        const avgDb = Math.round((normalized.reduce((a, b) => a + b, 0) / (normalized.length || 1)) * 100);
        setAudioLevel(avgDb);

        postAudioChunk({
          examineeId: profile.id,
          chunkId: chunkCounter++,
          fftSpectrum: [],
          enrolledPitchHz: profile.voice.pitchBaselineHz,
          audioSamples: Array.from(pcm, (v) => Number(v.toFixed(5))),
          sampleRate: audioCtx ? audioCtx.sampleRate : 16000,
        }).then((aRes) => {
          if (!aRes) return;
          setIsWhispering(aRes.is_whispering);
          setIsSecondSpeaker(aRes.second_speaker_detected);
          if (aRes.second_speaker_detected) {
            setThreatLevel('CRITICAL');
          } else if (aRes.is_whispering) {
            setThreatLevel((prev) => (prev === 'CRITICAL' ? 'CRITICAL' : 'SUSPICIOUS'));
          }
        });
      }
    }, 6000);

    return () => {
      clearInterval(timerInterval);
      clearInterval(telemetryInterval);
      if (audioCtx && audioCtx.state !== 'closed') {
        audioCtx.close().catch(() => {});
      }
      if (stream) {
        stream.getTracks().forEach((track) => track.stop());
      }
    };
  }, [profile]);

  // Subscribe to live Examiner Interventions via authenticated SSE
  useEffect(() => {
    const targetSessionId = `SESS-${profile.id.replace('EX-', '')}`;
    const unsubscribe = subscribeFusionSSE((state) => {
      if (state.session_id !== targetSessionId) return;
      if (state.threat_status) {
        setThreatLevel(state.threat_status);
      }
      if (state.interventions && state.interventions.length > 0) {
        setActiveIntervention(state.interventions[state.interventions.length - 1]);
      }
    });
    return () => unsubscribe();
  }, [profile.id]);

  const handleFinishExam = async () => {
    if (submitting) return;
    setSubmitting(true);
    const answersMap: Record<string, string> = {};
    for (const q of questions) {
      answersMap[q.id] = q.userAnswer || '';
    }
    const res = await submitExamAnswers({
      sessionId: `SESS-${profile.id.replace('EX-', '')}`,
      examId: exam.id,
      answers: answersMap,
    });
    setSubmitting(false);
    onExamSubmitted(res.submissionId);
  };

  const formatTime = (sec: number) => {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
  };

  const currentGaze = computeGazeDirection(gazeYaw, gazePitch);

  const handleEditorKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    const now = performance.now();
    if (!keyTimesRef.current[e.key]) {
      keyTimesRef.current[e.key] = now;
    }
    if (lastKeyUpRef.current !== null) {
      const flight = now - lastKeyUpRef.current;
      if (flight >= 0 && flight < 2000) {
        const flights = typingFlightRef.current;
        flights.push(flight);
        if (flights.length > 30) flights.shift();
      }
    }
  };

  const handleEditorKeyUp = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    const now = performance.now();
    const downTime = keyTimesRef.current[e.key];
    if (downTime) {
      const dwell = now - downTime;
      delete keyTimesRef.current[e.key];
      const dwells = typingDwellRef.current;
      dwells.push(dwell);
      if (dwells.length > 30) dwells.shift();

      if (dwells.length >= 8 && dwells.length % 5 === 0) {
        const avgDwell = dwells.reduce((a, b) => a + b, 0) / dwells.length;
        const flights = typingFlightRef.current;
        const avgFlight = flights.length
          ? flights.reduce((a, b) => a + b, 0) / flights.length
          : profile.keystroke.averageFlightMs;
        const { score, isAnomaly } = evaluateKeystrokeDynamics(
          avgDwell,
          avgFlight,
          profile.keystroke.averageDwellMs,
          profile.keystroke.averageFlightMs
        );
        setKeystrokeAnomalyScore(Number(score.toFixed(2)));
        if (dwells.length % 10 === 0) {
          postKeystrokeTelemetry({
            sessionId: `SESS-${profile.id.replace('EX-', '')}`,
            examineeId: profile.id,
            averageDwellMs: avgDwell,
            averageFlightMs: avgFlight,
            baselineDwellMs: profile.keystroke.averageDwellMs,
            baselineFlightMs: profile.keystroke.averageFlightMs,
          });
        }
        if (isAnomaly) {
          setThreatLevel('CRITICAL');
        }
      }
    }
    lastKeyUpRef.current = now;
  };

  const currentQ = questions[activeQIndex];

  return (
    <div className="max-w-7xl mx-auto py-6 px-4 space-y-6">
      {/* 1. LIVE PROCTOR TELEMETRY BAR */}
      <div className="glass-panel p-4 rounded-2xl border border-slate-800 shadow-2xl space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <div className="flex items-center space-x-2">
              <span className="font-bold text-white text-base">{exam.title}</span>
              <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-slate-800 text-cyan-300">
                {exam.course}
              </span>
            </div>
            <p className="text-xs text-slate-400 font-mono">
              Candidate: {profile.name} ({profile.id}) • WebRTC SFU: {livekitConnected ? 'Streaming' : 'API Telemetry Active'}
            </p>
          </div>

          <div className="flex items-center space-x-3">
            <div className="flex items-center space-x-2 bg-slate-950 px-3.5 py-2 rounded-xl border border-slate-800">
              <Clock className="w-4 h-4 text-cyan-400" />
              <span className="text-base font-extrabold text-white font-mono">{formatTime(timerSec)}</span>
            </div>

            <span
              className={`px-3 py-1.5 rounded-full text-xs font-extrabold font-mono ${
                threatLevel === 'CLEAR'
                  ? 'bg-emerald-500/10 border border-emerald-500/40 text-emerald-400'
                  : threatLevel === 'SUSPICIOUS'
                  ? 'bg-amber-500/10 border border-amber-500/40 text-amber-400'
                  : 'bg-rose-500/10 border border-rose-500/40 text-rose-400 animate-pulse'
              }`}
            >
              ● {threatLevel}
            </span>

            <button
              onClick={handleFinishExam}
              disabled={submitting}
              className="flex items-center space-x-1.5 px-4 py-2 bg-emerald-500 hover:bg-emerald-400 text-slate-950 rounded-xl text-xs font-mono font-extrabold shadow-md disabled:opacity-50"
            >
              <Send className="w-3.5 h-3.5" />
              <span>{submitting ? 'Submitting...' : 'Submit Exam'}</span>
            </button>
          </div>
        </div>

        {/* Live Proctor Intervention Alert */}
        {activeIntervention && (
          <div
            className={`p-3 rounded-xl border flex items-center justify-between text-xs font-mono ${
              activeIntervention.action === 'TERMINATE'
                ? 'bg-rose-950/70 border-rose-500 text-rose-200'
                : activeIntervention.action === 'PAUSE'
                ? 'bg-amber-950/70 border-amber-500 text-amber-200'
                : 'bg-cyan-950/60 border-cyan-500 text-cyan-200'
            }`}
          >
            <div className="flex items-center space-x-2">
              <AlertTriangle className="w-4 h-4 flex-shrink-0" />
              <span>
                <strong>PROCTOR {activeIntervention.action}</strong> ({activeIntervention.examiner_id}):{' '}
                {activeIntervention.reason}
              </span>
            </div>
            {activeIntervention.action === 'WARN' && (
              <button
                onClick={() => setActiveIntervention(null)}
                className="px-2 py-0.5 rounded bg-slate-900/80 border border-slate-700 text-[10px]"
              >
                Acknowledge
              </button>
            )}
          </div>
        )}

        {/* Real-Time Sensor Strip */}
        <div className="grid grid-cols-1 md:grid-cols-5 gap-3 pt-3 border-t border-slate-800/80">
          <div className="bg-slate-950 p-2 rounded-xl border border-slate-800 flex flex-col justify-between">
            <div className="relative w-full h-24 bg-slate-900 rounded-lg overflow-hidden border border-slate-800">
              <video ref={videoRef} autoPlay playsInline muted className="w-full h-full object-cover" />
              <div className="absolute inset-1 border border-cyan-400/50 rounded pointer-events-none flex flex-col justify-between p-1">
                <div className="flex justify-between text-[8px] font-mono bg-slate-950/80 px-1 rounded">
                  <span className="text-cyan-300">CAMERA</span>
                  <span className={webcamActive ? 'text-emerald-400' : 'text-amber-400'}>
                    {webcamActive ? '● LIVE' : '● STANDBY'}
                  </span>
                </div>
                <div className="flex justify-between text-[8px] font-mono text-cyan-300 bg-slate-950/80 px-1 rounded">
                  <span>EYE: {eyeState}</span>
                  <span>BLINKS: {blinkCount}</span>
                </div>
              </div>
            </div>
          </div>

          <div className="bg-slate-950/80 p-3 rounded-xl border border-slate-800 flex items-center space-x-3">
            <div className={`p-2 rounded-lg ${currentGaze.isStray ? 'bg-amber-500/20 text-amber-400' : 'bg-cyan-500/20 text-cyan-400'}`}>
              <Eye className="w-4 h-4" />
            </div>
            <div>
              <span className="text-[10px] font-mono text-slate-400 uppercase block">Gaze</span>
              <span className={`text-xs font-bold font-mono ${currentGaze.color}`}>{currentGaze.target}</span>
              <div className="text-[10px] font-mono text-slate-500">Yaw: {gazeYaw}° | Pitch: {gazePitch}°</div>
            </div>
          </div>

          <div className="bg-slate-950/80 p-3 rounded-xl border border-slate-800 flex items-center space-x-3">
            <div className={`p-2 rounded-lg ${reauthSimilarity >= 0.78 ? 'bg-emerald-500/20 text-emerald-400' : 'bg-rose-500/20 text-rose-400'}`}>
              <ShieldCheck className="w-4 h-4" />
            </div>
            <div>
              <span className="text-[10px] font-mono text-slate-400 uppercase block">Identity Match</span>
              <span className={`text-xs font-bold font-mono ${reauthSimilarity >= 0.78 ? 'text-emerald-400' : 'text-rose-400'}`}>
                {Math.round(reauthSimilarity * 100)}% MATCH
              </span>
              <div className="text-[10px] font-mono text-slate-500">Blinks detected: {blinkCount}</div>
            </div>
          </div>

          <div className="bg-slate-950/80 p-3 rounded-xl border border-slate-800 flex items-center space-x-3">
            <div className={`p-2 rounded-lg ${isSecondSpeaker ? 'bg-rose-500/20 text-rose-400' : isWhispering ? 'bg-amber-500/20 text-amber-400' : 'bg-cyan-500/20 text-cyan-400'}`}>
              <Mic className="w-4 h-4" />
            </div>
            <div>
              <span className="text-[10px] font-mono text-slate-400 uppercase block">Audio (Silero)</span>
              <span className={`text-xs font-bold font-mono ${isSecondSpeaker ? 'text-rose-400' : isWhispering ? 'text-amber-400' : 'text-emerald-400'}`}>
                {isSecondSpeaker ? '2ND SPEAKER' : isWhispering ? 'WHISPER' : 'CLEAR'}
              </span>
              <div className="text-[10px] font-mono text-slate-500">Level: {audioLevel} dB</div>
            </div>
          </div>

          <div className="bg-slate-950/80 p-3 rounded-xl border border-slate-800 flex items-center space-x-3">
            <div className={`p-2 rounded-lg ${keystrokeAnomalyScore > 0.65 ? 'bg-rose-500/20 text-rose-400' : 'bg-cyan-500/20 text-cyan-400'}`}>
              <Keyboard className="w-4 h-4" />
            </div>
            <div>
              <span className="text-[10px] font-mono text-slate-400 uppercase block">Keystrokes</span>
              <span className={`text-xs font-bold font-mono ${keystrokeAnomalyScore > 0.65 ? 'text-rose-400' : 'text-emerald-400'}`}>
                {keystrokeAnomalyScore > 0.65 ? 'DEVIATION' : 'VERIFIED'}
              </span>
              <div className="text-[10px] font-mono text-slate-500">Variance: {keystrokeAnomalyScore.toFixed(2)}</div>
            </div>
          </div>
        </div>
      </div>

      {/* Proctor Pause/Terminate Overlay */}
      {(activeIntervention?.action === 'PAUSE' || activeIntervention?.action === 'TERMINATE') && (
        <div className="glass-panel p-6 rounded-2xl border border-rose-500/60 bg-rose-950/30 text-center space-y-3">
          <Lock className="w-8 h-8 text-rose-400 mx-auto" />
          <h2 className="text-lg font-extrabold text-white">
            {activeIntervention.action === 'TERMINATE'
              ? 'Examination Session Terminated by Proctor'
              : 'Examination Session Paused by Proctor'}
          </h2>
          <p className="text-xs font-mono text-rose-200 max-w-xl mx-auto">
            {activeIntervention.reason} (Proctor ID: {activeIntervention.examiner_id})
          </p>
          <button
            onClick={handleFinishExam}
            className="px-5 py-2 rounded-xl bg-rose-600 hover:bg-rose-500 text-white text-xs font-mono font-bold"
          >
            Finalize & View Audit Receipt
          </button>
        </div>
      )}

      {/* 2. QUESTION NAVIGATOR & EDITOR */}
      {currentQ && (
        <div
          className={`grid grid-cols-1 lg:grid-cols-4 gap-6 ${
            activeIntervention?.action === 'PAUSE' || activeIntervention?.action === 'TERMINATE'
              ? 'opacity-40 pointer-events-none select-none'
              : ''
          }`}
        >
          <div className="lg:col-span-1 glass-panel p-4 rounded-2xl border border-slate-800 space-y-3">
            <div className="text-xs font-mono uppercase tracking-wider text-slate-400">Questions ({questions.length})</div>
            <div className="space-y-2">
              {questions.map((q, idx) => (
                <button
                  key={q.id}
                  onClick={() => setActiveQIndex(idx)}
                  className={`w-full p-3 rounded-xl border text-left transition-all flex items-center justify-between ${
                    activeQIndex === idx
                      ? 'bg-cyan-950/40 border-cyan-500/60 text-white'
                      : 'bg-slate-900/60 border-slate-800 text-slate-400 hover:text-slate-200'
                  }`}
                >
                  <div>
                    <div className="text-[10px] font-mono text-cyan-400">{q.id} • {q.type}</div>
                    <div className="font-bold text-xs line-clamp-1">{q.title}</div>
                  </div>
                  {q.userAnswer?.trim() && <CheckCircle2 className="w-4 h-4 text-emerald-400 flex-shrink-0" />}
                </button>
              ))}
            </div>
          </div>

          <div className="lg:col-span-3 glass-panel p-6 rounded-2xl border border-slate-800 space-y-6">
            <div className="flex items-center justify-between border-b border-slate-800 pb-4">
              <div>
                <span className="text-xs font-mono text-cyan-400 uppercase">{currentQ.id} • {currentQ.type}</span>
                <h2 className="text-xl font-bold text-white mt-1">{currentQ.title}</h2>
              </div>
              <div className="flex items-center space-x-2 text-xs font-mono text-slate-400 bg-slate-950 px-3 py-1.5 rounded-lg border border-slate-800">
                <Save className="w-3.5 h-3.5 text-emerald-400" />
                <span>Saved: {lastAutoSave}</span>
              </div>
            </div>

            <div className="bg-slate-950 p-4 rounded-xl border border-slate-800 text-slate-200 text-sm leading-relaxed">
              {currentQ.prompt}
            </div>

            {currentQ.type === 'MULTIPLE_CHOICE' && currentQ.options && (
              <div className="space-y-3">
                {currentQ.options.map((opt, oIdx) => (
                  <label
                    key={oIdx}
                    className={`flex items-center space-x-3 p-4 rounded-xl border cursor-pointer transition-all ${
                      currentQ.userAnswer === opt
                        ? 'bg-cyan-950/40 border-cyan-500/60 text-white'
                        : 'bg-slate-900/60 border-slate-800 text-slate-300 hover:bg-slate-800/50'
                    }`}
                  >
                    <input
                      type="radio"
                      name={`q-${currentQ.id}`}
                      checked={currentQ.userAnswer === opt}
                      onChange={() => {
                        dirtyDraftRef.current = true;
                        setQuestions((prev) => prev.map((q, idx) => (idx === activeQIndex ? { ...q, userAnswer: opt } : q)));
                        setLastAutoSave(new Date().toLocaleTimeString());
                      }}
                      className="accent-cyan-400 w-4 h-4"
                    />
                    <span className="text-sm">{opt}</span>
                  </label>
                ))}
              </div>
            )}

            {(currentQ.type === 'ESSAY' || currentQ.type === 'SHORT_ANSWER') && (
              <div className="space-y-2">
                <div className="flex justify-between items-center text-xs font-mono text-slate-400">
                  <span>Answer Editor:</span>
                  <span>Words: {currentQ.userAnswer?.trim() ? currentQ.userAnswer.trim().split(/\s+/).length : 0}</span>
                </div>
                <textarea
                  value={currentQ.userAnswer || ''}
                  onKeyDown={handleEditorKeyDown}
                  onKeyUp={handleEditorKeyUp}
                  onChange={(e) => {
                    dirtyDraftRef.current = true;
                    const val = e.target.value;
                    const wc = val.trim() ? val.trim().split(/\s+/).length : 0;
                    setQuestions((prev) =>
                      prev.map((q, idx) => (idx === activeQIndex ? { ...q, userAnswer: val, wordCount: wc } : q))
                    );
                    setLastAutoSave(new Date().toLocaleTimeString());
                  }}
                  rows={7}
                  placeholder="Enter your response here..."
                  className="w-full p-4 bg-slate-950 border border-slate-800 rounded-xl text-sm font-mono text-slate-100 focus:outline-none focus:border-cyan-500"
                />
              </div>
            )}

            <div className="flex justify-between items-center pt-4 border-t border-slate-800">
              <button
                onClick={() => setActiveQIndex((prev) => Math.max(0, prev - 1))}
                disabled={activeQIndex === 0}
                className="px-4 py-2 rounded-xl bg-slate-800 text-slate-300 font-bold text-xs disabled:opacity-40"
              >
                Previous Question
              </button>
              <button
                onClick={() => setActiveQIndex((prev) => Math.min(questions.length - 1, prev + 1))}
                disabled={activeQIndex === questions.length - 1}
                className="px-6 py-2 rounded-xl bg-gradient-to-r from-cyan-500 to-blue-600 font-bold text-xs text-white"
              >
                Next Question
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
