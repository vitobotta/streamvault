import { Controller } from "@hotwired/stimulus"

export default class extends Controller {
  static targets = ["track", "prevBtn", "nextBtn"]

  connect() {
    this.scrollAmount = 300
    this.updateTimer = null
    // The arrows also have to follow trackpad, touch and keyboard scrolling.
    this.track = this.trackTarget
    this.onScroll = () => this.updateButtons()
    this.track.addEventListener("scroll", this.onScroll, { passive: true })
    this.updateButtons()
  }

  disconnect() {
    this.track?.removeEventListener("scroll", this.onScroll)
    this.clearUpdateTimer()
  }

  prev() {
    this.trackTarget.scrollBy({ left: -this.scrollAmount * 2, behavior: "smooth" })
    this.scheduleUpdate()
  }

  next() {
    this.trackTarget.scrollBy({ left: this.scrollAmount * 2, behavior: "smooth" })
    this.scheduleUpdate()
  }

  scheduleUpdate() {
    this.clearUpdateTimer()
    this.updateTimer = setTimeout(() => {
      this.updateTimer = null
      this.updateButtons()
    }, 350)
  }

  clearUpdateTimer() {
    if (this.updateTimer) {
      clearTimeout(this.updateTimer)
      this.updateTimer = null
    }
  }

  updateButtons() {
    const track = this.trackTarget
    if (!this.hasPrevBtnTarget || !this.hasNextBtnTarget) return
    this.prevBtnTarget.classList.toggle("invisible", track.scrollLeft <= 10)
    this.nextBtnTarget.classList.toggle("invisible", track.scrollLeft + track.clientWidth >= track.scrollWidth - 10)
  }
}
