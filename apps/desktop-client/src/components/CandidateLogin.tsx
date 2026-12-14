import React, { useState } from 'react';
import { ShieldCheck, Lock, UserPlus, LogIn, AlertTriangle, BookOpen, Cpu } from 'lucide-react';
import { AuthenticatedUser, ExamDefinition } from '../types/proctor';
import { loginCandidate, registerCandidate, fetchAvailableExams } from '../utils/api';
import { NativeSystemSecurityState } from '../utils/tauriBridge';

interface CandidateLoginProps {
  nativeSecurity: NativeSystemSecurityState | null;
  onAuthenticated: (user: AuthenticatedUser, exam: ExamDefinition, livekitToken?: string) => void;
}

export const CandidateLogin: React.FC<CandidateLoginProps> = ({ nativeSecurity, onAuthenticated }) => {
  const [mode, setMode] = useState<'LOGIN' | 'REGISTER'>('LOGIN');
  const [name, setName] = useState('');
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const [authenticatedUser, setAuthenticatedUser] = useState<AuthenticatedUser | null>(null);
  const [livekitToken, setLivekitToken] = useState<string | undefined>(undefined);
  const [exams, setExams] = useState<ExamDefinition[]>([]);
  const [selectedExamId, setSelectedExamId] = useState<string>('');

  const vmBlocked = nativeSecurity?.hypervisor?.is_vm === true;
  const blacklistedRunning = (nativeSecurity?.process_audit?.blacklisted_found?.length || 0) > 0;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (loading) return;
    setError(null);
    setLoading(true);

    if (mode === 'LOGIN') {
      const res = await loginCandidate(identifier.trim(), password);
      if (!res.ok || !res.user) {
        setError(res.error || 'Authentication failed.');
        setLoading(false);
        return;
      }
      setAuthenticatedUser(res.user);
      setLivekitToken(res.livekitToken);
      const list = await fetchAvailableExams();
      setExams(list);
      if (list.length > 0) setSelectedExamId(list[0].id);
      setLoading(false);
    } else {
      const res = await registerCandidate(name.trim(), identifier.trim(), password);
      if (!res.ok || !res.user) {
        setError(res.error || 'Registration failed.');
        setLoading(false);
        return;
      }
      setAuthenticatedUser(res.user);
      const list = await fetchAvailableExams();
      setExams(list);
      if (list.length > 0) setSelectedExamId(list[0].id);
      setLoading(false);
    }
  };

  const handleLaunchVerification = () => {
    if (!authenticatedUser) return;
    const chosen = exams.find((x) => x.id === selectedExamId) || exams[0];
    if (!chosen) {
      setError('No scheduled examination available on server.');
      return;
    }
    onAuthenticated(authenticatedUser, chosen, livekitToken);
  };

  return (
    <div className="max-w-md mx-auto py-12 px-4 space-y-6">
      <div className="glass-panel p-8 rounded-2xl border border-slate-800 shadow-2xl space-y-6">
        <div className="text-center space-y-2">
          <div className="w-12 h-12 mx-auto rounded-2xl bg-cyan-500/10 border border-cyan-500/30 flex items-center justify-center">
            <ShieldCheck className="w-6 h-6 text-cyan-400" />
          </div>
          <h1 className="text-2xl font-extrabold text-white">Candidate Examination Sign In</h1>
          <p className="text-xs text-slate-400 font-mono">
            Authenticate with your institutional credentials to begin identity verification and launch your exam.
          </p>
        </div>

        {(vmBlocked || blacklistedRunning) && (
          <div className="p-3 rounded-xl bg-rose-950/50 border border-rose-500/40 text-xs font-mono text-rose-300 flex items-start space-x-2">
            <AlertTriangle className="w-4 h-4 flex-shrink-0 mt-0.5 text-rose-400" />
            <div>
              {vmBlocked && <div>Virtual Machine detected ({nativeSecurity?.hypervisor.vendor_id}). Physical hardware required.</div>}
              {blacklistedRunning && (
                <div>
                  Prohibited background applications running:{' '}
                  {nativeSecurity?.process_audit?.blacklisted_found.map((p) => p.name).join(', ')}
                </div>
              )}
            </div>
          </div>
        )}

        {nativeSecurity && !vmBlocked && !blacklistedRunning && (
          <div className="p-3 rounded-xl bg-emerald-950/30 border border-emerald-500/30 text-[11px] font-mono text-emerald-300 flex items-center space-x-2">
            <Cpu className="w-4 h-4 text-emerald-400 flex-shrink-0" />
            <span>Environment Check Passed ({nativeSecurity.hypervisor.vendor_id})</span>
          </div>
        )}

        {!authenticatedUser ? (
          <>
            <div className="grid grid-cols-2 bg-slate-900 p-1 rounded-xl border border-slate-800 text-xs font-mono">
              <button
                type="button"
                onClick={() => {
                  setMode('LOGIN');
                  setError(null);
                }}
                className={`py-2 rounded-lg font-bold transition-colors ${
                  mode === 'LOGIN' ? 'bg-cyan-500 text-slate-950' : 'text-slate-400 hover:text-white'
                }`}
              >
                Sign In
              </button>
              <button
                type="button"
                onClick={() => {
                  setMode('REGISTER');
                  setError(null);
                }}
                className={`py-2 rounded-lg font-bold transition-colors ${
                  mode === 'REGISTER' ? 'bg-cyan-500 text-slate-950' : 'text-slate-400 hover:text-white'
                }`}
              >
                Register Candidate
              </button>
            </div>

            <form onSubmit={handleSubmit} className="space-y-4">
              {mode === 'REGISTER' && (
                <div className="space-y-1">
                  <label className="text-xs font-mono text-slate-400 block">Full Name</label>
                  <input
                    type="text"
                    required
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="Alex Rivera"
                    className="w-full px-3.5 py-2.5 bg-slate-900 border border-slate-700 rounded-xl text-sm text-white focus:outline-none focus:border-cyan-500"
                  />
                </div>
              )}

              <div className="space-y-1">
                <label className="text-xs font-mono text-slate-400 block">
                  {mode === 'LOGIN' ? 'University Email or Candidate ID' : 'University Email'}
                </label>
                <input
                  type="text"
                  required
                  value={identifier}
                  onChange={(e) => setIdentifier(e.target.value)}
                  placeholder="alex.rivera@university.edu"
                  className="w-full px-3.5 py-2.5 bg-slate-900 border border-slate-700 rounded-xl text-sm text-white focus:outline-none focus:border-cyan-500"
                />
              </div>

              <div className="space-y-1">
                <label className="text-xs font-mono text-slate-400 block">Password</label>
                <input
                  type="password"
                  required
                  minLength={6}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="••••••••"
                  className="w-full px-3.5 py-2.5 bg-slate-900 border border-slate-700 rounded-xl text-sm text-white focus:outline-none focus:border-cyan-500"
                />
              </div>

              {error && (
                <div className="p-3 rounded-xl bg-rose-950/50 border border-rose-500/40 text-xs font-mono text-rose-300">
                  {error}
                </div>
              )}

              <button
                type="submit"
                disabled={loading}
                className="w-full py-3 rounded-xl bg-gradient-to-r from-cyan-500 to-blue-600 font-bold text-sm text-white shadow-lg shadow-cyan-500/20 hover:opacity-95 disabled:opacity-50 flex items-center justify-center space-x-2"
              >
                {mode === 'LOGIN' ? <LogIn className="w-4 h-4" /> : <UserPlus className="w-4 h-4" />}
                <span>{loading ? 'Authenticating...' : mode === 'LOGIN' ? 'Authenticate' : 'Create Account'}</span>
              </button>
            </form>
          </>
        ) : (
          <div className="space-y-4">
            <div className="p-3.5 rounded-xl bg-slate-900 border border-slate-800 text-xs font-mono space-y-1">
              <div className="text-emerald-400 font-bold">Signed in as {authenticatedUser.name}</div>
              <div className="text-slate-400">
                ID: {authenticatedUser.id} • {authenticatedUser.email}
              </div>
            </div>

            <div className="space-y-2">
              <label className="text-xs font-mono text-slate-400 flex items-center space-x-1.5">
                <BookOpen className="w-3.5 h-3.5 text-cyan-400" />
                <span>Select Scheduled Examination</span>
              </label>
              {exams.length === 0 ? (
                <div className="p-3 rounded-xl bg-amber-950/40 border border-amber-500/40 text-xs font-mono text-amber-300">
                  No examinations currently published by your institution.
                </div>
              ) : (
                <select
                  value={selectedExamId}
                  onChange={(e) => setSelectedExamId(e.target.value)}
                  className="w-full px-3.5 py-2.5 bg-slate-900 border border-slate-700 rounded-xl text-sm text-white focus:outline-none focus:border-cyan-500"
                >
                  {exams.map((ex) => (
                    <option key={ex.id} value={ex.id}>
                      {ex.title} ({Math.round(ex.duration_sec / 60)} min • {ex.questions.length} Qs)
                    </option>
                  ))}
                </select>
              )}
            </div>

            {error && (
              <div className="p-3 rounded-xl bg-rose-950/50 border border-rose-500/40 text-xs font-mono text-rose-300">
                {error}
              </div>
            )}

            <button
              onClick={handleLaunchVerification}
              disabled={exams.length === 0 || vmBlocked}
              className="w-full py-3 rounded-xl bg-gradient-to-r from-emerald-500 to-cyan-500 font-extrabold text-sm text-slate-950 shadow-xl disabled:opacity-40 flex items-center justify-center space-x-2"
            >
              <Lock className="w-4 h-4" />
              <span>Proceed to Biometric Verification</span>
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
