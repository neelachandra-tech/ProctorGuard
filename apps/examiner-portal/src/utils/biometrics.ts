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
  const isAnomaly = score > 0.45;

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
