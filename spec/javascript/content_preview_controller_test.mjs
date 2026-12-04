import assert from "node:assert/strict"
import test from "node:test"
import { element, loadController, pageshow, settle } from "./support/stimulus_harness.mjs"

// The fake fetch answers each request with the next version string, and the
// fake template "parses" it into a body node carrying that version, so a test
// can tell a cached fragment from a fresh one.
function setup({ sheet = false } = {}) {
  const parseFragment = (html) => element("div", { data: { contentPreviewBody: "", version: html } })
  const loaded = loadController("content_preview_controller.js", {
    exportName: "ContentPreviewController",
    extraGlobals: { placePreview: () => ({ side: "right", left: 0, top: 0 }) },
    sheet,
    parseFragment
  })
  let served = 0
  loaded.harness.respond = async () => {
    served += 1
    const body = `v${served}`
    return { ok: true, status: 200, redirected: false, text: async () => body }
  }

  const card = element("article", { children: [element("div", { className: "poster-card__art" })] })
  loaded.document.body.append(card)
  const controller = new loaded.Controller(card)
  controller.urlValue = "/content/movie/tt1375666/preview"
  controller.connect()

  const panel = () => loaded.document.body.querySelector(".content-preview")
  const shown = () => panel()?.hidden ? null : panel()?.querySelector("[data-content-preview-body]")?.dataset.version
  const open = async () => {
    controller.open({ preventDefault() {}, stopPropagation() {} })
    await settle()
  }
  const escape = () => {
    const event = new Event("keydown")
    event.key = "Escape"
    loaded.document.dispatchEvent(event)
  }
  return { ...loaded, controller, open, escape, shown }
}

test("a reopened preview reuses the fragment fetched on this page", async () => {
  const { harness, open, escape, shown } = setup()

  await open()
  assert.equal(shown(), "v1")
  escape()
  assert.equal(shown(), null)

  await open()
  assert.equal(harness.requests.length, 1)
  assert.equal(shown(), "v1")
})

test("a page restored from the back/forward cache fetches fresh details", async () => {
  const { harness, window, open, escape, shown } = setup()

  await open()
  escape()
  window.dispatchEvent(pageshow({ persisted: true }))

  await open()
  assert.equal(harness.requests.length, 2)
  assert.equal(shown(), "v2")
})

test("a restored page also closes a preview that was left open", async () => {
  const { window, open, shown } = setup({ sheet: true })

  await open()
  assert.equal(shown(), "v1")
  window.dispatchEvent(pageshow({ persisted: true }))
  assert.equal(shown(), null)
})

test("an ordinary page load keeps the cached fragments", async () => {
  const { harness, window, open, escape } = setup()

  await open()
  escape()
  window.dispatchEvent(pageshow({ persisted: false }))

  await open()
  assert.equal(harness.requests.length, 1)
})
