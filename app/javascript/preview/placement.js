// Where the floating details panel goes relative to the hovered poster.
//
// Pure geometry so it can be tested without a DOM: the panel sits beside the
// poster (right first, then left), top-aligned with it and clamped inside the
// viewport. When neither side has room (narrow windows), it is centred over
// the poster instead; the pointer is then on the panel, which keeps it open.
export function placePreview({ anchor, panel, viewport, gap = 12, margin = 12 }) {
  const clamp = (value, min, max) => Math.max(min, Math.min(value, max))

  let side
  let left
  if (anchor.right + gap + panel.width <= viewport.width - margin) {
    side = "right"
    left = anchor.right + gap
  } else if (anchor.left - gap - panel.width >= margin) {
    side = "left"
    left = anchor.left - gap - panel.width
  } else {
    side = "over"
    const centred = anchor.left + (anchor.right - anchor.left) / 2 - panel.width / 2
    left = clamp(centred, margin, Math.max(margin, viewport.width - margin - panel.width))
  }

  const top = clamp(anchor.top, margin, Math.max(margin, viewport.height - margin - panel.height))

  return { side, left: Math.round(left), top: Math.round(top) }
}
