import { Controller } from "@hotwired/stimulus"

// Shown when the server gave no usable reason: a network failure, or an error
// page that is not JSON.
const FALLBACK_ERROR = "Could not update. Try again."

export default class extends Controller {
  static values = {
    state: String,
    url: String,
    active: Boolean,
    params: String,
    statusUrl: String
  }

  // Library and wishlist are independent lists: each button sends and renders
  // only its own flag. The shared container still serialises requests, so two
  // quick clicks cannot race each other into creating the entry twice.
  connect() {
    this.onStateChanged = (event) => this.render(Boolean(event.detail[this.stateValue]))
    this.onPageShow = (event) => { if (event.persisted) void this.refresh() }
    this.container = this.element.closest("[data-collection-actions]") || this.element.closest(".flex.gap-3.mt-6")
    this.container?.addEventListener("collection-state:changed", this.onStateChanged)
    window.addEventListener("pageshow", this.onPageShow)
  }

  disconnect() {
    this.container?.removeEventListener("collection-state:changed", this.onStateChanged)
    window.removeEventListener("pageshow", this.onPageShow)
  }

  async toggle(event) {
    event.preventDefault()
    event.stopPropagation()
    if (this.container?.dataset.collectionPending === "true") return

    this.setPending(true)
    this.clearError()

    try {
      const response = await fetch(this.urlValue, {
        method: "PATCH",
        headers: {
          "Accept": "application/json",
          "Content-Type": "application/x-www-form-urlencoded",
          "X-CSRF-Token": document.querySelector('meta[name="csrf-token"]')?.content
        },
        body: this.body(!this.activeValue)
      })
      // A body that is not JSON (an HTML error page, a CSRF failure) throws
      // here and takes the fallback below, like a network failure.
      const data = await response.json()
      if (!response.ok) {
        this.showError(data?.error || FALLBACK_ERROR)
        return
      }

      // Render this button from the response itself: the preview panel can
      // close while the request is in flight, which disconnects this
      // controller and its container listener, and the detached node is
      // reused when the panel reopens. The event only updates the siblings.
      const detail = { library: Boolean(data.library), wishlist: Boolean(data.wishlist) }
      this.render(detail[this.stateValue])
      this.container?.dispatchEvent(new CustomEvent("collection-state:changed", { detail, bubbles: false }))
    } catch {
      this.showError(FALLBACK_ERROR)
    } finally {
      this.setPending(false)
    }
  }

  // A failure has to be seen and heard: the button takes the error style and
  // the message goes into the action group's live region. Both stay until the
  // next attempt.
  showError(message) {
    this.element.classList.add("collection-btn--error")
    const region = this.statusRegion({ create: true })
    if (region) region.textContent = message
  }

  clearError() {
    this.element.classList.remove("collection-btn--error")
    const region = this.statusRegion()
    if (region) region.textContent = ""
  }

  // The views render the region; a container without one gets it here.
  statusRegion({ create = false } = {}) {
    if (!this.container) return null

    let region = this.container.querySelector("[data-collection-status]")
    if (!region && create) {
      region = document.createElement("p")
      region.className = "collection-status"
      region.dataset.collectionStatus = ""
      region.setAttribute("role", "status")
      this.container.append(region)
    }
    return region
  }

  async refresh() {
    if (!this.statusUrlValue) return

    try {
      const response = await fetch(this.statusUrlValue, { headers: { "Accept": "application/json" } })
      if (!response.ok) return
      const data = await response.json()
      this.render(Boolean(data[this.stateValue]))
    } catch {}
  }

  body(active) {
    const params = new URLSearchParams(this.paramsValue)
    params.set("list", this.stateValue)
    params.set("active", String(active))
    return params
  }

  setPending(pending) {
    if (!this.container) return

    this.container.dataset.collectionPending = pending ? "true" : "false"
    this.container.classList.toggle("pointer-events-none", pending)
    this.container.setAttribute("aria-busy", pending ? "true" : "false")
  }

  render(active) {
    this.activeValue = active
    this.element.classList.toggle("text-sv-accent", active)
    this.element.classList.toggle("text-sv-text-muted", !active)
    this.element.classList.toggle("collection-btn--active", active)
    this.element.classList.remove("collection-btn--error")
    this.element.setAttribute("aria-pressed", String(active))
    // Same wording as the server-rendered title in the views.
    this.element.title = active ? `Remove from ${this.stateValue}` : `Add to ${this.stateValue}`

    // Labelled action buttons keep their text; only the glyph swaps.
    const icon = this.element.querySelector("[data-toggle-icon]")
    const label = this.element.querySelector("[data-toggle-label]")
    if (label) {
      label.textContent = active
        ? (this.stateValue === "library" ? "In library" : "On wishlist")
        : (this.stateValue === "library" ? "Library" : "Wishlist")
    }

    // Static glyph markup only, never user data - safe for innerHTML.
    const markup = this.stateValue === "library"
      ? (active
        ? '<svg class="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12.5 4.5 4.5L19 7"/></svg>'
        : '<svg class="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M5 12h14"/></svg>')
      : '<svg class="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20s-7.5-4.6-7.5-9.6A4.4 4.4 0 0 1 12 7.4a4.4 4.4 0 0 1 7.5 3C19.5 15.4 12 20 12 20Z"/></svg>'

    if (icon) {
      icon.innerHTML = markup
    } else {
      this.element.innerHTML = markup
    }
  }
}
