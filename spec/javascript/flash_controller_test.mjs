import assert from "node:assert/strict"
import test from "node:test"
import { element, loadController } from "./support/stimulus_harness.mjs"

// Timers are captured instead of run, so a test can see whether one was armed
// and fire it by hand.
function setup({ persistent }) {
  const timers = new Map()
  let nextId = 0
  const loaded = loadController("flash_controller.js", {
    exportName: "FlashController",
    extraGlobals: {
      setTimeout: (callback, delay) => { timers.set(++nextId, { callback, delay }); return nextId },
      clearTimeout: (id) => { timers.delete(id) }
    }
  })
  const el = element("div", { className: persistent ? "flash-alert" : "flash-notice" })
  loaded.document.body.append(el)
  const controller = new loaded.Controller(el)
  controller.persistentValue = persistent
  controller.connect()
  const run = (delay) => {
    for (const [id, timer] of [...timers]) {
      if (timer.delay !== delay) continue
      timers.delete(id)
      timer.callback()
    }
  }
  return { controller, el, timers, run }
}

test("a notice fades out by itself after five seconds", () => {
  const { el, timers, run } = setup({ persistent: false })

  assert.deepEqual([...timers.values()].map((timer) => timer.delay), [5000])
  run(5000)
  assert.ok(el.classList.contains("opacity-0"))
  run(500)
  assert.ok(el.classList.contains("hidden"))
})

test("an error stays on screen until it is dismissed", () => {
  const { controller, el, timers, run } = setup({ persistent: true })

  assert.equal(timers.size, 0)
  assert.equal(el.classList.contains("hidden"), false)

  controller.dismiss()
  run(500)
  assert.ok(el.classList.contains("hidden"))
})

test("disconnecting cancels the pending timer", () => {
  const { controller, timers } = setup({ persistent: false })

  controller.disconnect()
  assert.equal(timers.size, 0)
})
