import { Controller } from "@hotwired/stimulus"
import { placePreview } from "preview/placement"

// Details preview for a poster card.
//
// Every card on the page shares ONE panel appended to <body>, so the state
// below is module level. Desktop: hovering a card for OPEN_DELAY_MS opens a
// floating panel beside the poster, and it stays open while the pointer is
// on the card or on the panel. Touch (or a narrow window): the card's info
// button opens the same fragment as a bottom sheet. Clicking the card itself
// still navigates to the full title page.
const OPEN_DELAY_MS = 450
const SWITCH_DELAY_MS = 150
const CLOSE_DELAY_MS = 200
const SHEET_QUERY = "(hover: none), (max-width: 639px)"
const FOCUSABLE = "a[href], button, input, select, textarea, [tabindex]"

// url -> fragment node. The live node is kept rather than its HTML, because
// the Library/Wishlist toggles mutate it in place: re-showing it after a
// toggle shows the new state without another request.
const cache = new Map()

let panel = null
let backdrop = null
let owner = null
let mode = null
let openTimer = null
let closeTimer = null
let requestSeq = 0
let returnFocus = null

const hoverPointer = (event) => event.pointerType === "mouse" || event.pointerType === "pen"

function prefersSheet() {
  return window.matchMedia?.(SHEET_QUERY).matches ?? false
}

function clearTimers() {
  clearTimeout(openTimer)
  clearTimeout(closeTimer)
  openTimer = null
  closeTimer = null
}

function scheduleClose() {
  clearTimeout(closeTimer)
  closeTimer = setTimeout(() => hide(), CLOSE_DELAY_MS)
}

function ensurePanel() {
  if (panel?.isConnected) return

  backdrop = document.createElement("div")
  backdrop.className = "content-preview-backdrop"
  backdrop.hidden = true
  backdrop.addEventListener("click", () => hide({ restoreFocus: true }))

  panel = document.createElement("div")
  panel.className = "content-preview"
  panel.hidden = true
  panel.setAttribute("role", "dialog")
  panel.setAttribute("aria-labelledby", "content-preview-title")
  panel.addEventListener("pointerenter", (event) => {
    if (hoverPointer(event)) clearTimeout(closeTimer)
  })
  panel.addEventListener("pointerleave", (event) => {
    if (hoverPointer(event) && mode === "float") scheduleClose()
  })
  panel.addEventListener("click", (event) => {
    if (event.target.closest?.("[data-preview-close]")) hide({ restoreFocus: true })
  })

  document.body.append(backdrop, panel)
}

function statusNode(message) {
  const body = document.createElement("div")
  body.className = "content-preview__body content-preview__body--status"
  const close = document.createElement("button")
  close.type = "button"
  close.className = "content-preview__close"
  close.dataset.previewClose = ""
  close.setAttribute("aria-label", "Close details")
  close.textContent = "\u00d7"
  const text = document.createElement("p")
  text.className = "content-preview__status"
  text.textContent = message
  body.append(close, text)
  return body
}

async function load(url) {
  try {
    const response = await fetch(url, {
      headers: { "Accept": "text/html" },
      credentials: "same-origin"
    })
    // A redirect (expired session, invalid id) would hand us a whole page.
    if (response.redirected) return { node: statusNode("Could not load details."), cacheable: false }
    if (response.status === 403) return { node: statusNode("This title is not available for this account."), cacheable: true }

    const html = await response.text()
    // Same-origin fragment rendered by ContentController#preview, where ERB
    // escapes every catalogue value. A <template> keeps it inert while parsing.
    const template = document.createElement("template")
    template.innerHTML = html.trim()
    const node = template.content.querySelector("[data-content-preview-body]")
    if (!node) return { node: statusNode("Could not load details."), cacheable: false }

    // A metadata failure still renders a fallback fragment (with a link to
    // the page), but is not cached so the next hover retries.
    return { node, cacheable: response.ok }
  } catch {
    return { node: statusNode("Could not load details."), cacheable: false }
  }
}

function position() {
  if (!panel || !owner) return

  if (mode !== "float") {
    panel.style.left = ""
    panel.style.top = ""
    return
  }

  const art = owner.element.querySelector(".poster-card__art") || owner.element
  const anchor = art.getBoundingClientRect()
  const size = panel.getBoundingClientRect()
  const placement = placePreview({
    anchor,
    panel: { width: size.width, height: size.height },
    viewport: { width: document.documentElement.clientWidth, height: window.innerHeight }
  })
  panel.style.left = `${placement.left}px`
  panel.style.top = `${placement.top}px`
  panel.dataset.side = placement.side
}

function setContent(node) {
  panel.replaceChildren(node)
  position()
}

