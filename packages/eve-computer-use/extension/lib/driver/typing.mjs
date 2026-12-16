const DEMO_TYPING_SPEED = 1.2;
const MIN_DELAY_MS = 35;
const MAX_DELAY_MS = 220;

export function naturalTypingPlan(text) {
  const graphemes = [...new Intl.Segmenter().segment(text)].map(({ segment }) => segment);
  let state = hashText(text) || 1;
  return graphemes.map((grapheme, index) => {
    state = nextState(state);
    return {
      grapheme,
      delayMs: index === graphemes.length - 1 ? 0 : naturalDelay(grapheme, state),
    };
  });
}

function naturalDelay(grapheme, state) {
  const jitter = state / 0x1_0000_0000;
  const range = delayRange(grapheme);
  return Math.round((range.min + (range.max - range.min) * jitter) / DEMO_TYPING_SPEED);
}

function delayRange(grapheme) {
  if (/\s/u.test(grapheme)) return { min: 75, max: 125 };
  if (/[.!?]/u.test(grapheme)) return { min: 145, max: MAX_DELAY_MS };
  if (/[/|;&]/u.test(grapheme)) return { min: 105, max: 175 };
  if (/[-_=,:]/u.test(grapheme)) return { min: 70, max: 125 };
  return { min: MIN_DELAY_MS, max: 85 };
}

function hashText(text) {
  let hash = 2166136261;
  for (const character of text) {
    hash ^= character.codePointAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function nextState(state) {
  let value = state;
  value ^= value << 13;
  value ^= value >>> 17;
  value ^= value << 5;
  return value >>> 0;
}
