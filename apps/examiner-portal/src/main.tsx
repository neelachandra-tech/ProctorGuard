import React from 'react';
import ReactDOM from 'react-dom/client';
import { ExaminerDashboard } from './components/ExaminerDashboard';
import './index.css';

export const ExaminerPortalStandaloneApp: React.FC = () => {
  return (
    <div className="min-h-screen bg-[#0a0d14] text-slate-100 font-sans flex flex-col">
      <main className="flex-1">
        <ExaminerDashboard />
      </main>
    </div>
  );
};

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ExaminerPortalStandaloneApp />
  </React.StrictMode>
);
