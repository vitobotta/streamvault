import assert from "node:assert/strict"
import test from "node:test"
import { element, loadController } from "./support/stimulus_harness.mjs"

function pill(code, checked) {
  const input = element("input", { attrs: { type: "checkbox", value: code } })
  input.checked = checked
  const el = element("label", {
    className: "lang-pill",
    data: { languagePickerTarget: "pill", code, selected: checked },
    children: [input, element("span", { text: code })]
  })
  return { el, input }
}

function setup() {
  const loaded = loadController("language_picker_controller.js", { exportName: "LanguagePickerController" })
  const container = element("div")
  const english = pill("en", true)
  const italian = pill("it", false)
  container.append(english.el, italian.el)
  loaded.document.body.append(container)
  const controller = new loaded.Controller(container)
  controller.pillTargets = [english.el, italian.el]
  controller.connect()
  return { ...loaded, controller, english, italian }
}

// What the browser does for Space on the focused checkbox (and for a click on
// its label): toggle first, dispatch click, keep the new state unless the
// click was cancelled, then dispatch change.
function nativeToggle(input) {
  const before = input.checked
  input.checked = !before
  const click = new Event("click", { bubbles: true, cancelable: true })
  input.dispatchEvent(click)
  if (click.defaultPrevented) {
    input.checked = before
    return
  }
  input.dispatchEvent(new Event("change", { bubbles: true }))
}

test("a keyboard toggle on the checkbox sticks and repaints its pill", () => {
  const { italian } = setup()

  nativeToggle(italian.input)

  assert.equal(italian.input.checked, true)
  assert.equal(italian.el.dataset.selected, "true")
  assert.equal(italian.el.style.backgroundColor, "var(--color-iris-600)")
  assert.equal(italian.el.style.color, "var(--color-on-accent)")
})

test("unticking a language repaints the pill as unselected and leaves the others alone", () => {
  const { english, italian } = setup()

  nativeToggle(english.input)

  assert.equal(english.input.checked, false)
  assert.equal(english.el.dataset.selected, "false")
  assert.equal(english.el.style.backgroundColor, "oklch(1 0 0 / 0.05)")
  assert.equal(english.el.style.color, "var(--color-ink-300)")
  assert.equal(italian.el.dataset.selected, "false")
  assert.equal(italian.el.style.backgroundColor, undefined)
})

test("a disconnected picker stops repainting", () => {
  const { controller, italian } = setup()

  controller.disconnect()
  nativeToggle(italian.input)

  assert.equal(italian.el.dataset.selected, "false")
  assert.equal(italian.el.style.backgroundColor, undefined)
})
