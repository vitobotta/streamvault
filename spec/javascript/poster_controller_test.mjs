import assert from "node:assert/strict"
import test from "node:test"
import { element, loadController } from "./support/stimulus_harness.mjs"

function setup({ complete = false, naturalWidth = 0, placeholder = true } = {}) {
  const loaded = loadController("poster_controller.js", { exportName: "PosterController" })
  const image = element("img")
  image.complete = complete
  image.naturalWidth = naturalWidth
  const tile = element("span", { className: "poster-card__initial" })
  tile.hidden = true
  const art = element("div", { className: "poster-card__art", children: placeholder ? [image, tile] : [image] })
  loaded.document.body.append(art)

  const controller = new loaded.Controller(art)
  controller.hasImageTarget = true
  controller.imageTarget = image
  controller.hasPlaceholderTarget = placeholder
  controller.placeholderTarget = tile
  controller.hasMissingClass = true
  controller.missingClasses = ["poster-card__art--fallback"]
  return { controller, art, image, tile }
}

test("a poster that is still loading is left alone", () => {
  const { controller, art, image, tile } = setup({ complete: false })

  controller.connect()

  assert.equal(image.hidden, false)
  assert.equal(tile.hidden, true)
  assert.equal(art.classList.contains("poster-card__art--fallback"), false)
})

test("a loaded poster is left alone", () => {
  const { controller, image, tile } = setup({ complete: true, naturalWidth: 342 })

  controller.connect()

  assert.equal(image.hidden, false)
  assert.equal(tile.hidden, true)
})

test("a poster that fails to load gives way to the placeholder tile", () => {
  const { controller, art, image, tile } = setup({ complete: false })
  controller.connect()

  controller.missing()

  assert.equal(image.hidden, true)
  assert.equal(tile.hidden, false)
  assert.ok(art.classList.contains("poster-card__art--fallback"))
})

test("a poster that had already failed before the controller connected is replaced too", () => {
  const { controller, image, tile } = setup({ complete: true, naturalWidth: 0 })

  controller.connect()

  assert.equal(image.hidden, true)
  assert.equal(tile.hidden, false)
})

test("a thumbnail without a placeholder is simply hidden", () => {
  const { controller, image } = setup({ placeholder: false })

  controller.missing()

  assert.equal(image.hidden, true)
})
