import assert from "node:assert/strict"
import test from "node:test"

import { createVideoPlayerHarness } from "./support/video_player_harness.mjs"

const { VideoPlayerController, context } = createVideoPlayerHarness()

// Enough of a DOM element for the real isInteractiveElement: closest() walks
// the ancestors and matches a comma separated list of tag names.
context.Element = class Element {
  constructor(tagName, { parent = null, role = null } = {}) {
    Object.assign(this, { tagName, parent, role, focused: false })
  }
  closest(selector) {
    const tags = selector.split(",").map((part) => part.trim())
    for (let node = this; node; node = node.parent) if (tags.includes(node.tagName)) return node
    return null
  }
  focus() { this.focused = true }
}

function classTarget(initial = []) {
  const classes = new Set(initial)
  const attributes = new Map()
  return {
    classes, attributes, focused: false,
    classList: {
      add: (...names) => names.forEach((name) => classes.add(name)),
      remove: (...names) => names.forEach((name) => classes.delete(name)),
      contains: (name) => classes.has(name),
      toggle: (name) => { if (classes.has(name)) classes.delete(name); else classes.add(name) }
    },
    setAttribute: (name, value) => attributes.set(name, value),
    focus() { this.focused = true }
  }
}

function menuPlayer() {
  const player = keyboardPlayer()
  delete player.isInteractiveElement
  for (const name of ["audio", "subtitle", "speed"]) {
    player[`${name}MenuTarget`] = classTarget(["hidden"])
    player[`${name}ButtonTarget`] = classTarget()
    player[`has${name[0].toUpperCase()}${name.slice(1)}MenuTarget`] = true
    player[`has${name[0].toUpperCase()}${name.slice(1)}ButtonTarget`] = true
  }
  player.clearUiHideTimer = () => {}
  player.scheduleUiHide = () => {}
  player.prefetchLikelyExternalSubtitle = () => {}
  return player
}

const expanded = (player) => ["audio", "subtitle", "speed"].map((name) => player[`${name}ButtonTarget`].attributes.get("aria-expanded"))
const click = () => ({ stopPropagation() {}, preventDefault() {} })

function keyboardPlayer({ duration = 1000, position = 100, seeking = false } = {}) {
  const player = new VideoPlayerController()
  player.knownDuration = duration
  player.isSeeking = seeking
  player.playbackTimelineOffset = () => 0
  player.videoTarget = { currentTime: position, paused: true }
  player.currentTimeTarget = { textContent: "" }
  player.updateSeekVisuals = () => {}
  player.showOverlayUi = () => {}
  player.isInteractiveElement = () => false
  player.seekTargets = []
  player.restartPlaybackAt = (seconds) => { player.seekTargets.push(seconds) }
  return player
}

function keyEvent(key, overrides = {}) {
  return {
    key,
    repeat: false,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    target: null,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true },
    ...overrides
  }
}

test("ArrowRight skips 15 seconds forward", () => {
  const player = keyboardPlayer({ position: 100 })
  const event = keyEvent("ArrowRight")

  player.onKeyDown(event)

  assert.equal(event.defaultPrevented, true)
  assert.deepEqual(player.seekTargets, [115])
  assert.equal(player.currentTimeTarget.textContent, "1:55")
})

test("ArrowLeft skips 15 seconds backward", () => {
  const player = keyboardPlayer({ position: 100 })

  player.onKeyDown(keyEvent("ArrowLeft"))

  assert.deepEqual(player.seekTargets, [85])
})

test("backward skip clamps at the start and forward skip stops one second short of the end", () => {
  const player = keyboardPlayer({ position: 5 })
  player.onKeyDown(keyEvent("ArrowLeft"))
  assert.deepEqual(player.seekTargets, [0])

  const nearEnd = keyboardPlayer({ position: 995 })
  nearEnd.onKeyDown(keyEvent("ArrowRight"))
  assert.deepEqual(nearEnd.seekTargets, [999])
})

