import assert from "node:assert/strict"
import test from "node:test"
import { element, loadController, pageshow, settle } from "./support/stimulus_harness.mjs"

// The fake fetch answers each request with the next version string, and the
// fake template "parses" it into a body node carrying that version, so a test
// can tell a cached fragment from a fresh one.
function setup({ sheet = false } = {}) {
  // Like the real fragment: a close button first, then a link to the title page.
  const parseFragment = (html) => element("div", {
    data: { contentPreviewBody: "", version: html },
    children: [
      element("button", { data: { previewClose: "" } }),
      element("a", { className: "content-preview__more", attrs: { href: "/content/movie/tt1375666" } })
    ]
  })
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

  const info = element("button", { className: "card-action--info" })
  const card = element("article", { children: [element("div", { className: "poster-card__art" }), info] })
  loaded.document.body.append(card)
  const controller = new loaded.Controller(card)
  controller.urlValue = "/content/movie/tt1375666/preview"
  controller.connect()

  const panel = () => loaded.document.body.querySelector(".content-preview")
  const shown = () => panel()?.hidden ? null : panel()?.querySelector("[data-content-preview-body]")?.dataset.version
  // The info button has focus when it is activated.
  const open = async () => {
    info.focus()
    controller.open({ preventDefault() {}, stopPropagation() {} })
    await settle()
  }
  const tab = ({ shift = false } = {}) => {
    const event = new Event("keydown", { cancelable: true })
    event.key = "Tab"
    event.shiftKey = shift
    loaded.document.dispatchEvent(event)
    return event
  }
  const escape = () => {
    const event = new Event("keydown")
    event.key = "Escape"
    loaded.document.dispatchEvent(event)
  }
  return { ...loaded, controller, info, panel, open, escape, tab, shown }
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

// Hover closes (pointer leaving the panel, a click elsewhere, a scroll) empty
// the panel; without a hand-back the focus inside it would fall to <body>.
test("a float preview opened from the info button returns focus to it when the pointer leaves", async () => {
  const { document, info, panel, open, shown } = setup()

  await open()
  assert.equal(document.activeElement, panel().querySelector("[data-preview-close]"))

  const leave = new Event("pointerleave")
  leave.pointerType = "mouse"
  panel().dispatchEvent(leave)
  await new Promise((resolve) => setTimeout(resolve, 260))

  assert.equal(shown(), null)
  assert.equal(document.activeElement, info)
})

test("closing a float preview leaves focus alone once it has moved out of the panel", async () => {
  const { document, window, open, shown } = setup()
  const elsewhere = element("a", { attrs: { href: "/library" } })
  document.body.append(elsewhere)

  await open()
  elsewhere.focus()
  window.dispatchEvent(new Event("resize"))

  assert.equal(shown(), null)
  assert.equal(document.activeElement, elsewhere)
})

test("Tab stays inside an open sheet", async () => {
  const { document, panel, open, tab } = setup({ sheet: true })

  await open()
  const close = panel().querySelector("[data-preview-close]")
  const more = panel().querySelector(".content-preview__more")
  assert.equal(document.activeElement, close)

  const backwards = tab({ shift: true })
  assert.equal(document.activeElement, more)
  assert.equal(backwards.defaultPrevented, true)

  const forwards = tab()
  assert.equal(document.activeElement, close)
  assert.equal(forwards.defaultPrevented, true)
})

test("Tab between two controls of the sheet is left to the browser", async () => {
  const { document, panel, open, tab } = setup({ sheet: true })

  await open()
  const event = tab()

  assert.equal(event.defaultPrevented, false)
  assert.equal(document.activeElement, panel().querySelector("[data-preview-close]"))
})

test("a sheet pulls focus back in when Tab is pressed from the page behind it", async () => {
  const { document, info, panel, open, tab } = setup({ sheet: true })

  await open()
  info.focus()
  const event = tab()

  assert.equal(event.defaultPrevented, true)
  assert.equal(document.activeElement, panel().querySelector("[data-preview-close]"))
})

test("a float preview does not trap Tab", async () => {
  const { document, panel, open, tab } = setup()

  await open()
  panel().querySelector(".content-preview__more").focus()
  const event = tab()

  assert.equal(event.defaultPrevented, false)
  assert.equal(document.activeElement, panel().querySelector(".content-preview__more"))
})
