import { Controller } from "@hotwired/stimulus"

// Artwork comes from a third-party host that has nothing for many older
// titles. A poster that fails to load gives way to the tile already used for
// titles without artwork, instead of the browser's broken-image icon with the
// alt text spilling over the card.
export default class extends Controller {
  static targets = ["image", "placeholder"]
  static classes = ["missing"]

  connect() {
    // A failure can settle before this controller connects, and an error
    // event that has already fired is never delivered again.
    if (this.hasImageTarget && this.imageTarget.complete && this.imageTarget.naturalWidth === 0) this.missing()
  }

  missing() {
    if (!this.hasImageTarget) return

    this.imageTarget.hidden = true
    if (this.hasPlaceholderTarget) this.placeholderTarget.hidden = false
    if (this.hasMissingClass) this.element.classList.add(...this.missingClasses)
  }
}