test("a click at the far right of the seek bar never seeks to the full duration", () => {
  const player = keyboardPlayer({ duration: 1000.7, position: 100 })
  player.seekBarTarget = { getBoundingClientRect: () => ({ left: 0, width: 200 }) }

  player.seek({ clientX: 200 })

  // A restart at the duration has nothing to play, so isSeeking would never clear.
  assert.deepEqual(player.seekTargets, [999])
})

test("a duration of one second or less keeps its own clamp", () => {
  const player = keyboardPlayer({ duration: 1, position: 0 })

  player.seekToSeconds(5)

  assert.deepEqual(player.seekTargets, [1])
})

test("modifier chords, repeats, and interactive targets do not seek", () => {
  const player = keyboardPlayer()
  player.seekBySeconds = () => { throw new Error("must not seek") }

  const chords = [
    keyEvent("ArrowRight", { metaKey: true }),
    keyEvent("ArrowLeft", { ctrlKey: true }),
    keyEvent("ArrowRight", { altKey: true }),
    keyEvent("ArrowLeft", { shiftKey: true }),
    keyEvent("ArrowRight", { repeat: true })
  ]
  for (const event of chords) {
    player.onKeyDown(event)
    assert.equal(event.defaultPrevented, false)
  }

  const interactive = keyEvent("ArrowRight")
  player.isInteractiveElement = () => true
  player.onKeyDown(interactive)
  assert.equal(interactive.defaultPrevented, false)
})

test("unhandled keys are left to the browser", () => {
  const player = keyboardPlayer()
  player.seekBySeconds = () => { throw new Error("must not seek") }
  const event = keyEvent("ArrowUp")

  player.onKeyDown(event)

  assert.equal(event.defaultPrevented, false)
})

test("space still toggles playback", () => {
  const player = keyboardPlayer()
  player.togglePlay = () => { player.toggled = true }
  const event = keyEvent(" ")

  player.onKeyDown(event)

  assert.equal(event.defaultPrevented, true)
  assert.equal(player.toggled, true)
})

test("a seek already in flight queues the keyboard target", () => {
  const player = keyboardPlayer({ position: 100, seeking: true })
  player.isRemuxDirectPlay = () => false

  player.onKeyDown(keyEvent("ArrowRight"))

  assert.deepEqual(player.seekTargets, [])
  assert.equal(player.pendingSeekSeconds, 115)
})

test("arrow keys still seek while the seek bar has focus", () => {
  const player = keyboardPlayer({ position: 100 })
  delete player.isInteractiveElement
  const seekBar = new context.Element("div", { role: "slider" })

  const event = keyEvent("ArrowRight", { target: seekBar })
  player.onKeyDown(event)

  assert.equal(event.defaultPrevented, true)
  assert.deepEqual(player.seekTargets, [115])
})

test("arrow keys are left alone while a button or the quality select has focus", () => {
  const player = keyboardPlayer({ position: 100 })
  delete player.isInteractiveElement

  for (const tagName of ["button", "select"]) {
    const event = keyEvent("ArrowRight", { target: new context.Element(tagName) })
    player.onKeyDown(event)
    assert.equal(event.defaultPrevented, false, tagName)
  }
  assert.deepEqual(player.seekTargets, [])
})

test("the seek bar reports its position as slider values", () => {
  const player = keyboardPlayer({ duration: 5400.6, position: 0 })
  delete player.updateSeekVisuals
  player.seekFilledTarget = { style: {} }
  player.seekHandleTarget = { style: {} }
  player.seekBarTarget = classTarget()
  player.hasSeekBarTarget = true

  player.updateSeekVisuals(0.25)

  assert.equal(player.seekFilledTarget.style.width, "25%")
  assert.equal(player.seekBarTarget.attributes.get("aria-valuemax"), "5400")
  assert.equal(player.seekBarTarget.attributes.get("aria-valuenow"), "1350")
  assert.equal(player.seekBarTarget.attributes.get("aria-valuetext"), "22:30 of 1:30:00")

  // A drag past either end stays inside the slider range.
  player.updateSeekVisuals(1.4)
  assert.equal(player.seekBarTarget.attributes.get("aria-valuenow"), "5400")
  player.updateSeekVisuals(-0.2)
  assert.equal(player.seekBarTarget.attributes.get("aria-valuenow"), "0")
})

