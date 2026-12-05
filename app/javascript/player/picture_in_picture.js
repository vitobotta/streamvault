// Every playback path renders into the single <video> element, so PiP
// is a browser call on that element rather than a new stream. Chrome
// (Android included) exposes the standard API; Safari exposes
// webkitSetPresentationMode. A browser with neither keeps the button
// hidden instead of showing a dead control.
//
// State (the change handler and the notice timer) stays on the player, like
// the other player services, so the controller's teardown can reach it.
export class PictureInPicture {
  constructor(player) {
    this.player = player
  }

  // Safari answers webkitSupportsPresentationMode for the mode it will
  // really grant. iPhone returns false for inline video and only grants
  // picture in picture from its native fullscreen player.
  supportsWebkitPresentationMode() {
    if (!this.player.hasVideoTarget) return false

    const video = this.player.videoTarget
    if (typeof video.webkitSetPresentationMode !== "function") return false
    return typeof video.webkitSupportsPresentationMode === "function"
      ? video.webkitSupportsPresentationMode("picture-in-picture") === true
      : true
  }

  supportsStandardPictureInPicture() {
    if (!this.player.hasVideoTarget) return false

    // A missing flag means the browser does not implement the property.
    // Only an explicit false means picture in picture is denied.
    return typeof this.player.videoTarget.requestPictureInPicture === "function" &&
      document.pictureInPictureEnabled !== false
  }

  pictureInPictureSupported() {
    return this.supportsWebkitPresentationMode() || this.supportsStandardPictureInPicture()
  }

  pictureInPictureActive() {
    if (!this.player.hasVideoTarget) return false

    const video = this.player.videoTarget
    return document.pictureInPictureElement === video ||
      video.webkitPresentationMode === "picture-in-picture"
  }

  setupPictureInPicture() {
    if (!this.player.hasPipButtonTarget || !this.player.hasVideoTarget) return
    this.reportPictureInPictureDiagnostic("pip_setup", { supported: this.pictureInPictureSupported() })
    if (!this.pictureInPictureSupported()) return

    this.player.pipButtonTarget.classList.remove("hidden")
    this.player.pipChangeHandler = () => this.updatePictureInPictureState()
    this.player.videoTarget.addEventListener("enterpictureinpicture", this.player.pipChangeHandler)
    this.player.videoTarget.addEventListener("leavepictureinpicture", this.player.pipChangeHandler)
    this.player.videoTarget.addEventListener("webkitpresentationmodechanged", this.player.pipChangeHandler)
    this.updatePictureInPictureState()
  }

  // Called from disconnect and before navigating away: a PiP window that
  // outlives its page would keep a detached element on screen.
  teardownPictureInPicture() {
    if (!this.player.hasVideoTarget) return

    if (this.player.pipChangeHandler) {
      this.player.videoTarget.removeEventListener("enterpictureinpicture", this.player.pipChangeHandler)
      this.player.videoTarget.removeEventListener("leavepictureinpicture", this.player.pipChangeHandler)
      this.player.videoTarget.removeEventListener("webkitpresentationmodechanged", this.player.pipChangeHandler)
      this.player.pipChangeHandler = null
    }
    if (this.pictureInPictureActive()) void this.exitPictureInPicture()
  }

  updatePictureInPictureState() {
    if (!this.player.hasPipButtonTarget) return

    const active = this.pictureInPictureActive()
    const label = active ? "Exit picture in picture" : "Picture in picture"
    this.player.pipButtonTarget.setAttribute("aria-pressed", active ? "true" : "false")
    this.player.pipButtonTarget.setAttribute("aria-label", label)
    this.player.pipButtonTarget.setAttribute("title", label)
    this.player.pipButtonTarget.classList.toggle("text-iris-400", active)
  }

  // WebKit refuses picture in picture in iOS Home Screen web apps, with no
  // API to detect it beyond the display mode itself. Say so instead of
  // pretending the tap failed.
  pictureInPictureBlockedByStandaloneMode() {
    return this.player.isIOS() && this.player.isStandaloneWebApp()
  }

  async togglePictureInPicture() {
    if (!this.player.hasVideoTarget) return
    this.reportPictureInPictureDiagnostic("pip_tap")
    if (this.pictureInPictureActive()) return this.exitPictureInPicture()

    if (this.pictureInPictureBlockedByStandaloneMode()) {
      this.reportPictureInPictureDiagnostic("pip_standalone_blocked")
      this.showPictureInPictureNotice(`Picture in picture isn't available in the Home Screen app. Open ${window.location.host} in Safari to use it.`)
      return
    }

    if (!this.pictureInPictureSupported()) return this.showPictureInPictureNotice()

    const video = this.player.videoTarget
    // iOS only enters PiP for an element that is playing. The click is
    // the gesture both play() and the PiP request need, so resume here
    // rather than leaving the user with a control that does nothing.
    if (video.paused) {
      this.player.userPaused = false
      void this.player.requestPlayback()
    }

    if (await this.enterPictureInPicture()) {
      this.reportPictureInPictureDiagnostic("pip_entered")
      return
    }

    // iPhone rejects both inline APIs and grants PiP only from its native
    // fullscreen player, whose own control bar carries the system PiP
    // button. Opening that player beats a tap with no visible effect; the
    // retry inside it covers devices that accept the request once the
    // native player owns the element.
    if (this.player.isIOS()) {
      this.reportPictureInPictureDiagnostic("pip_fallback_fullscreen")
      this.openNativePlayerForPictureInPicture()
      this.showPictureInPictureNotice("Picture in picture is not available here. Opening the fullscreen player instead.")
    }
    this.updatePictureInPictureState()
  }

