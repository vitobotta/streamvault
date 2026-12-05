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

function setup({ library = false, wishlist = false, statusRegion = false } = {}) {
  const loaded = loadController("toggle_button_controller.js", { exportName: "ToggleButtonController" })
  const container = element("div", { data: { collectionActions: "" } })
  const lib = button(loaded.Controller, "library", library)
  const wish = button(loaded.Controller, "wishlist", wishlist)
  container.append(lib.el, wish.el)
  // The views render the live region; a container without one gets it from the controller.
  if (statusRegion) container.append(element("p", { data: { collectionStatus: "" }, attrs: { role: "status" } }))
  loaded.document.body.append(container)
  const libController = lib.make()
  const wishController = wish.make()
  libController.connect()
  wishController.connect()

  // Hold the PATCH open until the test answers it.
  let answer
  let reply
  let drop
  loaded.harness.respond = () => new Promise((resolve, reject) => {
    answer = (data) => resolve({ ok: true, status: 200, json: async () => data })
    reply = resolve
    drop = reject
  })
  const status = () => container.querySelectorAll("[data-collection-status]")
  return {
    ...loaded, container, lib, wish, libController, wishController, status,
    answer: (data) => answer(data),
    reply: (response) => reply(response),
    drop: (error) => drop(error)
  }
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

test("a rejected toggle is shown on the button and announced", async () => {
  const { container, lib, libController, status, reply } = setup()

  const pending = libController.toggle(click())
  reply({ ok: false, status: 409, json: async () => ({ error: "Collection changed concurrently. Please try again." }) })
  await pending

  assert.ok(lib.el.classList.contains("collection-btn--error"))
  assert.equal(status().length, 1)
  assert.equal(status()[0].getAttribute("role"), "status")
  assert.equal(status()[0].textContent, "Collection changed concurrently. Please try again.")
  assert.equal(pressed(lib.el), null)
  assert.equal(libController.activeValue, false)
  assert.equal(container.dataset.collectionPending, "false")
})

test("the live region rendered by the view is reused", async () => {
  const { libController, status, reply } = setup({ statusRegion: true })

  const pending = libController.toggle(click())
  reply({ ok: false, status: 422, json: async () => ({ error: "Invalid collection state" }) })
  await pending

  assert.equal(status().length, 1)
  assert.equal(status()[0].textContent, "Invalid collection state")
})

// An HTML error page or a CSRF failure is not JSON: the parser message
// ("Unexpected token '<'") must never reach the user.
test("an error response that is not JSON falls back to a plain message", async () => {
  const { lib, libController, status, reply } = setup()

  const pending = libController.toggle(click())
  reply({ ok: false, status: 500, json: async () => { throw new SyntaxError("Unexpected token '<'") } })
  await pending

  assert.ok(lib.el.classList.contains("collection-btn--error"))
  assert.equal(status()[0].textContent, "Could not update. Try again.")
  assert.doesNotMatch(lib.el.title ?? "", /Unexpected token/)
})

test("a network failure falls back to the same plain message", async () => {
  const { lib, libController, status, drop } = setup()

  const pending = libController.toggle(click())
  drop(new TypeError("Failed to fetch"))
  await pending

  assert.ok(lib.el.classList.contains("collection-btn--error"))
  assert.equal(status()[0].textContent, "Could not update. Try again.")
})

test("the next successful toggle clears the error", async () => {
  const { lib, libController, status, reply, answer } = setup()

  const failed = libController.toggle(click())
  reply({ ok: false, status: 500, json: async () => ({}) })
  await failed
  const retried = libController.toggle(click())
  assert.equal(lib.el.classList.contains("collection-btn--error"), false)
  assert.equal(status()[0].textContent, "")
  answer({ library: true, wishlist: false })
  await retried

  assert.equal(lib.el.classList.contains("collection-btn--error"), false)
  assert.equal(status()[0].textContent, "")
  assert.equal(pressed(lib.el), "true")
})

test("the tooltip uses the same wording as the server-rendered button", async () => {
  const { lib, wish, libController, wishController, answer } = setup()

  const adding = libController.toggle(click())
  answer({ library: true, wishlist: false })
  await adding
  assert.equal(lib.el.title, "Remove from library")
  assert.equal(wish.el.title, "Add to wishlist")

  wishController.render(true)
  assert.equal(wish.el.title, "Remove from wishlist")

  const removing = libController.toggle(click())
  answer({ library: false, wishlist: true })
  await removing
  assert.equal(lib.el.title, "Add to library")
})
