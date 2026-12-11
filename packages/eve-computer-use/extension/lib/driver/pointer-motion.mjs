const FRAME_MS = 16;

export function pointerMotionPlan(start, end, options = {}) {
  const style = options.style ?? "natural";
  const distance = Math.hypot(end.x - start.x, end.y - start.y);
  const durationMs = options.durationMs ?? naturalDuration(distance, style);
  if (distance < 2 || durationMs === 0) {
    return { phases: [[{ ...end, delayMs: 0 }]], settleMs: 0 };
  }

  if (style === "precision" && distance >= 120) {
    const ratio = 0.92 + deterministicUnit(start, end, 7) * 0.04;
    const undershoot = {
      x: Math.round(start.x + (end.x - start.x) * ratio),
      y: Math.round(start.y + (end.y - start.y) * ratio),
    };
    const firstDuration = Math.round(durationMs * 0.62);
    return {
      phases: [
        bezierPhase(start, undershoot, firstDuration, "natural", 11),
        bezierPhase(undershoot, end, durationMs - firstDuration, "precision", 23),
      ],
      settleMs: 0,
    };
  }

  return {
    phases: [bezierPhase(start, end, durationMs, style, 17)],
    settleMs: style === "natural" ? 15 + Math.round(deterministicUnit(start, end, 31) * 15) : 0,
  };
}

function bezierPhase(start, end, durationMs, style, salt) {
  const distance = Math.hypot(end.x - start.x, end.y - start.y);
  const steps = Math.max(2, Math.min(60, Math.round(durationMs / FRAME_MS)));
  const perpendicular = unitPerpendicular(start, end);
  const bendLimit = style === "precision" ? 8 : Math.min(70, distance * 0.09);
  const bend = (deterministicUnit(start, end, salt) * 2 - 1) * bendLimit;
  const c1 = {
    x: start.x + (end.x - start.x) * 0.28 + perpendicular.x * bend,
    y: start.y + (end.y - start.y) * 0.28 + perpendicular.y * bend,
  };
  const c2 = {
    x: start.x + (end.x - start.x) * 0.76 + perpendicular.x * bend * 0.65,
    y: start.y + (end.y - start.y) * 0.76 + perpendicular.y * bend * 0.65,
  };
  const delayMs = durationMs / steps;
  return Array.from({ length: steps }, (_, index) => {
    const progress = (index + 1) / steps;
    const t = 1 - (1 - progress) ** 2.35;
    const point = cubicBezier(start, c1, c2, end, t);
    return {
      x: index === steps - 1 ? end.x : Math.round(point.x),
      y: index === steps - 1 ? end.y : Math.round(point.y),
      delayMs: index === steps - 1 ? 0 : delayMs,
    };
  });
}

function cubicBezier(start, c1, c2, end, t) {
  const inverse = 1 - t;
  return {
    x:
      inverse ** 3 * start.x +
      3 * inverse ** 2 * t * c1.x +
      3 * inverse * t ** 2 * c2.x +
      t ** 3 * end.x,
    y:
      inverse ** 3 * start.y +
      3 * inverse ** 2 * t * c1.y +
      3 * inverse * t ** 2 * c2.y +
      t ** 3 * end.y,
  };
}

function naturalDuration(distance, style) {
  const base = style === "precision" ? 150 : 110;
  const scale = style === "precision" ? 0.35 : 0.28;
  const minimum = style === "precision" ? 180 : 140;
  const maximum = style === "precision" ? 650 : 550;
  return Math.round(Math.min(maximum, Math.max(minimum, base + distance * scale)));
}

function unitPerpendicular(start, end) {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const length = Math.hypot(dx, dy) || 1;
  return { x: -dy / length, y: dx / length };
}

function deterministicUnit(start, end, salt) {
  let value =
    (Math.imul(Math.round(start.x), 73_856_093) ^
      Math.imul(Math.round(start.y), 19_349_663) ^
      Math.imul(Math.round(end.x), 83_492_791) ^
      Math.imul(Math.round(end.y), 2_654_435_761) ^
      salt) >>>
    0;
  value ^= value << 13;
  value ^= value >>> 17;
  value ^= value << 5;
  return (value >>> 0) / 0x1_0000_0000;
}
