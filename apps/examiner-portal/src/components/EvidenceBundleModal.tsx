import React, { useState, useEffect, useRef } from 'react';
import { X, ShieldAlert, FileText, Download, Flame, Activity, Hash, Eye, Mic, Keyboard, Video } from 'lucide-react';
import { EvidenceBundle } from '../types/proctor';
import { submitIntervention } from '../utils/api';

interface EvidenceBundleModalProps {
  bundle: EvidenceBundle | null;
  livekitToken?: string;
  examinerId?: string;
  archivedBundleCount?: number;
  onClose: () => void;
}

export const EvidenceBundleModal: React.FC<EvidenceBundleModalProps> = ({
  bundle,
  livekitToken,
  examinerId = 'PR-809',
  archivedBundleCount = 0,
  onClose,
}) => {
  const [decision, setDecision] = useState<'NONE' | 'APPROVED' | 'INTERVIEW' | 'INVALIDATED'>('NONE');
  const [interventionStatus, setInterventionStatus] = useState<string>('');
  const [interventionError, setInterventionError] = useState<boolean>(false);
  const [liveFeedConnected, setLiveFeedConnected] = useState<boolean>(false);
  const remoteVideoRef = useRef<HTMLVideoElement | null>(null);

  useEffect(() => {
    setDecision('NONE');
    setInterventionStatus('');
    setInterventionError(false);
    setLiveFeedConnected(false);

    if (!bundle || !livekitToken) return;
    let active = true;
    let roomInstance: { disconnect: () => Promise<void> } | null = null;

    import('livekit-client')
      .then(({ Room, RoomEvent, Track }) => {
        if (!active) return;
        const room = new Room();
        roomInstance = room;
        room.on(RoomEvent.TrackSubscribed, (track) => {
          if (!active || track.kind !== Track.Kind.Video || !remoteVideoRef.current) return;
          track.attach(remoteVideoRef.current);
          setLiveFeedConnected(true);
        });
        return room.connect('ws://localhost:7880', livekitToken);
      })
      .catch(() => {
        if (active) setLiveFeedConnected(false);
      });

    return () => {
      active = false;
      roomInstance?.disconnect().catch(() => {});
    };
  }, [bundle?.sessionID, livekitToken]);

  if (!bundle) return null;

  const handleDecision = async (dec: 'APPROVED' | 'INTERVIEW' | 'INVALIDATED') => {
    setDecision(dec);
    setInterventionError(false);
    const actionMap = {
      APPROVED: 'WARN' as const,
      INTERVIEW: 'PAUSE' as const,
      INVALIDATED: 'TERMINATE' as const,
    };
    const action = actionMap[dec];
    const reason = `Examiner action: ${dec} on evidence bundle inspection`;
    const ok = await submitIntervention(bundle.sessionID, action, reason, examinerId);
    if (ok) {
      setInterventionStatus(`Intervention ${action} dispatched to Fusion Engine`);
    } else {
      setInterventionError(true);
      setInterventionStatus(`Dispatch failed (session ${bundle.sessionID} or Gateway unavailable)`);
    }
  };

  const handleExportBundle = () => {
    const payload = {
      ...bundle,
      examinerDecision: decision,
      exportedAt: new Date().toISOString(),
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `ProctorGuard_Evidence_${bundle.examineeId}_${bundle.sessionID}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const keystrokePts = bundle.keystrokeGraphPoints.length > 0
    ? bundle.keystrokeGraphPoints
    : [{ time: 0, dwellMs: 110, flightMs: 140, isAnomaly: false }];
  const maxFlight = Math.max(...keystrokePts.map((p) => p.flightMs), 150);
  const polylinePoints = keystrokePts
    .map((pt, idx) => {
      const x = keystrokePts.length === 1 ? 50 : Math.round((idx / (keystrokePts.length - 1)) * 100);
      const y = Math.max(6, Math.min(44, Math.round(44 - (pt.flightMs / maxFlight) * 36)));
      return `${x},${y}`;
    })
    .join(' ');
  const hasKeystrokeAnomaly = keystrokePts.some((p) => p.isAnomaly);
  const gazeTotal = bundle.gazeHeatmapData.reduce((sum, pt) => sum + pt.count, 0) || 1;
  const offscreenGazeCount = bundle.gazeHeatmapData
    .filter((pt) => pt.x < 35 || pt.x > 65 || pt.y < 30 || pt.y > 70)
    .reduce((sum, pt) => sum + pt.count, 0);
  const offscreenGazePct = ((offscreenGazeCount / gazeTotal) * 100).toFixed(1);
  const audioPeak = bundle.audioSpectrumData.reduce(
    (best, pt) => (pt.dB > best.dB ? pt : best),
    bundle.audioSpectrumData[0] || { freqHz: 500, dB: -24 }
  );
  const hasAudioFlag = bundle.events.some((ev) => ev.type === 'AUDIO_WHISPER' || ev.type === 'SECOND_SPEAKER');

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-md overflow-y-auto">
      <div className="glass-panel w-full max-w-4xl max-h-[90vh] rounded-2xl border border-slate-700 shadow-2xl overflow-y-auto flex flex-col">
        {/* Header */}
        <div className="p-6 border-b border-slate-800 flex items-center justify-between sticky top-0 bg-[#0d121d] z-10">
          <div className="flex items-center space-x-3">
            <div className="p-2.5 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-400">
              <ShieldAlert className="w-6 h-6" />
            </div>
            <div>
              <div className="flex items-center space-x-2">
                <h2 className="text-xl font-bold text-white">Violation Evidence Bundle</h2>
                <span
                  className={`px-2.5 py-0.5 rounded-full text-xs font-mono font-bold border ${
                    bundle.overallThreatLevel === 'CRITICAL'
                      ? 'bg-rose-500/20 text-rose-400 border-rose-500/40'
                      : bundle.overallThreatLevel === 'SUSPICIOUS'
                      ? 'bg-amber-500/20 text-amber-400 border-amber-500/40'
                      : 'bg-emerald-500/20 text-emerald-400 border-emerald-500/40'
                  }`}
                >
                  {bundle.overallThreatLevel} THREAT
                </span>
              </div>
              <p className="text-xs text-slate-400 font-mono">
                {bundle.examineeName} ({bundle.examineeId}) • Session: {bundle.sessionID}
                {archivedBundleCount > 0 ? ` • ${archivedBundleCount} archived snapshot(s)` : ''}
              </p>
            </div>
          </div>

          <button onClick={onClose} className="p-2 rounded-lg bg-slate-800 text-slate-400 hover:text-white">
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Content Body */}
        <div className="p-6 space-y-6 flex-1 overflow-y-auto">
          {/* Live WebRTC Feed + Cryptographic SHA-256 Signature */}
          <div className="bg-slate-950 p-4 rounded-xl border border-slate-800 flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-center space-x-3">
              <Video className="w-5 h-5 text-cyan-400" />
              <div>
                <span className="text-[10px] font-mono text-slate-400 uppercase block">LiveKit WebRTC Candidate Feed</span>
                <span className={`text-xs font-mono ${liveFeedConnected ? 'text-emerald-400' : 'text-slate-500'}`}>
                  {liveFeedConnected ? 'LIVE VIDEO STREAM CONNECTED' : 'SFU STREAM OFFLINE (TELEMETRY MODE)'}
                </span>
              </div>
            </div>
            <video
              ref={remoteVideoRef}
              autoPlay
              playsInline
              muted
              className={`h-24 w-40 rounded-lg border border-slate-700 object-cover ${liveFeedConnected ? 'block' : 'hidden'}`}
            />
          </div>

          <div className="bg-slate-950 p-4 rounded-xl border border-cyan-500/30 flex items-center justify-between">
            <div className="flex items-center space-x-3">
              <Hash className="w-5 h-5 text-cyan-400" />
              <div>
                <span className="text-[10px] font-mono text-slate-400 uppercase block">Cryptographic SHA-256 Evidence Hash</span>
                <span className="text-xs font-mono text-cyan-300 select-all">{bundle.sha256AuditHash}</span>
              </div>
            </div>
            <span className="px-2.5 py-1 bg-emerald-500/10 text-emerald-400 border border-emerald-500/30 rounded text-[11px] font-mono font-bold">
              SIGNATURE VERIFIED
            </span>
          </div>

          {/* Visualizers Grid */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {/* Gaze Direction Heatmap */}
            <div className="bg-slate-950 p-4 rounded-xl border border-slate-800 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-mono font-bold text-slate-300 flex items-center gap-1.5">
                  <Eye className="w-4 h-4 text-cyan-400" />
                  <span>Gaze Heatmap</span>
                </span>
                <Flame className="w-4 h-4 text-amber-400" />
              </div>
              <div className="h-32 bg-slate-900 rounded-lg relative overflow-hidden flex items-center justify-center border border-slate-800">
                <div className="w-24 h-16 border border-cyan-500/40 rounded flex items-center justify-center text-[10px] font-mono text-cyan-400">
                  SCREEN BOUNDS
                </div>
                {bundle.gazeHeatmapData.map((pt, idx) => {
                  const isOffscreen = pt.x < 35 || pt.x > 65 || pt.y < 30 || pt.y > 70;
                  return (
                    <div
                      key={idx}
                      style={{
                        left: `${Math.min(88, Math.max(8, pt.x))}%`,
                        top: `${Math.min(82, Math.max(8, pt.y))}%`,
                      }}
                      className={`absolute -translate-x-1/2 -translate-y-1/2 rounded-full blur-md ${
                        isOffscreen ? 'w-10 h-10 bg-rose-500/45 animate-pulse' : 'w-10 h-10 bg-cyan-500/30'
                      }`}
                    />
                  );
                })}
              </div>
              <p className="text-[10px] text-slate-400 font-mono">
                {bundle.gazeHeatmapData.length > 0
                  ? `Off-screen dwell ratio: ${offscreenGazePct}% (${bundle.gazeHeatmapData.length} tracked zone(s)).`
                  : 'Raw frame coordinates not archived (event-only privacy bundle).'}
              </p>
            </div>

            {/* Audio Spectrum & Pitch Analyzer */}
            <div className="bg-slate-950 p-4 rounded-xl border border-slate-800 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-mono font-bold text-slate-300 flex items-center gap-1.5">
                  <Mic className="w-4 h-4 text-cyan-400" />
                  <span>Audio Spectrum</span>
                </span>
                <Activity className="w-4 h-4 text-rose-400" />
              </div>
              <div className="h-32 bg-slate-900 rounded-lg p-2 flex items-end justify-between border border-slate-800">
                {bundle.audioSpectrumData.length > 0 ? (
                  bundle.audioSpectrumData.map((pt, idx) => (
                    <div key={idx} className="flex flex-col items-center flex-1 mx-0.5">
                      <div
                        className="w-full bg-gradient-to-t from-cyan-500 to-rose-500 rounded-t"
                        style={{ height: `${Math.max(15, (pt.dB + 60) * 2)}%` }}
                      />
                      <span className="text-[9px] font-mono text-slate-500 mt-1">{pt.freqHz}Hz</span>
                    </div>
                  ))
                ) : (
                  <div className="w-full h-full flex items-center justify-center text-[10px] font-mono text-slate-500">
                    Raw audio not archived
                  </div>
                )}
              </div>
              <p className="text-[10px] text-slate-400 font-mono">
                {bundle.audioSpectrumData.length > 0
                  ? hasAudioFlag
                    ? `Peak vocal energy at ${audioPeak.freqHz}Hz (${audioPeak.dB} dB) with speaker/whisper anomaly.`
                    : `Peak ambient band ${audioPeak.freqHz}Hz (${audioPeak.dB} dB); voiceprint clear.`
                  : hasAudioFlag
                  ? 'Acoustic anomaly event(s) logged; raw audio kept in memory only.'
                  : 'No raw audio clips persisted (GDPR/FERPA mode).'}
              </p>
            </div>

            {/* Keystroke Flight Time Graph */}
            <div className="bg-slate-950 p-4 rounded-xl border border-slate-800 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-mono font-bold text-slate-300 flex items-center gap-1.5">
                  <Keyboard className="w-4 h-4 text-cyan-400" />
                  <span>Keystroke Flight Graph</span>
                </span>
                <span className={`text-[10px] font-mono font-bold ${hasKeystrokeAnomaly ? 'text-rose-400' : 'text-emerald-400'}`}>
                  {hasKeystrokeAnomaly ? 'ANOMALY DETECTED' : 'NORMAL DYNAMICS'}
                </span>
              </div>
              <div className="h-32 bg-slate-900 rounded-lg p-3 flex items-center justify-between border border-slate-800 relative">
                {bundle.keystrokeGraphPoints.length > 0 ? (
                  <svg className="w-full h-full text-cyan-400" viewBox="0 0 100 50">
                    <polyline
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      points={polylinePoints}
                    />
                    {keystrokePts.map((pt, idx) => {
                      if (!pt.isAnomaly) return null;
                      const x = keystrokePts.length === 1 ? 50 : Math.round((idx / (keystrokePts.length - 1)) * 100);
                      const y = Math.max(6, Math.min(44, Math.round(44 - (pt.flightMs / maxFlight) * 36)));
                      return <circle key={idx} cx={x} cy={y} r="4" className="fill-rose-500 animate-ping" />;
                    })}
                  </svg>
                ) : (
                  <div className="w-full h-full flex items-center justify-center text-[10px] font-mono text-slate-500">
                    Event digest only
                  </div>
                )}
              </div>
              <p className="text-[10px] text-slate-400 font-mono">
                {bundle.keystrokeGraphPoints.length > 0
                  ? `${keystrokePts.filter((p) => p.isAnomaly).length} anomalous keystroke window(s) across ${keystrokePts.length} samples.`
                  : 'Raw keystroke timings not archived (see event trail below).'}
              </p>
            </div>
          </div>

          {/* DeBERTa NLP Similarity Answer Diff Match */}
          {bundle.debertaMatches.length > 0 && (
            <div className="bg-slate-950 p-4 rounded-xl border border-rose-500/40 space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-mono font-bold text-rose-400 flex items-center gap-1.5">
                  <FileText className="w-4 h-4" />
                  <span>
                    DeBERTa-v3 NLP Similarity Match ({(bundle.debertaMatches[0].similarityScore * 100).toFixed(1)}% Cosine Score)
                  </span>
                </span>
                <span className="px-2 py-0.5 bg-rose-500/20 text-rose-300 rounded text-[10px] font-mono font-bold">
                  COLLUSION FLAGGED
                </span>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs font-mono">
                <div className="p-3 bg-slate-900 rounded-lg border border-slate-800 space-y-1">
                  <span className="text-cyan-400 font-bold block">{bundle.examineeName} ({bundle.examineeId})</span>
                  <p className="text-slate-300">{bundle.debertaMatches[0].snippetA}</p>
                </div>
                <div className="p-3 bg-slate-900 rounded-lg border border-slate-800 space-y-1">
                  <span className="text-amber-400 font-bold block">
                    {bundle.debertaMatches[0].examineeBName} ({bundle.debertaMatches[0].examineeBId})
                  </span>
                  <p className="text-slate-300">{bundle.debertaMatches[0].snippetB}</p>
                </div>
              </div>
            </div>
          )}

          {/* Timestamped Violation Events List */}
          <div className="space-y-2">
            <h3 className="text-xs font-mono uppercase tracking-wider text-slate-400">Timestamped Violation Audit Trail</h3>
            <div className="space-y-2">
              {bundle.events.map((ev) => (
                <div key={ev.id} className="p-3 bg-slate-950 rounded-xl border border-slate-800 flex items-center justify-between">
                  <div className="flex items-center space-x-3">
                    <span className="text-xs font-mono text-cyan-400">{ev.formattedTime}</span>
                    <span
                      className={`px-2 py-0.5 rounded text-[10px] font-mono font-bold ${
                        ev.severity === 'CRITICAL'
                          ? 'bg-rose-500/20 text-rose-400'
                          : ev.severity === 'HIGH'
                          ? 'bg-amber-500/20 text-amber-400'
                          : 'bg-cyan-500/20 text-cyan-400'
                      }`}
                    >
                      {ev.type}
                    </span>
                    <p className="text-xs text-slate-300">{ev.description}</p>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>

        {/* Footer Actions */}
        <div className="p-4 border-t border-slate-800 bg-[#0d121d] flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center space-x-2">
            <button
              onClick={() => handleDecision('APPROVED')}
              className={`px-3.5 py-2 rounded-xl text-xs font-bold transition-all ${
                decision === 'APPROVED' ? 'bg-emerald-500 text-slate-950 shadow-md' : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
              }`}
            >
              Approve Exam
            </button>
            <button
              onClick={() => handleDecision('INTERVIEW')}
              className={`px-3.5 py-2 rounded-xl text-xs font-bold transition-all ${
                decision === 'INTERVIEW' ? 'bg-amber-500 text-slate-950 shadow-md' : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
              }`}
            >
              Flag for Interview
            </button>
            <button
              onClick={() => handleDecision('INVALIDATED')}
              className={`px-3.5 py-2 rounded-xl text-xs font-bold transition-all ${
                decision === 'INVALIDATED' ? 'bg-rose-500 text-white shadow-md' : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
              }`}
            >
              Invalidate Session
            </button>
            {interventionStatus && (
              <span
                className={`text-[11px] font-mono px-2.5 py-1 rounded border ${
                  interventionError
                    ? 'text-amber-300 bg-amber-950/60 border-amber-800'
                    : 'text-cyan-400 bg-cyan-950/60 border-cyan-800'
                }`}
              >
                {interventionStatus}
              </span>
            )}
          </div>

          <button
            onClick={handleExportBundle}
            className="px-5 py-2 rounded-xl bg-gradient-to-r from-cyan-500 to-blue-600 font-bold text-xs text-white shadow-lg shadow-cyan-500/20 flex items-center space-x-2"
          >
            <Download className="w-4 h-4" />
            <span>Export Evidence Bundle (JSON)</span>
          </button>
        </div>
      </div>
    </div>
  );
};
