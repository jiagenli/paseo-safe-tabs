const MIN_TAB_WIDTH = 64;
const MAX_TAB_WIDTH = 160;

/** Paseo 0.23.2 caps the outer flex item and falls back to scrolling below 64px. */
export function computeVisibleFlexSlotMaxWidth(
  visibleCount: number,
  availableWidth: number,
): { maxWidth: number; requiresHorizontalScroll: boolean } {
  if (!Number.isFinite(visibleCount) || visibleCount <= 0) {
    return { maxWidth: MAX_TAB_WIDTH, requiresHorizontalScroll: false };
  }
  const available = Number.isFinite(availableWidth) ? Math.max(0, availableWidth) : 0;
  const perTab = Math.floor(available / visibleCount);
  const requiresHorizontalScroll = perTab < MIN_TAB_WIDTH;
  return {
    maxWidth: requiresHorizontalScroll ? MAX_TAB_WIDTH : Math.min(MAX_TAB_WIDTH, perTab),
    requiresHorizontalScroll,
  };
}

/** availableWidth excludes row padding, tab margins and the inline new-tab button. */
export function computeVisibleTabWidths(
  labelWidths: readonly number[],
  availableWidth: number,
): { widths: number[]; requiresHorizontalScroll: boolean } {
  const available = Number.isFinite(availableWidth) ? Math.max(0, availableWidth) : 0;
  // Paseo adds 34px of icon/padding and 4px of label breathing room.
  const desired = labelWidths.map((width) =>
    Math.min(MAX_TAB_WIDTH, Math.max(MIN_TAB_WIDTH, 38 + (Number.isFinite(width) ? Math.max(0, width) : 0))),
  );
  const minimum = MIN_TAB_WIDTH * desired.length;
  const total = desired.reduce((sum, width) => sum + width, 0);
  const requiresHorizontalScroll = available < minimum;
  if (requiresHorizontalScroll || desired.reduce((sum, width) => sum + Math.round(width), 0) <= available) {
    return { widths: desired.map(Math.round), requiresHorizontalScroll };
  }
  const ratio = total > available ? (total - available) / (total - minimum) : 0;
  const scaled = desired.map((width) => width - (width - MIN_TAB_WIDTH) * ratio);
  const widths = scaled.map(Math.floor);
  // Native rounding can exceed the viewport by several pixels. Keep the same
  // proportions, distributing only the pixels that actually fit.
  let remaining = Math.floor(Math.min(available, total)) - widths.reduce((sum, width) => sum + width, 0);
  const order = scaled.map((width, index) => ({ index, fraction: width - widths[index]! }))
    .sort((a, b) => b.fraction - a.fraction);
  for (const { index } of order) {
    if (remaining-- <= 0) break;
    widths[index]! += 1;
  }
  return { widths, requiresHorizontalScroll: false };
}
