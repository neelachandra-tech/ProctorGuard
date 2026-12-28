// 1. Keystroke Dynamics Distance Metric
export function evaluateKeystrokeDynamics(
  currentDwellMs: number,
  currentFlightMs: number,
  baselineDwellMs: number,
  baselineFlightMs: number
): { score: number; isAnomaly: boolean } {
  const dwellDiff = Math.abs(currentDwellMs - baselineDwellMs) / (baselineDwellMs + 1);
  const flightDiff = Math.abs(currentFlightMs - baselineFlightMs) / (baselineFlightMs + 1);

  const rawScore = dwellDiff * 0.6 + flightDiff * 0.4;
  const score = Math.min(1.0, Math.max(0.0, rawScore));
  const isAnomaly = score > 0.65;

  return { score, isAnomaly };
}

// 2. Gaze Vector Angle Projection
export function computeGazeDirection(yawDeg: number, pitchDeg: number): {
  target: string;
  isStray: boolean;
  color: string;
} {
  const absYaw = Math.abs(yawDeg);

  if (absYaw > 25) {
    const dir = yawDeg > 0 ? 'RIGHT OFF-SCREEN' : 'LEFT OFF-SCREEN';
    return { target: `LOOKING ${dir}`, isStray: true, color: 'text-amber-400' };
  }
  if (pitchDeg < -20) {
    return { target: 'LOOKING DOWN (DESK / PHONE)', isStray: true, color: 'text-rose-400' };
  }
  if (pitchDeg > 20) {
    return { target: 'LOOKING UP (CEILING)', isStray: true, color: 'text-amber-400' };
  }

  return { target: 'CENTER SCREEN (FOCUSED)', isStray: false, color: 'text-emerald-400' };
}

// 3. Audio Whisper & Pitch Analyzer
export function analyzeAudioSpectrum(fftBins: number[], enrolledPitchHz: number): {
  isSpeech: boolean;
  isWhisper: boolean;
  isSecondSpeaker: boolean;
  detectedPitchHz: number;
} {
  const sum = fftBins.reduce((a, b) => a + b, 0);
  const avg = sum / (fftBins.length || 1);
  const isSpeech = avg > 12;

  // Whisper ratio (bins 2-8 ratio vs total bins, epsilon = 1e-7)
  const lowBinsEnergy = fftBins.slice(2, 8).reduce((a, b) => a + b, 0);
  const whisperRatio = lowBinsEnergy / (sum + 1e-7);
  const isWhisper = isSpeech && whisperRatio > 0.65 && avg < 30;

  // Pitch calculation
  const maxIdx = fftBins.indexOf(Math.max(...fftBins));
  const detectedPitchHz = Math.round(maxIdx * 45 + 90);
  const pitchDelta = Math.abs(detectedPitchHz - enrolledPitchHz);
  const isSecondSpeaker = isSpeech && !isWhisper && pitchDelta > 80;

  return { isSpeech, isWhisper, isSecondSpeaker, detectedPitchHz };
}

// 4. SHA-256 Hash Generator for Cryptographic Audit Trail
export async function generateAuditHash(payload: string): Promise<string> {
  const encoder = new TextEncoder();
  const data = encoder.encode(payload + Date.now().toString());
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return '0x' + hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
}
