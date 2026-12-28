import React, { useState, useEffect, useRef } from 'react';
import { Camera, Mic, Keyboard, CheckCircle2, RefreshCw, AlertTriangle } from 'lucide-react';
import { ExamineeProfile } from '../types/proctor';
import { enrollBiometricsBackend, postAudioChunk, postVisionFrame } from '../utils/api';

interface BiometricEnrollmentProps {
  profile: ExamineeProfile;
  onEnrollmentComplete: (updatedProfile: ExamineeProfile) => void;
}

export const BiometricEnrollment: React.FC<BiometricEnrollmentProps> = ({ profile, onEnrollmentComplete }) => {
  const [currentStep, setCurrentStep] = useState<1 | 2 | 3>(1);
  const [faceEnrolled, setFaceEnrolled] = useState(false);
  const [voiceEnrolled, setVoiceEnrolled] = useState(false);
  const [keystrokeEnrolled, setKeystrokeEnrolled] = useState(false);

  const [enrolledFaceEmbedding, setEnrolledFaceEmbedding] = useState<number[]>([]);
  const [enrolledPitchHz, setEnrolledPitchHz] = useState<number>(profile.voice.pitchBaselineHz || 140.0);
  const [enrolledSpectrum, setEnrolledSpectrum] = useState<number[]>([]);
  const [enrollError, setEnrollError] = useState<string | null>(null);

  // Live Hardware Video & Audio Stream Refs
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const voiceTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // Audio Spectrum Canvas & Real PCM Buffer
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const pcmChunksRef = useRef<number[]>([]);
  const [voiceSentenceProgress, setVoiceSentenceProgress] = useState(0);
  const [isRecordingVoice, setIsRecordingVoice] = useState(false);

  // Keystroke Test
  const samplePhrase = 'I confirm my identity and agree to adhere to institutional academic integrity standards.';
  const [typedText, setTypedText] = useState('');
  const [dwellTimes, setDwellTimes] = useState<number[]>([]);
  const [flightTimes, setFlightTimes] = useState<number[]>([]);
  const keyTimesRef = useRef<Record<string, number>>({});
  const lastKeyUpRef = useRef<number | null>(null);

  // 1. Face Scanning State
  const [isScanningFace, setIsScanningFace] = useState(false);
  const [faceStatusMsg, setFaceStatusMsg] = useState<string>('');
  const [webcamActive, setWebcamActive] = useState(false);
  const [webcamError, setWebcamError] = useState<string | null>(null);

  const stopWebcam = () => {
    if (mediaStreamRef.current) {
      mediaStreamRef.current.getTracks().forEach((track) => track.stop());
      mediaStreamRef.current = null;
    }
    setWebcamActive(false);
  };

  const initWebcam = async () => {
    try {
      setWebcamError(null);
      if (mediaStreamRef.current) return true;
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 640 }, height: { ideal: 480 } },
        audio: false,
      });
      mediaStreamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play();
      }
      setWebcamActive(true);
      return true;
    } catch (err: any) {
      setWebcamError(err.message || 'Camera access denied. Please allow camera permissions.');
      setWebcamActive(false);
      return false;
    }
  };

  useEffect(() => {
    if (currentStep === 1) {
      initWebcam();
    } else {
      stopWebcam();
    }
    return () => {
      stopWebcam();
    };
  }, [currentStep]);

  const startFaceScan = async () => {
    setEnrollError(null);
    if (!webcamActive) {
      const ok = await initWebcam();
      if (!ok) return;
    }
    const video = videoRef.current;
    if (!video || video.readyState < 2) {
      setEnrollError('Camera stream is warming up. Please try again in a moment.');
      return;
    }

    setIsScanningFace(true);
    setFaceStatusMsg('Capturing frame & extracting UltraFace crop descriptor...');

    const canvas = document.createElement('canvas');
    canvas.width = 320;
    canvas.height = 240;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      setIsScanningFace(false);
      return;
    }
    ctx.drawImage(video, 0, 0, 320, 240);
    const imageB64 = canvas.toDataURL('image/jpeg', 0.85);

    const res = await postVisionFrame({
      examineeId: profile.id,
      frameId: 1,
      enrolledEmbedding: Array.from({ length: 512 }, () => 0.05),
      gazeVector: { auto_estimate: true },
      imageB64,
    });

    setIsScanningFace(false);
    if (!res) {
      setEnrollError('Vision service unavailable through API Gateway. Ensure AI Vision Worker is running.');
      return;
    }
    if (res.face_count !== 1) {
      setFaceEnrolled(false);
      setEnrollError(
        res.face_count === 0
          ? 'No face detected. Center your face inside the camera frame under good lighting.'
          : `${res.face_count} faces detected. Only the registered examinee may appear in frame.`
      );
      return;
    }
    if (!res.extracted_embedding || res.extracted_embedding.length === 0) {
      setEnrollError('Could not extract facial descriptor. Please hold steady and retry.');
      return;
    }

    setEnrolledFaceEmbedding(res.extracted_embedding);
    setFaceEnrolled(true);
    setFaceStatusMsg(`Verified single face (512-d crop descriptor locked, yaw ${res.gaze_vector?.yaw ?? 0}°).`);
    setCurrentStep(2);
  };

  // 2. Real Hardware Voice Capture & Pitch Baseline Extraction
  const audioContextRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const audioStreamRef = useRef<MediaStream | null>(null);

  const stopAudioCapture = () => {
    if (audioStreamRef.current) {
      audioStreamRef.current.getTracks().forEach((t) => t.stop());
      audioStreamRef.current = null;
    }
    if (audioContextRef.current && audioContextRef.current.state !== 'closed') {
      audioContextRef.current.close().catch(() => {});
      audioContextRef.current = null;
    }
  };

  useEffect(() => {
    return () => {
      if (voiceTimerRef.current) clearInterval(voiceTimerRef.current);
      stopAudioCapture();
    };
  }, []);

  const startVoiceRecording = async () => {
    setEnrollError(null);
    if (voiceTimerRef.current) {
      clearInterval(voiceTimerRef.current);
    }
    pcmChunksRef.current = [];
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      audioStreamRef.current = stream;

      const audioCtx = new (window.AudioContext || (window as any).webkitAudioContext)({ sampleRate: 16000 });
      const source = audioCtx.createMediaStreamSource(stream);
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 1024;
      source.connect(analyser);

      audioContextRef.current = audioCtx;
      analyserRef.current = analyser;

      setIsRecordingVoice(true);
      setVoiceSentenceProgress(0);

      let ticks = 0;
      voiceTimerRef.current = setInterval(async () => {
        ticks += 1;
        const pct = Math.min(100, ticks * 10);
        setVoiceSentenceProgress(pct);

        if (analyserRef.current) {
          const pcm = new Float32Array(analyserRef.current.fftSize);
          analyserRef.current.getFloatTimeDomainData(pcm);
          pcmChunksRef.current.push(...Array.from(pcm.slice(0, 512)));
        }

        if (ticks >= 10) {
          if (voiceTimerRef.current) {
            clearInterval(voiceTimerRef.current);
            voiceTimerRef.current = null;
          }
          const freqBins = new Uint8Array(64);
          if (analyserRef.current) {
            const fullBins = new Uint8Array(analyserRef.current.frequencyBinCount);
            analyserRef.current.getByteFrequencyData(fullBins);
            freqBins.set(fullBins.slice(0, 64));
          }
          const normalized = Array.from(freqBins, (v) => Number((v / 255).toFixed(3)));
          stopAudioCapture();
          setIsRecordingVoice(false);

          const res = await postAudioChunk({
            examineeId: profile.id,
            chunkId: 1,
            fftSpectrum: [],
            enrolledPitchHz: 140.0,
            audioSamples: pcmChunksRef.current.slice(0, 4096),
            sampleRate: 16000,
          });

          if (!res) {
            setEnrollError('Audio service unavailable through API Gateway. Ensure AI Audio Worker is running.');
            return;
          }
          setEnrolledPitchHz(res.estimated_pitch_hz || 140.0);
          setEnrolledSpectrum(normalized.slice(0, 8));
          setVoiceEnrolled(true);
          setCurrentStep(3);
        }
      }, 250);
    } catch (err: any) {
      setEnrollError(err.message || 'Microphone access denied. Please enable your microphone.');
    }
  };

  // Render Live Microphone Spectrum Canvas
  useEffect(() => {
    if (!canvasRef.current || !isRecordingVoice) return;
    const ctx = canvasRef.current.getContext('2d');
    if (!ctx) return;

    let animId: number;
    const dataArray = new Uint8Array(64);

    const draw = () => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      if (analyserRef.current) {
        const full = new Uint8Array(analyserRef.current.frequencyBinCount);
        analyserRef.current.getByteFrequencyData(full);
        dataArray.set(full.slice(0, 64));
      }

      ctx.clearRect(0, 0, canvas.width, canvas.height);
      const width = canvas.width;
      const height = canvas.height;
      const bars = 32;
      const barWidth = width / bars - 2;

      for (let i = 0; i < bars; i++) {
        const value = dataArray[i] || 4;
        const barHeight = (value / 255) * height;
        const x = i * (barWidth + 2);
        const y = height - barHeight;

        const gradient = ctx.createLinearGradient(0, height, 0, 0);
        gradient.addColorStop(0, '#00f2fe');
        gradient.addColorStop(1, '#4f46e5');

        ctx.fillStyle = gradient;
        ctx.fillRect(x, y, barWidth, Math.max(4, barHeight));
      }
      animId = requestAnimationFrame(draw);
    };
    draw();

    return () => cancelAnimationFrame(animId);
  }, [isRecordingVoice]);

  // 3. Real Keystroke Timing Capture
  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    const now = performance.now();
    if (!keyTimesRef.current[e.key]) {
      keyTimesRef.current[e.key] = now;
    }
    if (lastKeyUpRef.current !== null) {
      const flight = now - lastKeyUpRef.current;
      if (flight >= 0 && flight < 2000) {
        setFlightTimes((prev) => [...prev, flight]);
      }
    }
  };

  const handleKeyUp = (e: React.KeyboardEvent<HTMLInputElement>) => {
    const now = performance.now();
    const downTime = keyTimesRef.current[e.key];
    if (downTime) {
      const dwell = now - downTime;
      setDwellTimes((prev) => [...prev, dwell]);
      delete keyTimesRef.current[e.key];
    }
    lastKeyUpRef.current = now;
  };

  const handleTypingChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = e.target.value;
    setTypedText(val);
    if (val.trim().length >= Math.floor(samplePhrase.length * 0.85) && dwellTimes.length >= 20) {
      setKeystrokeEnrolled(true);
    }
  };

  const finishEnrollment = async () => {
    const avgDwell = dwellTimes.length ? dwellTimes.reduce((a, b) => a + b, 0) / dwellTimes.length : 110.0;
    const avgFlight = flightTimes.length ? flightTimes.reduce((a, b) => a + b, 0) / flightTimes.length : 135.0;

    await enrollBiometricsBackend({
      faceEmbedding: enrolledFaceEmbedding,
      pitchHz: enrolledPitchHz,
      dwellMs: avgDwell,
      flightMs: avgFlight,
    });

    const updatedProfile: ExamineeProfile = {
      ...profile,
      face: {
        enrolledAt: Date.now(),
        embeddingVector512: enrolledFaceEmbedding,
        faceMeshLandmarksCount: 468,
        yawPitchBaseline: { yaw: 0.0, pitch: 0.0 },
        status: 'VERIFIED',
      },
      voice: {
        enrolledAt: Date.now(),
        pitchBaselineHz: enrolledPitchHz,
        spectralFingerprint: enrolledSpectrum.length > 0 ? enrolledSpectrum : [0.1, 0.2, 0.3],
        audioSampleDurationSec: 2.5,
        status: 'VERIFIED',
      },
      keystroke: {
        enrolledAt: Date.now(),
        averageDwellMs: avgDwell,
        averageFlightMs: avgFlight,
        sampleCount: dwellTimes.length,
        status: 'VERIFIED',
      },
    };

    onEnrollmentComplete(updatedProfile);
  };

  return (
    <div className="max-w-4xl mx-auto py-8 px-4 space-y-6">
      <div className="text-center">
        <h1 className="text-2xl font-extrabold text-white font-sans">Candidate Biometric Verification Gate</h1>
        <p className="text-slate-400 text-xs font-mono mt-1">
          Complete live camera, microphone, and typing verification to unlock your examination session.
        </p>
      </div>

      {/* Step Cards */}
      <div className="grid grid-cols-3 gap-4">
        {[
          { step: 1 as const, label: 'Face Verification', icon: Camera, done: faceEnrolled },
          { step: 2 as const, label: 'Voiceprint Check', icon: Mic, done: voiceEnrolled },
          { step: 3 as const, label: 'Keystroke Baseline', icon: Keyboard, done: keystrokeEnrolled },
        ].map((item) => {
          const Icon = item.icon;
          return (
            <button
              key={item.step}
              onClick={() => setCurrentStep(item.step)}
              className={`p-4 rounded-xl border flex items-center space-x-3 transition-all ${
                currentStep === item.step
                  ? 'bg-cyan-950/40 border-cyan-500/60 text-white'
                  : item.done
                  ? 'bg-emerald-950/20 border-emerald-500/40 text-emerald-300'
                  : 'bg-slate-900/60 border-slate-800 text-slate-400'
              }`}
            >
              <div className={`p-2 rounded-lg ${item.done ? 'bg-emerald-500/20 text-emerald-400' : 'bg-cyan-500/20 text-cyan-400'}`}>
                <Icon className="w-5 h-5" />
              </div>
              <div className="text-left">
                <div className="text-[10px] font-mono uppercase text-slate-400">Step {item.step}</div>
                <div className="font-bold text-sm">{item.label}</div>
              </div>
            </button>
          );
        })}
      </div>

      {enrollError && (
        <div className="p-3.5 rounded-xl bg-rose-950/50 border border-rose-500/40 text-xs font-mono text-rose-300 flex items-center space-x-2">
          <AlertTriangle className="w-4 h-4 flex-shrink-0 text-rose-400" />
          <span>{enrollError}</span>
        </div>
      )}

      <div className="glass-panel p-8 rounded-2xl border border-slate-800 shadow-2xl">
        {/* STEP 1 */}
        {currentStep === 1 && (
          <div className="space-y-6">
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-lg font-bold text-white">Facial Identity Capture</h2>
                <p className="text-xs text-slate-400">Captures a live frame through UltraFace ONNX to register your facial descriptor.</p>
              </div>
              {faceEnrolled && (
                <span className="flex items-center space-x-1.5 px-3 py-1 bg-emerald-500/10 border border-emerald-500/30 text-emerald-400 rounded-full text-xs font-mono">
                  <CheckCircle2 className="w-4 h-4" />
                  <span>DESCRIPTOR CAPTURED</span>
                </span>
              )}
            </div>

            <div className="relative w-full max-w-lg mx-auto h-72 bg-slate-950 rounded-2xl border border-slate-800 overflow-hidden flex items-center justify-center">
              <video
                ref={videoRef}
                autoPlay
                playsInline
                muted
                className={`w-full h-full object-cover ${webcamActive ? 'block' : 'hidden'}`}
              />
              {!webcamActive && (
                <div className="text-center p-4 space-y-3">
                  <Camera className="w-10 h-10 text-cyan-400 mx-auto" />
                  {webcamError ? (
                    <p className="text-xs text-amber-400 font-mono">{webcamError}</p>
                  ) : (
                    <button
                      onClick={initWebcam}
                      className="px-4 py-1.5 bg-cyan-500/20 text-cyan-300 border border-cyan-500/40 rounded-lg text-xs font-mono"
                    >
                      Enable Camera Access
                    </button>
                  )}
                </div>
              )}
            </div>

            {faceStatusMsg && <p className="text-xs font-mono text-emerald-400 text-center">{faceStatusMsg}</p>}

            <div className="flex justify-between items-center pt-4 border-t border-slate-800">
              <span className="text-xs font-mono text-slate-400">
                Camera: <span className={webcamActive ? 'text-emerald-400' : 'text-amber-400'}>{webcamActive ? 'ACTIVE' : 'PENDING'}</span>
              </span>
              <button
                onClick={startFaceScan}
                disabled={isScanningFace}
                className="px-6 py-2.5 rounded-xl bg-gradient-to-r from-cyan-500 to-blue-600 font-bold text-sm text-white flex items-center space-x-2"
              >
                <RefreshCw className={`w-4 h-4 ${isScanningFace ? 'animate-spin' : ''}`} />
                <span>{isScanningFace ? 'Verifying Face...' : faceEnrolled ? 'Recapture Face' : 'Capture & Verify Face'}</span>
              </button>
            </div>
          </div>
        )}

        {/* STEP 2 */}
        {currentStep === 2 && (
          <div className="space-y-6">
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-lg font-bold text-white">Voice Baseline Calibration</h2>
                <p className="text-xs text-slate-400">Speak the sentence below aloud so Silero VAD registers your baseline fundamental pitch (F₀).</p>
              </div>
              {voiceEnrolled && (
                <span className="flex items-center space-x-1.5 px-3 py-1 bg-emerald-500/10 border border-emerald-500/30 text-emerald-400 rounded-full text-xs font-mono">
                  <CheckCircle2 className="w-4 h-4" />
                  <span>PITCH BASELINE ({enrolledPitchHz.toFixed(1)} Hz)</span>
                </span>
              )}
            </div>

            <div className="bg-slate-950 p-6 rounded-xl border border-slate-800 text-center space-y-4">
              <p className="text-sm text-slate-300 font-mono italic bg-slate-900/60 p-4 rounded-lg border border-slate-800">
                "I affirm that I am the registered candidate, and I will complete this examination without unauthorized assistance."
              </p>

              <div className="h-24 bg-slate-900 rounded-lg flex items-center justify-center overflow-hidden relative">
                <canvas ref={canvasRef} width={400} height={90} className="w-full h-full" />
                {!isRecordingVoice && (
                  <span className="absolute text-xs font-mono text-slate-500">Press Record and read the sentence aloud.</span>
                )}
              </div>

              {isRecordingVoice && (
                <div className="w-full h-2 bg-slate-800 rounded-full overflow-hidden">
                  <div className="h-full bg-emerald-400 transition-all duration-200" style={{ width: `${voiceSentenceProgress}%` }} />
                </div>
              )}
            </div>

            <div className="flex justify-end pt-4 border-t border-slate-800">
              <button
                onClick={startVoiceRecording}
                disabled={isRecordingVoice}
                className="px-6 py-2.5 rounded-xl bg-gradient-to-r from-cyan-500 to-blue-600 font-bold text-sm text-white flex items-center space-x-2"
              >
                <Mic className={`w-4 h-4 ${isRecordingVoice ? 'animate-pulse text-emerald-400' : ''}`} />
                <span>{isRecordingVoice ? 'Recording...' : voiceEnrolled ? 'Re-record Voiceprint' : 'Record Voice Baseline'}</span>
              </button>
            </div>
          </div>
        )}

        {/* STEP 3 */}
        {currentStep === 3 && (
          <div className="space-y-6">
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-lg font-bold text-white">Keystroke Dynamics Calibration</h2>
                <p className="text-xs text-slate-400">Type the exact confirmation statement below to register your typing cadence baseline.</p>
              </div>
              {keystrokeEnrolled && (
                <span className="flex items-center space-x-1.5 px-3 py-1 bg-emerald-500/10 border border-emerald-500/30 text-emerald-400 rounded-full text-xs font-mono">
                  <CheckCircle2 className="w-4 h-4" />
                  <span>
                    DWELL REGISTERED ({dwellTimes.length ? Math.round(dwellTimes.reduce((a, b) => a + b, 0) / dwellTimes.length) : 0}ms)
                  </span>
                </span>
              )}
            </div>

            <div className="space-y-3">
              <div className="p-4 bg-slate-950 rounded-xl border border-slate-800 text-sm font-mono text-cyan-300">
                {samplePhrase}
              </div>

              <input
                type="text"
                value={typedText}
                onKeyDown={handleKeyDown}
                onKeyUp={handleKeyUp}
                onChange={handleTypingChange}
                placeholder="Type the statement above..."
                className="w-full px-4 py-3 bg-slate-900 border border-slate-700 rounded-xl text-sm font-mono focus:outline-none focus:border-cyan-500 text-white"
              />
            </div>

            <div className="grid grid-cols-2 gap-4">
              <div className="bg-slate-950 p-3 rounded-lg border border-slate-800 text-center">
                <span className="text-[10px] font-mono text-slate-400 uppercase">Keystrokes Sampled</span>
                <p className="text-lg font-bold font-mono text-cyan-400">{dwellTimes.length}</p>
              </div>
              <div className="bg-slate-950 p-3 rounded-lg border border-slate-800 text-center">
                <span className="text-[10px] font-mono text-slate-400 uppercase">Avg Dwell Time</span>
                <p className="text-lg font-bold font-mono text-emerald-400">
                  {dwellTimes.length ? Math.round(dwellTimes.reduce((a, b) => a + b, 0) / dwellTimes.length) : 0} ms
                </p>
              </div>
            </div>

            <div className="flex justify-end pt-4 border-t border-slate-800">
              <button
                onClick={finishEnrollment}
                disabled={!faceEnrolled || !voiceEnrolled || !keystrokeEnrolled}
                className={`px-8 py-3 rounded-xl font-extrabold text-sm transition-all flex items-center space-x-2 ${
                  faceEnrolled && voiceEnrolled && keystrokeEnrolled
                    ? 'bg-gradient-to-r from-emerald-500 to-cyan-500 text-slate-950 shadow-xl'
                    : 'bg-slate-800 text-slate-500 cursor-not-allowed'
                }`}
              >
                <span>Enter Proctored Examination</span>
                <CheckCircle2 className="w-5 h-5" />
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
