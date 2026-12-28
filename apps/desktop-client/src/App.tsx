import React, { Suspense, useState, useEffect } from 'react';
import { CandidateStage, Navbar } from './components/Navbar';
import { CandidateLogin } from './components/CandidateLogin';
import { AuthenticatedUser, ExamDefinition, ExamineeProfile, ViolationEvent } from './types/proctor';

const BiometricEnrollment = React.lazy(() =>
  import('./components/BiometricEnrollment').then((m) => ({ default: m.BiometricEnrollment }))
);
const ExamineeConsole = React.lazy(() =>
  import('./components/ExamineeConsole').then((m) => ({ default: m.ExamineeConsole }))
);
const PostExamReport = React.lazy(() =>
  import('./components/PostExamReport').then((m) => ({ default: m.PostExamReport }))
);
import { verifySessionWithGateway, postTelemetryEvent, setAuthToken } from './utils/api';
import {
  fetchNativeSecurityState,
  NativeSystemSecurityState,
  startNativeKeyboardLockdown,
  stopNativeKeyboardLockdown,
  isTauri,
} from './utils/tauriBridge';

export const App: React.FC = () => {
  const [stage, setStage] = useState<CandidateStage>('LOGIN');
  const [isNativeKiosk, setIsNativeKiosk] = useState<boolean>(false);
  const [nativeSecurity, setNativeSecurity] = useState<NativeSystemSecurityState | null>(null);

  const [authUser, setAuthUser] = useState<AuthenticatedUser | null>(null);
  const [selectedExam, setSelectedExam] = useState<ExamDefinition | null>(null);
  const [profile, setProfile] = useState<ExamineeProfile | null>(null);

  const [violations, setViolations] = useState<ViolationEvent[]>([]);
  const [securityScore, setSecurityScore] = useState<number>(100);
  const [livekitToken, setLivekitToken] = useState<string | undefined>(undefined);
  const [submissionId, setSubmissionId] = useState<string | undefined>(undefined);
  const [gatewayVerified, setGatewayVerified] = useState<boolean>(false);
  const [entryBlockReason, setEntryBlockReason] = useState<string | null>(null);

  // Native Tauri v2 Kiosk Audit on startup
  useEffect(() => {
    if (isTauri()) {
      setIsNativeKiosk(true);
      fetchNativeSecurityState().then((state) => {
        if (state) setNativeSecurity(state);
      });
    }
  }, []);

  // Activate native Win32 keyboard lockdown and periodic process/driver watchdog during active exam
  useEffect(() => {
    if (!isTauri()) return;
    if (stage === 'EXAMINEE') {
      startNativeKeyboardLockdown();
      let flaggedProcesses = false;
      const watchdogInterval = setInterval(() => {
        fetchNativeSecurityState().then((state) => {
          if (!state) return;
          setNativeSecurity(state);
          if (state.hypervisor.is_vm) {
            handleViolationTriggered({
              id: `EVT-${Date.now()}`,
              examineeId: profile?.id || 'EX-UNKNOWN',
              examineeName: profile?.name || 'Candidate',
              timestampMs: Date.now(),
              formattedTime: new Date().toLocaleTimeString(),
              type: 'KEYBOARD_ANOMALY',
              severity: 'CRITICAL',
              description: `Hypervisor detected mid-session (${state.hypervisor.vendor_id}).`,
              metrics: {},
            });
          }
          const blacklisted = state.process_audit?.blacklisted_found || [];
          if (blacklisted.length > 0 && !flaggedProcesses) {
            flaggedProcesses = true;
            handleViolationTriggered({
              id: `EVT-${Date.now()}`,
              examineeId: profile?.id || 'EX-UNKNOWN',
              examineeName: profile?.name || 'Candidate',
              timestampMs: Date.now(),
              formattedTime: new Date().toLocaleTimeString(),
              type: 'KEYBOARD_ANOMALY',
              severity: 'CRITICAL',
              description: `Prohibited background process detected: ${blacklisted.map((p) => p.name).join(', ')}.`,
              metrics: {},
            });
          }
        });
      }, 10000);
      return () => {
        clearInterval(watchdogInterval);
        stopNativeKeyboardLockdown();
      };
    }
    stopNativeKeyboardLockdown();
  }, [stage, profile?.id, profile?.name]);

  const handleAuthenticated = async (user: AuthenticatedUser, exam: ExamDefinition, lkToken?: string) => {
    setEntryBlockReason(null);
    const isVm = nativeSecurity?.hypervisor.is_vm ?? false;
    const hasVirtualDrivers = nativeSecurity?.driver_audit.has_blacklisted_drivers ?? false;
    const pnpAudited = !hasVirtualDrivers;

    if (isVm) {
      setGatewayVerified(false);
      setEntryBlockReason(
        `CRITICAL_RISK_VM_DETECTED: Virtual machine hypervisor (${nativeSecurity?.hypervisor.vendor_id || 'Unknown'}) detected. Exam entry blocked.`
      );
      return;
    }

    if (hasVirtualDrivers) {
      const flagged = (nativeSecurity?.driver_audit.devices || [])
        .filter((d) => d.is_virtual)
        .map((d) => d.name)
        .join(', ');
      setGatewayVerified(false);
      setEntryBlockReason(
        `REJECTED_VIRTUAL_DRIVER_DETECTED: Prohibited virtual camera/audio driver(s) detected (${flagged || 'virtual device'}). Exam entry blocked.`
      );
      return;
    }

    const initialProfile: ExamineeProfile = {
      id: user.id,
      name: user.name,
      email: user.email,
      course: exam.course,
      examId: exam.id,
      face: {
        enrolledAt: Date.now(),
        embeddingVector512: [],
        faceMeshLandmarksCount: 468,
        yawPitchBaseline: { yaw: 0, pitch: 0 },
        status: 'PENDING',
      },
      voice: {
        enrolledAt: Date.now(),
        pitchBaselineHz: user.enrolled_pitch_hz || 140.0,
        spectralFingerprint: [],
        audioSampleDurationSec: 0,
        status: 'PENDING',
      },
      keystroke: {
        enrolledAt: Date.now(),
        averageDwellMs: user.enrolled_dwell_ms || 110.0,
        averageFlightMs: user.enrolled_flight_ms || 135.0,
        sampleCount: 0,
        status: 'PENDING',
      },
      isVmDetected: isVm,
      pnpAudited,
    };

    const verifyRes = await verifySessionWithGateway({
      sessionId: `SESS-${user.id.replace('EX-', '')}`,
      examineeId: user.id,
      examineeName: user.name,
      course: exam.course,
      examId: exam.id,
      deviceToken: isNativeKiosk ? `DEV-TAURI-${user.id}` : `DEV-WEB-${user.id}`,
      isVm,
    });

    if (verifyRes.status === 'DENIED') {
      setGatewayVerified(false);
      setEntryBlockReason(
        `Session verification denied by gateway (${verifyRes.error || 'ACCESS_DENIED_VM_DETECTED'}). Exam entry blocked.`
      );
      return;
    }

    setAuthUser(user);
    setSelectedExam(exam);
    setProfile(initialProfile);
    setViolations([]);
    setSecurityScore(100);
    setSubmissionId(undefined);
    setGatewayVerified(Boolean(verifyRes.sessionJwt));
    setLivekitToken(verifyRes.livekitToken || lkToken);
    setStage('ENROLLMENT');
  };

  const handleEnrollmentComplete = (updated: ExamineeProfile) => {
    setProfile(updated);
    setStage('EXAMINEE');
  };

  const handleSignOut = () => {
    setAuthToken(null);
    setAuthUser(null);
    setSelectedExam(null);
    setProfile(null);
    setLivekitToken(undefined);
    setGatewayVerified(false);
    setEntryBlockReason(null);
    setViolations([]);
    setSecurityScore(100);
    setStage('LOGIN');
  };

  const handleViolationTriggered = (evt: ViolationEvent) => {
    if (!profile) return;
    setViolations((prev) => [evt, ...prev]);
    setSecurityScore((prev) => Math.max(25, prev - 15));

    postTelemetryEvent({
      sessionId: `SESS-${profile.id.replace('EX-', '')}`,
      examineeId: profile.id,
      examineeName: profile.name,
      course: profile.course,
      eventType: evt.type,
      severity: evt.severity,
      description: evt.description,
      metrics: evt.metrics as Record<string, unknown>,
      timestampMs: evt.timestampMs,
    });
  };

  // Global Browser Lockdown Interceptors during Exam Stage
  useEffect(() => {
    if (stage !== 'EXAMINEE' || !profile) return;

    const handleContextMenu = (e: MouseEvent) => e.preventDefault();

    const handleKeyDown = (e: KeyboardEvent) => {
      if (
        e.key === 'PrintScreen' ||
        (e.altKey && e.key === 'Tab') ||
        e.key === 'Meta' ||
        e.key === 'F12' ||
        (e.ctrlKey && ['c', 'v', 'u', 'i'].includes(e.key.toLowerCase()))
      ) {
        e.preventDefault();
        e.stopPropagation();

        handleViolationTriggered({
          id: `EVT-${Date.now()}`,
          examineeId: profile.id,
          examineeName: profile.name,
          timestampMs: Date.now(),
          formattedTime: new Date().toLocaleTimeString(),
          type: 'KEYBOARD_ANOMALY',
          severity: 'HIGH',
          description: `Blocked forbidden shortcut attempt (${e.key}).`,
          metrics: { keystrokeAnomalyScore: 0.95 },
        });
      }
    };

    const handleVisibilityChange = () => {
      if (document.hidden) {
        handleViolationTriggered({
          id: `EVT-${Date.now()}`,
          examineeId: profile.id,
          examineeName: profile.name,
          timestampMs: Date.now(),
          formattedTime: new Date().toLocaleTimeString(),
          type: 'GAZE_STRAY',
          severity: 'CRITICAL',
          description: 'Candidate switched window/tab focus away from examination window.',
          metrics: { gazeYaw: 45.0, gazePitch: -30.0 },
        });
      }
    };

    window.addEventListener('contextmenu', handleContextMenu);
    window.addEventListener('keydown', handleKeyDown, true);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      window.removeEventListener('contextmenu', handleContextMenu);
      window.removeEventListener('keydown', handleKeyDown, true);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [stage, profile]);

  return (
    <div className="min-h-screen bg-[#0a0d14] text-slate-100 flex flex-col font-sans select-none">
      <Navbar
        stage={stage}
        user={authUser}
        systemSecurityScore={securityScore}
        isNativeKiosk={isNativeKiosk}
        onSignOut={handleSignOut}
      />

      <main className="flex-1 pb-12">
        <Suspense
          fallback={
            <div className="max-w-md mx-auto py-16 text-center text-xs font-mono text-slate-400">
              Loading examination module...
            </div>
          }
        >
          {stage === 'LOGIN' && (
            <>
              {entryBlockReason && (
                <div className="max-w-md mx-auto mt-6 px-4">
                  <div className="rounded-lg border border-rose-500/40 bg-rose-950/50 px-4 py-3 text-xs font-mono text-rose-200">
                    {entryBlockReason}
                  </div>
                </div>
              )}
              <CandidateLogin nativeSecurity={nativeSecurity} onAuthenticated={handleAuthenticated} />
            </>
          )}

          {stage === 'ENROLLMENT' && profile && (
            <BiometricEnrollment profile={profile} onEnrollmentComplete={handleEnrollmentComplete} />
          )}

          {stage === 'EXAMINEE' && profile && selectedExam && (
            <ExamineeConsole
              profile={profile}
              exam={selectedExam}
              livekitToken={livekitToken}
              onViolationTriggered={handleViolationTriggered}
              onExamSubmitted={(subId) => {
                setSubmissionId(subId);
                setStage('REPORT');
              }}
            />
          )}

          {stage === 'REPORT' && profile && (
            <PostExamReport
              profile={profile}
              violations={violations}
              integrityScore={securityScore}
              submissionId={submissionId}
              onSignOut={handleSignOut}
            />
          )}
        </Suspense>
      </main>

      <footer className="border-t border-slate-900 bg-[#07090f] py-4 text-center text-xs font-mono text-slate-500">
        ProctorGuard Secure Examination Client • {gatewayVerified ? 'Gateway Authenticated' : 'Pre-Session Gate'}
      </footer>
    </div>
  );
};
