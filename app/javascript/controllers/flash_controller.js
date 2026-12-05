import { Controller } from "@hotwired/stimulus"

export default class extends Controller {
  static values = { persistent: Boolean }

  connect() {
    // Errors stay until dismissed: five seconds is not enough to read one and
    // act on it. Notices still clear themselves.
    if (this.persistentValue) return

    this.hideTimer = setTimeout(() => this.dismiss(), 5000)
  }

  disconnect() {
    if (this.hideTimer) {
      clearTimeout(this.hideTimer)
      this.hideTimer = null
    }
  }

  dismiss() {
    if (this.hideTimer) clearTimeout(this.hideTimer)
    this.element.classList.add("opacity-0", "transition-opacity", "duration-500")
    this.hideTimer = setTimeout(() => this.element.classList.add("hidden"), 500)
  }
}
