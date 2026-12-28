import React, { useState, useEffect } from 'react';
import {
  Search,
  GitCommit,
  ExternalLink,
  RefreshCw,
  ShieldCheck,
  LogOut,
  PlusCircle,
  MessageSquare,
  Users,
} from 'lucide-react';
import { EvidenceBundleModal } from './EvidenceBundleModal';
import { EvidenceBundle } from '../types/proctor';
import {
  analyzeCollusionWithNLP,
  BackendAnomalyState,
  createExam,
  ExamItem,
  fetchAppeals,
  fetchArchivedBundles,
  fetchEvidenceBundleFromBackend,
  fetchExams,
  fetchExamSubmissions,
  fetchFusionStates,
  fetchLiveKitTokenForRoom,
  GrievanceAppealItem,
  loginProctor,
  NlpCollusionPair,
  ProctorUser,
  resolveAppeal,
  setProctorToken,
  subscribeFusionSSE,
} from '../utils/api';

export const ExaminerDashboard: React.FC = () => {
  const [proctorUser, setProctorUser] = useState<ProctorUser | null>(null);
  const [livekitToken, setLivekitToken] = useState<string | undefined>(undefined);
  const [loginIdent, setLoginIdent] = useState('');
  const [loginPass, setLoginPass] = useState('');
  const [loginErr, setLoginErr] = useState<string | null>(null);
  const [loggingIn, setLoggingIn] = useState(false);

  const [sessions, setSessions] = useState<BackendAnomalyState[]>([]);
  const [filterThreat, setFilterThreat] = useState<'ALL' | 'CRITICAL' | 'SUSPICIOUS' | 'CLEAR'>('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [isLiveConnected, setIsLiveConnected] = useState(false);

  const [activeBundle, setActiveBundle] = useState<EvidenceBundle | null>(null);
  const [archivedBundleCount, setArchivedBundleCount] = useState<number>(0);
  const [viewMode, setViewMode] = useState<'GRID' | 'COLLUSION_GRAPH' | 'EXAMS' | 'APPEALS'>('GRID');

  // NLP Collusion State
  const [nlpPairs, setNlpPairs] = useState<NlpCollusionPair[]>([]);
  const [nlpScanStatus, setNlpScanStatus] = useState<string>('');
  const [subCount, setSubCount] = useState<number>(0);

  // Exams Manager State
  const [exams, setExams] = useState<ExamItem[]>([]);
  const [newCourse, setNewCourse] = useState('');
  const [newTitle, setNewTitle] = useState('');
  const [newPrompt, setNewPrompt] = useState('');
  const [examMsg, setExamMsg] = useState('');

  // Appeals State
  const [appeals, setAppeals] = useState<GrievanceAppealItem[]>([]);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoginErr(null);
    setLoggingIn(true);
    const res = await loginProctor(loginIdent.trim(), loginPass);
    setLoggingIn(false);
    if (!res.ok || !res.user) {
      setLoginErr(res.error || 'Authentication failed.');
      return;
    }
    setProctorUser(res.user);
    setLivekitToken(res.livekitToken);
  };

  const handleSignOut = () => {
    setProctorToken(null);
    setProctorUser(null);
    setSessions([]);
    setIsLiveConnected(false);
  };

  const mergeBackendState = (incoming: BackendAnomalyState[]) => {
    setSessions((prev) => {
      const map = new Map(prev.map((s) => [s.session_id, s]));
      for (const s of incoming) {
        map.set(s.session_id, s);
      }
      return Array.from(map.values()).sort((a, b) => b.last_update_ms - a.last_update_ms);
    });
  };

  const loadBackendData = async () => {
    if (!proctorUser) return;
    const { ok, states } = await fetchFusionStates();
    setIsLiveConnected(ok);
    if (ok) {
      setSessions(states);
    }
    const [exList, apList, subInfo] = await Promise.all([fetchExams(), fetchAppeals(), fetchExamSubmissions()]);
    setExams(exList);
    setAppeals(apList);
    setSubCount(subInfo.total);
  };

  useEffect(() => {
    if (!proctorUser) return;
    loadBackendData();
    const interval = setInterval(loadBackendData, 5000);
    const unsubscribe = subscribeFusionSSE((state) => {
      setIsLiveConnected(true);
      mergeBackendState([state]);
    });
    return () => {
      clearInterval(interval);
      unsubscribe();
    };
  }, [proctorUser?.id]);

  const filteredSessions = sessions.filter((s) => {
    const q = searchQuery.toLowerCase();
    const matchesSearch =
      s.examinee_name.toLowerCase().includes(q) ||
      s.examinee_id.toLowerCase().includes(q) ||
      s.session_id.toLowerCase().includes(q);
    const matchesThreat = filterThreat === 'ALL' || s.threat_status === filterThreat;
    return matchesSearch && matchesThreat;
  });

  const inspectBundle = async (sessionId: string) => {
    const [liveBundle, roomTok, archived] = await Promise.all([
      fetchEvidenceBundleFromBackend(sessionId),
      fetchLiveKitTokenForRoom(sessionId),
      fetchArchivedBundles(sessionId),
    ]);
    if (roomTok) setLivekitToken(roomTok);
    setArchivedBundleCount(archived.length);
    if (liveBundle) {
      setActiveBundle(liveBundle);
    }
  };

  const handleResolveAppeal = async (refId: string, status: 'APPROVED' | 'DISMISSED') => {
    const updated = await resolveAppeal(refId, status);
    if (!updated) return;
    setAppeals((prev) => prev.map((a) => (a.reference_id === refId ? { ...a, status: updated.status } : a)));
  };

  const runLiveNlpScan = async () => {
    setNlpScanStatus('Fetching candidate free-text submissions from API Gateway...');
    const { combined_texts, total } = await fetchExamSubmissions();
    setSubCount(total);
    const ids = Object.keys(combined_texts);
    if (ids.length < 2) {
      setNlpPairs([]);
      setNlpScanStatus(`Only ${ids.length} free-text submission(s) recorded. Need at least 2 examinee submissions to compare.`);
      return;
    }

    setNlpScanStatus(`Scanning ${ids.length} submission(s) via WordPiece + ONNX Transformer...`);
    const res = await analyzeCollusionWithNLP('EXAM-SUBMISSIONS', combined_texts);
    if (res) {
      setNlpPairs(res.flagged_collusion_pairs);
      setNlpScanStatus(
        `ONNX: ${res.onnx_active ? 'Active' : 'Offline'} • Tokenizer: ${res.tokenizer_active ? 'WordPiece' : 'Lexical'} • ${res.flagged_collusion_pairs.length} pair(s) flagged`
      );
    } else {
      setNlpScanStatus('NLP Collusion Worker unavailable through API Gateway.');
    }
  };

  const handleCreateExam = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newTitle.trim() || !newPrompt.trim()) return;
    setExamMsg('Creating examination...');
    const created = await createExam({
      course: newCourse.trim() || 'General Course',
      title: newTitle.trim(),
      duration_sec: 3600,
      questions: [
        {
          id: 'Q1',
          title: newTitle.trim(),
          type: 'ESSAY',
          prompt: newPrompt.trim(),
        },
      ],
    });
    if (created) {
      setExams((prev) => [created, ...prev]);
      setNewCourse('');
      setNewTitle('');
      setNewPrompt('');
      setExamMsg(`Published exam ${created.id}. Candidates can now sign in and take it.`);
    } else {
      setExamMsg('Failed to publish exam.');
    }
  };

  // Unauthenticated Proctor Login Gate
  if (!proctorUser) {
    return (
      <div className="max-w-md mx-auto py-16 px-4">
        <div className="glass-panel p-8 rounded-2xl border border-slate-800 shadow-2xl space-y-6">
          <div className="text-center space-y-2">
            <div className="w-12 h-12 mx-auto rounded-2xl bg-cyan-500/10 border border-cyan-500/30 flex items-center justify-center">
              <ShieldCheck className="w-6 h-6 text-cyan-400" />
            </div>
            <h1 className="text-2xl font-extrabold text-white">Examiner Command Sign In</h1>
            <p className="text-xs text-slate-400 font-mono">
              Proctor role authentication required to monitor live sessions and dispatch interventions.
            </p>
          </div>

          <form onSubmit={handleLogin} className="space-y-4">
            <div className="space-y-1">
              <label className="text-xs font-mono text-slate-400 block">Proctor Email or ID</label>
              <input
                type="text"
                required
                value={loginIdent}
                onChange={(e) => setLoginIdent(e.target.value)}
                placeholder="proctor@university.edu"
                className="w-full px-3.5 py-2.5 bg-slate-900 border border-slate-700 rounded-xl text-sm text-white focus:outline-none focus:border-cyan-500"
              />
            </div>

            <div className="space-y-1">
              <label className="text-xs font-mono text-slate-400 block">Password</label>
              <input
                type="password"
                required
                value={loginPass}
                onChange={(e) => setLoginPass(e.target.value)}
                placeholder="••••••••"
                className="w-full px-3.5 py-2.5 bg-slate-900 border border-slate-700 rounded-xl text-sm text-white focus:outline-none focus:border-cyan-500"
              />
            </div>

            {loginErr && (
              <div className="p-3 rounded-xl bg-rose-950/50 border border-rose-500/40 text-xs font-mono text-rose-300">
                {loginErr}
              </div>
            )}

            <button
              type="submit"
              disabled={loggingIn}
              className="w-full py-3 rounded-xl bg-gradient-to-r from-cyan-500 to-blue-600 font-bold text-sm text-white shadow-lg"
            >
              {loggingIn ? 'Authenticating...' : 'Access Proctor Dashboard'}
            </button>
          </form>
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-7xl mx-auto py-6 px-4 space-y-6">
      {/* Top Header */}
      <div className="flex flex-wrap items-center justify-between gap-4 glass-panel p-5 rounded-2xl border border-slate-800 shadow-xl">
        <div>
          <h1 className="text-xl font-extrabold text-white flex items-center gap-2.5">
            <span>ProctorGuard Examiner Control Center</span>
            <span
              className={`text-xs font-mono px-2.5 py-0.5 rounded flex items-center gap-1.5 ${
                isLiveConnected
                  ? 'bg-emerald-950 text-emerald-400 border border-emerald-800'
                  : 'bg-rose-950 text-rose-400 border border-rose-800'
              }`}
            >
              <span className={`w-2 h-2 rounded-full ${isLiveConnected ? 'bg-emerald-400 animate-pulse' : 'bg-rose-500'}`} />
              {isLiveConnected ? 'Gateway + Fusion Live' : 'Backend Offline'}
            </span>
          </h1>
          <p className="text-xs text-slate-400 font-mono mt-1">
            Signed in as {proctorUser.name} ({proctorUser.id}) • {sessions.length} live session(s)
          </p>
        </div>

        <div className="flex items-center flex-wrap gap-2">
          <button
            onClick={loadBackendData}
            title="Refresh"
            className="p-2 rounded-xl bg-slate-900 border border-slate-800 text-slate-400 hover:text-white"
          >
            <RefreshCw className="w-4 h-4" />
          </button>

          <div className="flex items-center space-x-1 bg-slate-900 p-1 rounded-xl border border-slate-800 text-xs font-mono">
            {[
              { id: 'GRID' as const, label: `Sessions (${sessions.length})` },
              { id: 'COLLUSION_GRAPH' as const, label: `Collusion Scan (${subCount})` },
              { id: 'EXAMS' as const, label: `Exams (${exams.length})` },
              { id: 'APPEALS' as const, label: `Appeals (${appeals.length})` },
            ].map((tab) => (
              <button
                key={tab.id}
                onClick={() => setViewMode(tab.id)}
                className={`px-3 py-1.5 rounded-lg font-bold transition-all ${
                  viewMode === tab.id ? 'bg-cyan-500 text-slate-950' : 'text-slate-400 hover:text-white'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <button
            onClick={handleSignOut}
            className="flex items-center space-x-1 px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-xs font-mono text-slate-300 hover:text-white"
          >
            <LogOut className="w-3.5 h-3.5" />
            <span>Sign Out</span>
          </button>
        </div>
      </div>

      {/* VIEW 1: LIVE SESSIONS */}
      {viewMode === 'GRID' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="relative flex-1 min-w-[240px]">
              <Search className="w-4 h-4 absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400" />
              <input
                type="text"
                placeholder="Search live examinees by ID, Session, or Name..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="w-full pl-10 pr-4 py-2 bg-slate-900 border border-slate-800 rounded-xl text-xs font-mono text-white focus:outline-none focus:border-cyan-500"
              />
            </div>

            <div className="flex items-center space-x-1.5">
              {(['ALL', 'CRITICAL', 'SUSPICIOUS', 'CLEAR'] as const).map((lvl) => (
                <button
                  key={lvl}
                  onClick={() => setFilterThreat(lvl)}
                  className={`px-3 py-1.5 rounded-lg text-xs font-mono font-bold ${
                    filterThreat === lvl ? 'bg-slate-800 text-white border border-slate-700' : 'text-slate-400 hover:text-white'
                  }`}
                >
                  {lvl}
                </button>
              ))}
            </div>
          </div>

          {filteredSessions.length === 0 ? (
            <div className="glass-panel p-12 rounded-2xl border border-slate-800 text-center space-y-2">
              <Users className="w-8 h-8 text-slate-500 mx-auto" />
              <h3 className="text-sm font-bold text-slate-200">No Active Examination Sessions</h3>
              <p className="text-xs font-mono text-slate-400">
                Candidates will appear automatically here via SSE once they sign in and launch an examination.
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4">
              {filteredSessions.map((s) => (
                <div
                  key={s.session_id}
                  onClick={() => inspectBundle(s.session_id)}
                  className="glass-panel p-4 rounded-xl border border-slate-800 hover:border-cyan-500/50 transition-all cursor-pointer space-y-3"
                >
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-mono text-cyan-400">{s.examinee_id}</span>
                    <span
                      className={`px-2 py-0.5 rounded-full text-[10px] font-mono font-bold ${
                        s.threat_status === 'CRITICAL'
                          ? 'bg-rose-500/20 text-rose-400 border border-rose-500/30'
                          : s.threat_status === 'SUSPICIOUS'
                          ? 'bg-amber-500/20 text-amber-400 border border-amber-500/30'
                          : 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/30'
                      }`}
                    >
                      {s.threat_status} ({Math.round(s.risk_score * 100)}%)
                    </span>
                  </div>

                  <div>
                    <h3 className="font-bold text-sm text-white">{s.examinee_name}</h3>
                    <div className="text-[10px] font-mono text-slate-400 mt-1 space-y-0.5">
                      <div>• Session: {s.session_id}</div>
                      <div>• Course: {s.course}</div>
                      <div>• Events Logged: {s.events.length}</div>
                    </div>
                  </div>

                  <div className="pt-2 border-t border-slate-800/80 flex items-center justify-between text-[11px] font-mono text-cyan-400">
                    <span>Inspect Evidence &amp; Intervene</span>
                    <ExternalLink className="w-3.5 h-3.5" />
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* VIEW 2: LIVE DEBERTA COLLUSION SCANNER */}
      {viewMode === 'COLLUSION_GRAPH' && (
        <div className="glass-panel p-6 rounded-2xl border border-slate-800 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div>
              <h2 className="text-lg font-bold text-white flex items-center gap-2">
                <GitCommit className="w-5 h-5 text-rose-400" />
                <span>Cross-Examinee Collusion Screening (ONNX Transformer + WordPiece)</span>
              </h2>
              <p className="text-xs text-slate-400 font-mono">
                Compares submitted essay and short-answer responses stored in API Gateway / PostgreSQL.
              </p>
            </div>
            <button
              onClick={runLiveNlpScan}
              className="px-4 py-2 bg-cyan-500 hover:bg-cyan-400 text-slate-950 rounded-xl text-xs font-mono font-bold"
            >
              Scan Submitted Answers Now
            </button>
          </div>

          {nlpScanStatus && (
            <div className="text-xs font-mono text-cyan-300 bg-cyan-950/40 border border-cyan-800/60 px-3.5 py-2 rounded-lg">
              {nlpScanStatus}
            </div>
          )}

          {nlpPairs.length > 0 && (
            <div className="space-y-2">
              {nlpPairs.map((pair, idx) => (
                <div key={idx} className="p-4 bg-slate-950 rounded-xl border border-rose-500/30 flex items-center justify-between">
                  <div className="space-y-1">
                    <div className="flex items-center space-x-2 text-xs font-mono font-bold">
                      <span className="text-rose-400">{pair.examinee_a}</span>
                      <span className="text-slate-500">&lt;--&gt;</span>
                      <span className="text-rose-400">{pair.examinee_b}</span>
                    </div>
                    <p className="text-xs text-slate-300">{pair.text_a_snippet}</p>
                  </div>
                  <div className="flex items-center space-x-4">
                    <span className="text-lg font-extrabold text-rose-400 font-mono">
                      {(pair.similarity_score * 100).toFixed(1)}%
                    </span>
                    <button
                      onClick={() => inspectBundle(`SESS-${pair.examinee_a.replace('EX-', '')}`)}
                      className="px-3 py-1.5 rounded-lg bg-rose-500/20 text-rose-300 border border-rose-500/40 text-xs font-mono font-bold"
                    >
                      Inspect
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* VIEW 3: EXAM MANAGEMENT */}
      {viewMode === 'EXAMS' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <div className="glass-panel p-6 rounded-2xl border border-slate-800 space-y-4">
            <h2 className="text-base font-bold text-white flex items-center gap-2">
              <PlusCircle className="w-5 h-5 text-cyan-400" />
              <span>Publish New Examination</span>
            </h2>
            <form onSubmit={handleCreateExam} className="space-y-3 text-xs font-mono">
              <input
                type="text"
                placeholder="Course (e.g. CS-502 Cloud Architecture)"
                value={newCourse}
                onChange={(e) => setNewCourse(e.target.value)}
                className="w-full px-3.5 py-2.5 bg-slate-900 border border-slate-700 rounded-xl text-white"
              />
              <input
                type="text"
                required
                placeholder="Exam Title (e.g. Midterm Assessment)"
                value={newTitle}
                onChange={(e) => setNewTitle(e.target.value)}
                className="w-full px-3.5 py-2.5 bg-slate-900 border border-slate-700 rounded-xl text-white"
              />
              <textarea
                rows={4}
                required
                placeholder="Essay Question Prompt..."
                value={newPrompt}
                onChange={(e) => setNewPrompt(e.target.value)}
                className="w-full px-3.5 py-2.5 bg-slate-900 border border-slate-700 rounded-xl text-white"
              />
              <button type="submit" className="px-4 py-2.5 bg-cyan-500 text-slate-950 font-bold rounded-xl">
                Publish Exam
              </button>
              {examMsg && <div className="text-emerald-400 pt-1">{examMsg}</div>}
            </form>
          </div>

          <div className="glass-panel p-6 rounded-2xl border border-slate-800 space-y-3">
            <h2 className="text-base font-bold text-white">Published Examinations ({exams.length})</h2>
            {exams.map((ex) => (
              <div key={ex.id} className="p-3.5 bg-slate-950 rounded-xl border border-slate-800 text-xs font-mono space-y-1">
                <div className="text-cyan-400 font-bold">{ex.id} • {ex.course}</div>
                <div className="text-white text-sm font-sans font-bold">{ex.title}</div>
                <div className="text-slate-400">{ex.questions.length} question(s) • {Math.round(ex.duration_sec / 60)} min</div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* VIEW 4: GRIEVANCE APPEALS */}
      {viewMode === 'APPEALS' && (
        <div className="glass-panel p-6 rounded-2xl border border-slate-800 space-y-4">
          <h2 className="text-base font-bold text-white flex items-center gap-2">
            <MessageSquare className="w-5 h-5 text-indigo-400" />
            <span>Submitted Candidate Grievance Appeals ({appeals.length})</span>
          </h2>
          {appeals.length === 0 ? (
            <p className="text-xs font-mono text-slate-400">No candidate appeals submitted yet.</p>
          ) : (
            <div className="space-y-3">
              {appeals.map((a) => (
                <div key={a.reference_id} className="p-4 bg-slate-950 rounded-xl border border-slate-800 space-y-2 text-xs font-mono">
                  <div className="flex flex-wrap justify-between items-center gap-2">
                    <span className="text-cyan-400 font-bold">
                      #{a.reference_id} • {a.examinee_name || a.examinee_id} ({a.session_id})
                    </span>
                    <div className="flex items-center space-x-2">
                      <span
                        className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                          a.status === 'APPROVED'
                            ? 'bg-emerald-500/20 text-emerald-400'
                            : a.status === 'DISMISSED'
                            ? 'bg-rose-500/20 text-rose-400'
                            : 'bg-amber-500/20 text-amber-400'
                        }`}
                      >
                        {a.status || 'SUBMITTED'}
                      </span>
                      <span className="text-slate-400">{new Date(a.submitted_at_ms).toLocaleString()}</span>
                    </div>
                  </div>
                  <p className="text-slate-200 font-sans text-sm pt-1">{a.appeal_text}</p>
                  <div className="flex items-center space-x-2 pt-2 border-t border-slate-900">
                    <button
                      onClick={() => handleResolveAppeal(a.reference_id, 'APPROVED')}
                      disabled={a.status === 'APPROVED'}
                      className="px-3 py-1 rounded bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-300 border border-emerald-500/30 disabled:opacity-40"
                    >
                      Approve Dispute
                    </button>
                    <button
                      onClick={() => handleResolveAppeal(a.reference_id, 'DISMISSED')}
                      disabled={a.status === 'DISMISSED'}
                      className="px-3 py-1 rounded bg-rose-500/15 hover:bg-rose-500/25 text-rose-300 border border-rose-500/30 disabled:opacity-40"
                    >
                      Dismiss Dispute
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {activeBundle && (
        <EvidenceBundleModal
          bundle={activeBundle}
          livekitToken={livekitToken}
          examinerId={proctorUser.id}
          archivedBundleCount={archivedBundleCount}
          onClose={() => setActiveBundle(null)}
        />
      )}
    </div>
  );
};
