import assert from "node:assert/strict"
import test from "node:test"
import { element, loadController } from "./support/stimulus_harness.mjs"

// A rail 1000px wide holding 3000px of cards. Timers are captured so a test
// can count the pending ones.
function setup() {
  const timers = new Map()
  let nextId = 0
  const loaded = loadController("carousel_controller.js", {
    exportName: "CarouselController",
    extraGlobals: {
      setTimeout: (callback, delay) => { timers.set(++nextId, { callback, delay }); return nextId },
      clearTimeout: (id) => { timers.delete(id) }
    }
  })
  const track = element("div")
  Object.assign(track, { scrollLeft: 0, clientWidth: 1000, scrollWidth: 3000, scrolls: [], listenerOptions: [] })
  track.scrollBy = (options) => track.scrolls.push(options)
  const addEventListener = track.addEventListener.bind(track)
  track.addEventListener = (type, listener, options) => {
    track.listenerOptions.push({ type, options })
    addEventListener(type, listener, options)
  }
  const prev = element("button", { className: "rail-arrow invisible" })
  const next = element("button", { className: "rail-arrow" })
  const rail = element("section", { children: [prev, next, track] })
  loaded.document.body.append(rail)

  const controller = new loaded.Controller(rail)
  Object.assign(controller, {
    trackTarget: track, prevBtnTarget: prev, nextBtnTarget: next, hasPrevBtnTarget: true, hasNextBtnTarget: true
  })
  controller.connect()
  const scrollTo = (left) => {
    track.scrollLeft = left
    track.dispatchEvent(new Event("scroll"))
  }
  const hidden = (button) => button.classList.contains("invisible")
  return { controller, track, prev, next, timers, scrollTo, hidden }
}

test("the arrows follow a manual scroll of the rail", () => {
  const { prev, next, scrollTo, hidden } = setup()
  assert.equal(hidden(prev), true)
  assert.equal(hidden(next), false)

  scrollTo(400)
  assert.equal(hidden(prev), false)
  assert.equal(hidden(next), false)

  scrollTo(2000)
  assert.equal(hidden(prev), false)
  assert.equal(hidden(next), true)

  scrollTo(0)
  assert.equal(hidden(prev), true)
})

test("the scroll listener is passive and removed on disconnect", () => {
  const { controller, track, prev, scrollTo, hidden } = setup()

  // The options object comes from the vm realm: compare its fields.
  assert.equal(track.listenerOptions.length, 1)
  assert.equal(track.listenerOptions[0].type, "scroll")
  assert.equal(track.listenerOptions[0].options.passive, true)

  controller.disconnect()
  scrollTo(400)
  assert.equal(hidden(prev), true)
})

test("quick arrow clicks keep a single pending refresh", () => {
  const { controller, track, timers } = setup()

  controller.next()
  controller.next()
  controller.prev()

  assert.equal(track.scrolls.length, 3)
  assert.equal(timers.size, 1)

  controller.disconnect()
  assert.equal(timers.size, 0)
})

test("the refresh after an arrow click updates the arrows", () => {
  const { controller, track, prev, timers, hidden } = setup()

  controller.next()
  track.scrollLeft = 600
  for (const [id, timer] of [...timers]) { timers.delete(id); timer.callback() }

  assert.equal(hidden(prev), false)
  assert.equal(timers.size, 0)
})
