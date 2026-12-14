import React from 'react';
import { ShieldCheck, Lock, LogOut, CheckCircle2 } from 'lucide-react';
import { AuthenticatedUser } from '../types/proctor';

export type CandidateStage = 'LOGIN' | 'ENROLLMENT' | 'EXAMINEE' | 'REPORT';

interface NavbarProps {
  stage: CandidateStage;
  user: AuthenticatedUser | null;
  systemSecurityScore: number;
  isNativeKiosk?: boolean;
  onSignOut?: () => void;
}

const STAGE_STEPS: { key: CandidateStage; label: string }[] = [
  { key: 'LOGIN', label: '1. Sign In' },
  { key: 'ENROLLMENT', label: '2. Identity Check' },
  { key: 'EXAMINEE', label: '3. Examination' },
  { key: 'REPORT', label: '4. Audit Receipt' },
];

export const Navbar: React.FC<NavbarProps> = ({
  stage,
  user,
  systemSecurityScore,
  isNativeKiosk = false,
  onSignOut,
}) => {
  const activeIdx = STAGE_STEPS.findIndex((s) => s.key === stage);

  return (
    <header className="sticky top-0 z-40 bg-[#0d121d]/95 backdrop-blur-md border-b border-slate-800 px-6 py-3 flex flex-wrap items-center justify-between shadow-xl gap-4">
      {/* Brand Identity */}
      <div className="flex items-center space-x-3">
        <div className="w-10 h-10 rounded-xl bg-gradient-to-tr from-cyan-500 via-indigo-500 to-emerald-400 p-0.5 shadow-lg shadow-cyan-500/20">
          <div className="w-full h-full bg-[#0a0d14] rounded-[10px] flex items-center justify-center">
            <ShieldCheck className="w-5 h-5 text-cyan-400" />
          </div>
        </div>
        <div>
          <div className="flex items-center space-x-2">
            <span className="font-extrabold text-xl tracking-tight text-white font-sans">
              Proctor<span className="text-cyan-400">Guard</span>
            </span>
            <span
              className={`text-[10px] font-mono px-2 py-0.5 rounded-full border ${
                isNativeKiosk
                  ? 'bg-emerald-950/80 text-emerald-300 border-emerald-800/50'
                  : 'bg-slate-900 text-cyan-300 border-slate-700'
              }`}
            >
              {isNativeKiosk ? 'NATIVE KIOSK' : 'SECURE EXAM CLIENT'}
            </span>
          </div>
          <p className="text-[11px] text-slate-400 font-mono">
            {isNativeKiosk ? 'OS Lockdown & Watchdog Active' : 'Authenticated Examination Session'}
          </p>
        </div>
      </div>

      {/* Linear Progress Stepper (Read-Only) */}
      <div className="flex items-center space-x-1.5 bg-slate-900/90 px-3 py-1.5 rounded-xl border border-slate-800">
        {STAGE_STEPS.map((step, idx) => {
          const isCurrent = step.key === stage;
          const isDone = idx < activeIdx;
          return (
            <div
              key={step.key}
              className={`flex items-center space-x-1 px-2.5 py-1 rounded-lg text-xs font-mono transition-colors ${
                isCurrent
                  ? 'bg-cyan-500/15 text-cyan-300 border border-cyan-500/40 font-bold'
                  : isDone
                  ? 'text-emerald-400'
                  : 'text-slate-500'
              }`}
            >
              {isDone && <CheckCircle2 className="w-3 h-3" />}
              <span>{step.label}</span>
            </div>
          );
        })}
      </div>

      {/* Candidate Identity & Security Status */}
      <div className="flex items-center space-x-3">
        {user && (
          <div className="text-right hidden sm:block">
            <div className="text-xs font-bold text-white">{user.name}</div>
            <div className="text-[10px] font-mono text-slate-400">{user.id}</div>
          </div>
        )}

        <div className="flex items-center space-x-2 bg-slate-900 px-3 py-1.5 rounded-xl border border-slate-800">
          <Lock className="w-3.5 h-3.5 text-emerald-400" />
          <div>
            <span className="text-[9px] font-mono text-slate-400 block uppercase leading-none">Integrity</span>
            <span className="text-xs font-bold font-mono text-emerald-400">{systemSecurityScore}%</span>
          </div>
        </div>

        {user && onSignOut && stage !== 'EXAMINEE' && (
          <button
            onClick={onSignOut}
            className="flex items-center space-x-1.5 px-3 py-1.5 rounded-xl bg-slate-900 hover:bg-slate-800 border border-slate-700 text-xs font-mono text-slate-300"
          >
            <LogOut className="w-3.5 h-3.5" />
            <span>Sign Out</span>
          </button>
        )}
      </div>
    </header>
  );
};