async function show(controller, nextMode, { focus = false } = {}) {
  ensurePanel()
  clearTimers()

  const url = controller.urlValue
  const seq = ++requestSeq
  owner = controller
  mode = nextMode
  if (focus) returnFocus = document.activeElement

  panel.className = `content-preview content-preview--${nextMode}`
  panel.setAttribute("aria-modal", nextMode === "sheet" ? "true" : "false")
  backdrop.hidden = nextMode !== "sheet"
  document.documentElement.classList.toggle("content-preview-open", nextMode === "sheet")
  panel.hidden = false

  let node = cache.get(url)
  if (!node) {
    setContent(statusNode("Loading details..."))
    const result = await load(url)
    if (seq !== requestSeq) return
    node = result.node
    if (result.cacheable) cache.set(url, node)
  }

  setContent(node)
  if (focus) {
    const target = panel.querySelector(".collection-btn, .content-preview__more, [data-preview-close]")
    target?.focus({ preventScroll: true })
  }
}

function hide({ restoreFocus = false } = {}) {
  clearTimers()
  requestSeq++
  owner = null
  mode = null
  document.documentElement.classList.remove("content-preview-open")
  if (backdrop) backdrop.hidden = true
  // Emptying the panel drops a focus that sits inside it to <body>, so a
  // panel opened from the info button hands focus back however it closes
  // (pointer leaving, a click elsewhere, a scroll). Focus that already moved
  // on is left where it is.
  const focusInPanel = Boolean(panel && document.activeElement && panel.contains(document.activeElement))
  if (panel) {
    panel.hidden = true
    // Detaching the fragment disconnects its toggle controllers; the cached
    // node reconnects with its current state on the next show.
    panel.replaceChildren()
  }
  if ((restoreFocus || focusInPanel) && returnFocus?.isConnected) returnFocus.focus({ preventScroll: true })
  returnFocus = null
}

function panelFocusables() {
  return [...panel.querySelectorAll(FOCUSABLE)]
    .filter((el) => !el.disabled && el.getAttribute("tabindex") !== "-1")
}

// The sheet is modal (backdrop, aria-modal), so Tab wraps inside it instead
// of walking into the page behind the backdrop.
function trapFocus(event) {
  const items = panelFocusables()
  const first = items[0]
  const last = items[items.length - 1]
  const active = document.activeElement

  let next = null
  if (!first) next = panel
  else if (!panel.contains(active)) next = event.shiftKey ? last : first
  else if (event.shiftKey && active === first) next = last
  else if (!event.shiftKey && active === last) next = first
  if (!next) return

  event.preventDefault()
  next.focus({ preventScroll: true })
}

function onKeyDown(event) {
  if (!owner) return

  if (event.key === "Escape") hide({ restoreFocus: true })
  else if (event.key === "Tab" && mode === "sheet") trapFocus(event)
}

function onPointerDown(event) {
  if (!owner || mode !== "float") return
  if (panel?.contains(event.target) || owner.element.contains(event.target)) return
  hide()
}

function onScroll(event) {
  if (mode !== "float") return
  if (panel?.contains(event.target)) return
  hide()
}

let globalListeners = false
function bindGlobalListeners() {
  if (globalListeners) return
  globalListeners = true
  document.addEventListener("keydown", onKeyDown)
  document.addEventListener("pointerdown", onPointerDown, true)
  // Capture catches rail scrolling too, which moves the poster under the panel.
  window.addEventListener("scroll", onScroll, { capture: true, passive: true })
  window.addEventListener("resize", () => { if (mode === "float") hide() })
  window.addEventListener("pagehide", () => hide())
  // A page restored from the back/forward cache keeps this module, cache
  // included, but a cached fragment's toggles were disconnected while it sat
  // detached, so they never ran their own pageshow refresh. The title may have
  // changed lists on the page the user came back from: drop the fragments and
  // fetch fresh state on the next hover.
  window.addEventListener("pageshow", (event) => {
    if (!event.persisted) return
    hide()
    cache.clear()
  })
}

export default class extends Controller {
  static values = { url: String }

  connect() {
    bindGlobalListeners()
  }

  disconnect() {
    if (owner === this) hide()
  }

  enter(event) {
    if (!hoverPointer(event)) return
    clearTimeout(closeTimer)
    if (owner === this) return

    clearTimeout(openTimer)
    const delay = owner && mode === "float" ? SWITCH_DELAY_MS : OPEN_DELAY_MS
    openTimer = setTimeout(() => { void show(this, "float") }, delay)
  }

  leave(event) {
    if (!hoverPointer(event)) return
    clearTimeout(openTimer)
    if (owner && mode === "float") scheduleClose()
  }

  open(event) {
    event.preventDefault()
    event.stopPropagation()
    if (owner === this && mode) return

    void show(this, prefersSheet() ? "sheet" : "float", { focus: true })
  }
}