test("the seek bar keeps its rendered values while the duration is unknown", () => {
  const player = keyboardPlayer({ duration: 0, position: 0 })
  delete player.updateSeekVisuals
  player.videoTarget.duration = NaN
  player.seekFilledTarget = { style: {} }
  player.seekHandleTarget = { style: {} }
  player.seekBarTarget = classTarget()
  player.hasSeekBarTarget = true

  player.updateSeekVisuals(0.5)

  assert.equal(player.seekBarTarget.attributes.size, 0)
})

test("a cancelled touch ends the drag without seeking", () => {
  const player = keyboardPlayer({ position: 100 })
  const listeners = new Map()
  const previous = { add: context.document.addEventListener, remove: context.document.removeEventListener }
  context.document.addEventListener = (name, callback) => listeners.set(name, callback)
  context.document.removeEventListener = (name, callback) => { if (listeners.get(name) === callback) listeners.delete(name) }
  try {
    player.startSeekDrag({ preventDefault() {} })
    assert.equal(player.isDragging, true)
    assert.equal(listeners.size, 2)

    // The action is touchcancel->video-player#cancelSeekDrag.
    player.cancelSeekDrag({ type: "touchcancel" })

    assert.equal(player.isDragging, false)
    assert.equal(listeners.size, 0)
    assert.deepEqual(player.seekTargets, [])
  } finally {
    context.document.addEventListener = previous.add
    context.document.removeEventListener = previous.remove
  }
})

test("each menu trigger reports whether its menu is open", () => {
  const player = menuPlayer()

  player.toggleAudioMenu(click())
  assert.deepEqual(expanded(player), ["true", "false", "false"])

  // Opening another menu closes the first one, and both triggers follow.
  player.toggleSubtitleMenu(click())
  assert.deepEqual(expanded(player), ["false", "true", "false"])

  player.toggleSpeedMenu(click())
  assert.deepEqual(expanded(player), ["false", "false", "true"])

  player.toggleSpeedMenu(click())
  assert.deepEqual(expanded(player), ["false", "false", "false"])

  player.toggleAudioMenu(click())
  player.closeTrackMenus()
  assert.deepEqual(expanded(player), ["false", "false", "false"])
})

for (const name of ["audio", "subtitle", "speed"]) {
  test(`Escape closes the open ${name} menu and returns focus to its trigger`, () => {
    const player = menuPlayer()
    player[`toggle${name[0].toUpperCase()}${name.slice(1)}Menu`](click())
    // Focus is on an option inside the menu, which is an interactive element.
    const option = new context.Element("button")
    const event = keyEvent("Escape", { target: option })

    player.onKeyDown(event)

    assert.equal(event.defaultPrevented, true)
    assert.equal(player[`${name}MenuTarget`].classes.has("hidden"), true)
    assert.deepEqual(expanded(player), ["false", "false", "false"])
    assert.deepEqual(["audio", "subtitle", "speed"].filter((menu) => player[`${menu}ButtonTarget`].focused), [name])
  })
}

test("Escape with no menu open is left to the browser", () => {
  const player = menuPlayer()
  const event = keyEvent("Escape", { target: new context.Element("div") })

  player.onKeyDown(event)

  assert.equal(event.defaultPrevented, false)
  assert.deepEqual(["audio", "subtitle", "speed"].filter((menu) => player[`${menu}ButtonTarget`].focused), [])
})

test("the stream info toggle reports whether the details are open", () => {
  const player = keyboardPlayer()
  const style = () => ({ style: {} })
  Object.assign(player, {
    sourceDetailsTarget: classTarget(["hidden"]), sourceToggleTarget: classTarget(), hasSourceToggleTarget: true,
    backButtonTarget: style(), sourceInfoTarget: style(), controlsTarget: style(),
    clearUiHideTimer() {}, scheduleUiHide() {}
  })

  player.toggleSourceInfo()
  assert.equal(player.sourceToggleTarget.attributes.get("aria-expanded"), "true")
  player.toggleSourceInfo()
  assert.equal(player.sourceToggleTarget.attributes.get("aria-expanded"), "false")
})
