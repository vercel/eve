const MAX_GROUNDING_ELEMENTS = 80;

export function selectGroundingElements(elements, screen = { width: 1920, height: 1080 }) {
  return elements
    .filter((element) => isVisibleLabeledElement(element, screen))
    .slice(0, MAX_GROUNDING_ELEMENTS);
}

function isVisibleLabeledElement(value, screen) {
  if (typeof value !== "object" || value === null) return false;
  const element = value;
  const frame = element.frame;
  if (typeof element.label !== "string" || element.label.trim().length === 0) return false;
  if (typeof frame !== "object" || frame === null) return false;
  if (
    !Number.isFinite(frame.x) ||
    !Number.isFinite(frame.y) ||
    !Number.isFinite(frame.w) ||
    !Number.isFinite(frame.h)
  ) {
    return false;
  }

  const x = frame.x;
  const y = frame.y;
  const width = frame.w;
  const height = frame.h;
  return (
    width > 0 &&
    height > 0 &&
    x < screen.width &&
    y < screen.height &&
    x + width > 0 &&
    y + height > 0
  );
}
