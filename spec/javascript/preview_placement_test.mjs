import assert from "node:assert/strict"
import test from "node:test"
import { placePreview } from "../../app/javascript/preview/placement.js"

const viewport = { width: 1440, height: 900 }
const panel = { width: 368, height: 420 }
const poster = (left, top, width = 176, height = 264) => ({ left, top, right: left + width, bottom: top + height })

test("the panel opens to the right of the poster when there is room", () => {
  const placement = placePreview({ anchor: poster(300, 200), panel, viewport })
  assert.deepEqual(placement, { side: "right", left: 488, top: 200 })
})

test("the panel flips to the left of a poster near the right edge", () => {
  const placement = placePreview({ anchor: poster(1200, 200), panel, viewport })
  assert.equal(placement.side, "left")
  assert.equal(placement.left, 1200 - 12 - 368)
})

test("the panel is centred over the poster when neither side fits", () => {
  const narrow = { width: 700, height: 900 }
  const placement = placePreview({ anchor: poster(260, 100), panel, viewport: narrow })
  assert.equal(placement.side, "over")
  assert.equal(placement.left, Math.round(260 + 88 - 184))
})

test("a centred panel never leaves the viewport", () => {
  const narrow = { width: 400, height: 900 }
  const placement = placePreview({ anchor: poster(0, 100), panel, viewport: narrow })
  assert.equal(placement.left, 12)
})

test("a poster near the bottom pulls the panel up inside the viewport", () => {
  const placement = placePreview({ anchor: poster(300, 700), panel, viewport })
  assert.equal(placement.top, 900 - 12 - 420)
})

test("a poster scrolled partly above the viewport keeps the panel below the top margin", () => {
  const placement = placePreview({ anchor: poster(300, -120), panel, viewport })
  assert.equal(placement.top, 12)
})

test("a panel taller than the viewport pins to the top margin", () => {
  const placement = placePreview({ anchor: poster(300, 300), panel: { width: 368, height: 1200 }, viewport })
  assert.equal(placement.top, 12)
})
