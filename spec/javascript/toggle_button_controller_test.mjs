import assert from "node:assert/strict"
import test from "node:test"
import { element, loadController, settle } from "./support/stimulus_harness.mjs"

function button(Controller, list, active) {
  const el = element("button", {
    className: "collection-btn",
    children: [element("span", { data: { toggleIcon: "" } }), element("span", { data: { toggleLabel: "" } })]
  })
  return {
    el,
    make() {
      const controller = new Controller(el)
      controller.stateValue = list
      controller.urlValue = "/collection"
      controller.activeValue = active
      controller.paramsValue = "collection_entry%5Bimdb_id%5D=tt1375666"
      controller.statusUrlValue = ""
      return controller
    }
  }
}

function setup({ library = false, wishlist = false } = {}) {
  const loaded = loadController("toggle_button_controller.js", { exportName: "ToggleButtonController" })
  const container = element("div", { data: { collectionActions: "" } })
  const lib = button(loaded.Controller, "library", library)
  const wish = button(loaded.Controller, "wishlist", wishlist)
  container.append(lib.el, wish.el)
  loaded.document.body.append(container)
  const libController = lib.make()
  const wishController = wish.make()
  libController.connect()
  wishController.connect()

  // Hold the PATCH open until the test answers it.
  let answer
  loaded.harness.respond = () => new Promise((resolve) => {
    answer = (data) => resolve({ ok: true, status: 200, json: async () => data })
  })
  return { ...loaded, container, lib, wish, libController, wishController, answer: (data) => answer(data) }
}

const pressed = (el) => el.getAttribute("aria-pressed")
const label = (el) => el.querySelector("[data-toggle-label]").textContent
const click = () => ({ preventDefault() {}, stopPropagation() {} })

test("a toggle sends only its own list", async () => {
  const { harness, libController, answer } = setup({ wishlist: true })

  const pending = libController.toggle(click())
  answer({ library: true, wishlist: true })
  await pending

  const body = new URLSearchParams(harness.requests[0].options.body)
  assert.equal(body.get("list"), "library")
  assert.equal(body.get("active"), "true")
  assert.equal(body.get("state"), null)
  assert.equal(body.get("collection_entry[imdb_id]"), "tt1375666")
})

test("adding one list leaves the other button pressed", async () => {
  const { lib, wish, libController, wishController, answer } = setup({ wishlist: true })
  wishController.render(true)

  const pending = libController.toggle(click())
  answer({ library: true, wishlist: true })
  await pending

  assert.equal(pressed(lib.el), "true")
  assert.equal(label(lib.el), "In library")
  assert.equal(pressed(wish.el), "true")
  assert.equal(label(wish.el), "On wishlist")
})

// The preview panel can close while the request is in flight (Escape, a click
// outside, a backdrop tap). Its fragment is detached, Stimulus disconnects the
// controller, and the same node is shown again when the panel reopens.
test("a response that arrives after the controller disconnected still updates the button", async () => {
  const { lib, libController, wishController, answer } = setup()

  const pending = libController.toggle(click())
  libController.disconnect()
  wishController.disconnect()
  answer({ library: true, wishlist: false })
  await pending
  await settle()

  assert.equal(pressed(lib.el), "true")
  assert.equal(label(lib.el), "In library")
  assert.ok(lib.el.classList.contains("collection-btn--active"))
  assert.equal(libController.activeValue, true)
})

test("the next click after a late response removes the title instead of adding it again", async () => {
  const { harness, libController, answer } = setup()

  const first = libController.toggle(click())
  libController.disconnect()
  answer({ library: true, wishlist: false })
  await first

  libController.connect()
  const second = libController.toggle(click())
  answer({ library: false, wishlist: false })
  await second

  assert.equal(new URLSearchParams(harness.requests[1].options.body).get("active"), "false")
})
