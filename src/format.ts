export function validNumber(value: unknown): value is number {
  return typeof value === 'number' && value >= 0 && value < 1e30;
}

// Keep Python's ties-to-even rounding for exact half tenths. Values ending
// in .25 round down, while .75 already rounds up with toFixed.
export function oneDecimal(value: number): string {
  return value % 1 === 0.25 ? Math.floor(value) + '.2' : value.toFixed(1);
}

const units = [[1e9, 'B'], [1e6, 'M'], [1e3, 'k']] as const;

export function tokens(value: number): string {
  for (const [unit, suffix] of units) {
    if (value >= unit) return oneDecimal(value / unit).replace(/\.0$/, '') + suffix;
  }
  return String(Math.trunc(value));
}

// Turn counters truncate to tenths, unlike the rounded context size.
export function turnCount(value: number): string {
  for (const [unit, suffix] of units) {
    if (value >= unit) {
      const tenth = Math.floor(10 * (value % unit) / unit);
      return Math.floor(value / unit) + (tenth ? '.' + tenth : '') + suffix.toLowerCase();
    }
  }
  return String(value);
}

// Six significant digits, matching the previous :g percentage format.
export function percentage(value: number): string {
  if (value === 0) return '0';
  const places = 5 - Math.floor(Math.log10(value));
  // Exact binary ties at N decimal places are half-integers after scaling by
  // 2^N. Remove the half only when the preceding digit is even.
  const tieDown = places >= 0 && (value * 2 ** places) % 2 === 0.5;
  const rounded = tieDown ? Math.floor(value * 10 ** places) / 10 ** places : Number(value.toPrecision(6));
  if (rounded >= 1e6 || (rounded > 0 && rounded < 1e-4)) {
    return rounded.toExponential().replace(/e([+-])(\d)$/, 'e$10$2');
  }
  return String(rounded);
}

export function countdown(stamp: number, now: number): string {
  const minutes = Math.max(0, Math.ceil((stamp - now) / 60));
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  if (days) return `${days}d` + (hours % 24 ? ` ${hours % 24}h` : '');
  if (hours) return `${hours}h` + (minutes % 60 ? ` ${minutes % 60}m` : '');
  return minutes ? `${minutes}m` : 'now';
}