  // Safari's presentation mode is the documented path there and keeps
  // working on iPhones whose standard request rejects. The standard API
  // stays as the fallback for Chromium and Firefox.
  async enterPictureInPicture() {
    const video = this.player.videoTarget

    if (this.supportsWebkitPresentationMode()) {
      try {
        video.webkitSetPresentationMode("picture-in-picture")
        // WebKit refuses a mode by doing nothing at all, so trust the
        // element state rather than the call returning.
        if (await this.confirmPictureInPicture()) return true
        this.reportPictureInPictureDiagnostic("pip_noop", { stage: "webkit" })
      } catch (error) {
        this.reportPictureInPictureDiagnostic("pip_error", { stage: "webkit", error })
        console.warn("Picture in picture could not start (webkit):", error?.name || "Error")
      }
    }

    if (this.supportsStandardPictureInPicture()) {
      try {
        await video.requestPictureInPicture()
        return true
      } catch (error) {
        this.reportPictureInPictureDiagnostic("pip_error", { stage: "standard", error })
        console.warn("Picture in picture could not start:", error?.name || "Error")
      }
    }

    return false
  }

  // Give the presentation-mode switch a moment to land, then report what
  // the element actually shows. iPhone answers the setter with silence,
  // so the mode change is the only honest signal.
  confirmPictureInPicture(timeoutMs = 400) {
    if (this.pictureInPictureActive()) return Promise.resolve(true)
    if (!this.player.hasVideoTarget) return Promise.resolve(false)

    const video = this.player.videoTarget
    return new Promise((resolve) => {
      let settled = false
      const finish = (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        video.removeEventListener?.("webkitpresentationmodechanged", check)
        video.removeEventListener?.("enterpictureinpicture", check)
        resolve(value)
      }
      const check = () => { if (this.pictureInPictureActive()) finish(true) }
      const timer = setTimeout(() => finish(this.pictureInPictureActive()), timeoutMs)

      video.addEventListener?.("webkitpresentationmodechanged", check)
      video.addEventListener?.("enterpictureinpicture", check)
    })
  }

  openNativePlayerForPictureInPicture() {
    const video = this.player.videoTarget
    if (video.webkitDisplayingFullscreen) return
    if (typeof video.webkitEnterFullscreen !== "function") return

    const retryInFullscreen = () => {
      video.removeEventListener("webkitbeginfullscreen", retryInFullscreen)
      void this.enterPictureInPicture()
    }

    video.addEventListener("webkitbeginfullscreen", retryInFullscreen)
    try {
      video.webkitEnterFullscreen()
    } catch (error) {
      video.removeEventListener("webkitbeginfullscreen", retryInFullscreen)
      console.warn("Picture in picture could not open the native player:", error?.name || "Error")
    }
  }

  showPictureInPictureNotice(message = "Picture in picture is not available for this video.") {
    if (!this.player.hasPipNoticeTarget) return

    this.player.pipNoticeTarget.textContent = message
    this.player.pipNoticeTarget.classList.remove("hidden")
    clearTimeout(this.player.pipNoticeTimer)
    this.player.pipNoticeTimer = setTimeout(() => {
      this.player.pipNoticeTarget.classList.add("hidden")
      this.player.pipNoticeTimer = null
    }, 6000)
  }

  // Temporary diagnosis for the iPhone path: the server log carries the
  // API surface this device actually exposes, which the phone itself
  // cannot show without a cable. Whitelisted fields only.
  reportPictureInPictureDiagnostic(eventName, { stage = null, error = null, supported = null } = {}) {
    try {
      const video = this.player.videoTarget
      const enabled = document.pictureInPictureEnabled
      const flags = [
        `wk=${typeof video?.webkitSetPresentationMode === "function" ? 1 : 0}`,
        `wkSup=${this.supportsWebkitPresentationMode() ? 1 : 0}`,
        `std=${typeof video?.requestPictureInPicture === "function" ? 1 : 0}`,
        `flag=${enabled === undefined ? "u" : (enabled ? 1 : 0)}`,
        `ios=${this.player.isIOS() ? 1 : 0}`,
        `sa=${this.player.isStandaloneWebApp() ? 1 : 0}`,
        `sup=${supported === null ? "?" : (supported ? 1 : 0)}`,
        `src=${String(video?.currentSrc || video?.src || "").split(":")[0].slice(0, 5)}`,
        `full=${video?.webkitDisplayingFullscreen ? 1 : 0}`
      ].join(";")

      const body = JSON.stringify({
        event: eventName,
        playback_id: this.player.playbackId,
        path: this.player.playbackPath(),
        ready_state: video?.readyState ?? 0,
        paused: Boolean(video?.paused),
        fetch_error: [ stage, error?.name ].filter(Boolean).join(":") || "none",
        fetch_error_message: flags
      })

      Promise.resolve(fetch("/streaming/stall_telemetry", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-CSRF-Token": document.querySelector("meta[name='csrf-token']")?.content
        },
        body,
        keepalive: true
      })).catch(() => {})
    } catch {
      // Diagnostics must never break playback.
    }
  }

  async exitPictureInPicture() {
    if (!this.player.hasVideoTarget) return

    const video = this.player.videoTarget
    try {
      if (video.webkitPresentationMode === "picture-in-picture" &&
        typeof video.webkitSetPresentationMode === "function") {
        video.webkitSetPresentationMode("inline")
      } else if (document.pictureInPictureElement && document.exitPictureInPicture) {
        await document.exitPictureInPicture()
      }
    } catch (error) {
      console.warn("Picture in picture could not exit:", error?.name || "Error")
    }
    this.updatePictureInPictureState()
  }
}
