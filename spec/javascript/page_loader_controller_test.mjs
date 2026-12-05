import assert from "node:assert/strict"
import test from "node:test"
import { FakeElement, element, loadController, pageshow } from "./support/stimulus_harness.mjs"

class FakeForm extends FakeElement {
  constructor() {
    super("form")
    this.submits = 0
  }
  reportValidity() { return true }
  submit() { this.submits += 1 }
}

function setup() {
  const timers = new Map()
  let nextId = 0
  const loaded = loadController("page_loader_controller.js", {
    exportName: "PageLoaderController",
    extraGlobals: {
      HTMLFormElement: FakeForm,
      requestAnimationFrame: (callback) => callback(),
      setTimeout: (callback, delay) => { timers.set(++nextId, { callback, delay }); return nextId },
      clearTimeout: (id) => { timers.delete(id) }
    }
  })
  const overlay = element("div", { className: "hidden", attrs: { "aria-hidden": "true" } })
  const message = element("div", { text: "Loading" })
  loaded.document.body.append(overlay, message)

  const controller = new loaded.Controller(loaded.document.body)
  Object.assign(controller, { overlayTarget: overlay, messageTarget: message, hasOverlayTarget: true, hasMessageTarget: true })
  controller.connect()

  const covered = () => !overlay.classList.contains("hidden")
  const press = (key) => {
    const event = new Event("keydown")
    event.key = key
    loaded.document.dispatchEvent(event)
  }
  const runTimers = () => {
    for (const [id, timer] of [...timers]) { timers.delete(id); timer.callback() }
  }
  return { ...loaded, controller, overlay, message, timers, covered, press, runTimers }
}

test("the overlay hides itself when the navigation never completes", () => {
  const { controller, overlay, timers, covered, runTimers } = setup()

  controller.showOverlay("Loading...")
  assert.equal(covered(), true)
  assert.deepEqual([...timers.values()].map((timer) => timer.delay), [20000])

  runTimers()
  assert.equal(covered(), false)
  assert.equal(overlay.getAttribute("aria-hidden"), "true")
})

test("hiding the overlay cancels the safety timer", () => {
  const { controller, window, timers, covered } = setup()

  controller.showOverlay("Loading...")
  window.dispatchEvent(pageshow({ persisted: true }))

  assert.equal(covered(), false)
  assert.equal(timers.size, 0)
})

test("showing the overlay again keeps a single safety timer", () => {
  const { controller, timers } = setup()

  controller.showOverlay("Loading...")
  controller.showOverlay("Searching...")

  assert.equal(timers.size, 1)
})

test("Escape uncovers the page", () => {
  const { controller, timers, covered, press } = setup()

  controller.showOverlay("Loading...")
  press("Enter")
  assert.equal(covered(), true)

  press("Escape")
  assert.equal(covered(), false)
  assert.equal(timers.size, 0)
})

test("a disconnected loader ignores Escape and leaves no timer behind", () => {
  const { controller, overlay, timers, covered, press } = setup()

  controller.showOverlay("Loading...")
  controller.disconnect()
  assert.equal(timers.size, 0)

  overlay.classList.remove("hidden")
  press("Escape")
  assert.equal(covered(), true)
})

// Settings and Team settings: the submit button, not the form, carries the mode.
test("a submit button in form mode shows its own message and submits once", () => {
  const { document, message, covered } = setup()
  const form = new FakeForm()
  const submitter = element("input", { data: { pageLoader: "form", pageLoaderMessage: "Saving..." } })
  form.append(submitter)
  document.body.append(form)

  const event = new Event("submit", { bubbles: true, cancelable: true })
  event.submitter = submitter
  form.dispatchEvent(event)

  assert.equal(event.defaultPrevented, true)
  assert.equal(covered(), true)
  assert.equal(message.textContent, "Saving...")
  assert.equal(form.submits, 1)
})
