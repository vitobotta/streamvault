import { Controller } from "@hotwired/stimulus"

// The checkbox inside each pill does the toggling, so a mouse click on the
// label, Space on the focused checkbox and assistive technology all work the
// same way. This controller only repaints the pill to match.
export default class extends Controller {
  static targets = ["pill"]

  connect() {
    this.onChange = (event) => {
      const pill = this.pillTargets.find((candidate) => candidate.contains(event.target))
      if (pill) this.paint(pill)
    }
    this.element.addEventListener("change", this.onChange)
  }

  disconnect() {
    this.element.removeEventListener("change", this.onChange)
  }

  paint(pill) {
    const selected = Boolean(pill.querySelector("input")?.checked)
    pill.dataset.selected = String(selected)
    pill.style.backgroundColor = selected ? "var(--color-iris-600)" : "oklch(1 0 0 / 0.05)"
    pill.style.color = selected ? "var(--color-on-accent)" : "var(--color-ink-300)"
  }
}
