export class HlsSessionClient {
  constructor(player, { fetcher = globalThis.fetch, documentRoot = globalThis.document } = {}) {
    this.player = player
    this.fetcher = fetcher
    this.documentRoot = documentRoot
  }

  async start() {
    this.player.cancelRemuxLoad()
    this.player.clearPlayPrompt()
    this.player.directPlayActive = false
    this.player.remuxDirectPlay = false
    this.player.primedDirectPlayUrl = null

    const source = this.player.sourceToken()
    if (!source) {
      console.warn("HLS: no direct URL available")
      return
    }

    try {
      const data = await this.startSession(source, this.player.startSecondsValue)
      if (!data) {
        this.showStartupFailure()
        return
      }

      this.player.hlsSessionId = data.session_id
      if (!await this.player.waitForPlaylist(data.playlist_url)) {
        // A session that was stopped or replaced while it was polled did
        // not fail: whatever replaced it owns the element now.
        if (this.player.hlsSessionId !== data.session_id) return
        console.warn("HLS: playlist not ready or ffmpeg failed")
        this.showStartupFailure()
        return
      }

      this.applyTimelineStart(data, this.player.startSecondsValue)
      this.player.videoTarget.autoplay = false
      this.player.videoTarget.src = data.playlist_url
      this.player.videoTarget.load()
      void this.player.requestPlayback()
    } catch (error) {
      console.warn("HLS: start error", error)
      this.showStartupFailure()
    }
  }

  async waitForPlaylist(playlistUrl) {
    const maxAttempts = 150
    const pollInterval = 200
    const minSegments = 2
    const fallbackAttempts = 100
    const sessionId = this.player.hlsSessionId

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      // A stopped or replaced session never produces this playlist.
      if (this.player.hlsSessionId !== sessionId) return false
      try {
        const response = await this.fetcher(playlistUrl)
        if (response.status === 404) return false
        if (response.status === 424) {
          try {
            const body = await response.json()
            console.warn("HLS: ffmpeg failed:", body.error)
          } catch {}
          return false
        }
        if (response.status === 200) {
          const text = await response.text()
          const segmentCount = (text.match(/#EXTINF/g) || []).length
          const minimumNeeded = attempt >= fallbackAttempts ? 1 : minSegments
          if (segmentCount >= minimumNeeded) return true
        }
      } catch {
        // Transient network errors remain pollable.
      }
      await new Promise((resolve) => setTimeout(resolve, pollInterval))
    }

    console.warn("HLS: playlist poll timed out after", maxAttempts * pollInterval / 1000, "s")
    return false
  }

  async restart(startSeconds) {
    this.clearSeekTimeout()
    this.player.videoTarget.pause()
    this.player.clearSubtitleCues()
    this.player.reloadTextSubtitlesAt(startSeconds)
    this.player.stopHlsSession()

    const source = this.player.sourceToken()
    if (!source) {
      console.warn("HLS seek: no direct URL available")
      this.failSeek(startSeconds)
      return
    }

    try {
      const data = await this.startSession(source, startSeconds)
      if (!data) {
        this.failSeek(startSeconds)
        return
      }

      this.player.hlsSessionId = data.session_id
      if (!await this.player.waitForPlaylist(data.playlist_url)) {
        if (this.player.hlsSessionId !== data.session_id) return
        console.warn("HLS seek: playlist not ready or ffmpeg failed")
        this.failSeek(startSeconds)
        return
      }

      this.applyTimelineStart(data, startSeconds)
      this.player.playbackObservation = null
      this.player.videoTarget.src = data.playlist_url
      this.player.videoTarget.load()
      void this.player.requestPlayback()

      const onPlaying = () => {
        this.finishSeek()
      }
      this.player.videoTarget.addEventListener("playing", onPlaying, { once: true })
      this.seekTimeoutId = setTimeout(() => {
        this.seekTimeoutId = null
        if (this.player.isSeeking) this.finishSeek()
      }, 30000)
    } catch (error) {
      console.warn("HLS seek: error", error)
      this.failSeek(startSeconds)
    }
  }

  async stop() {
    this.clearSeekTimeout()
    if (!this.player.hlsSessionId) return

    const sessionId = this.player.hlsSessionId
    this.player.hlsSessionId = null
    try {
      await this.fetcher(`/hls/${sessionId}/stop`, {
        method: "POST",
        headers: { "X-CSRF-Token": this.csrfToken() },
        keepalive: true
      })
    } catch {
      // Best-effort teardown; the server-side TTL is the fallback.
    }
  }

  // A copied session starts on the keyframe before the requested second,
  // and the server says where. The element's time 0 is that point, so the
  // timeline offset must be it too, or every position after it is off.
  applyTimelineStart(data, requestedSeconds) {
    const requested = Number(requestedSeconds) || 0
    const reported = Number(data?.start_seconds)
    const valid = data?.start_seconds != null && Number.isFinite(reported) &&
      reported >= 0 && reported <= requested
    const startSeconds = valid ? reported : requested
    this.player.startSecondsValue = startSeconds
    this.player.element.dataset.videoPlayerStartSecondsValue = startSeconds.toString()
  }

  async startSession(source, startSeconds) {
    const params = new URLSearchParams({ source })
    params.set("playback_id", this.player.playbackId)
    if (startSeconds && startSeconds > 0) params.set("start_seconds", startSeconds)
    if (this.player.quality && this.player.quality !== "auto") params.set("quality", this.player.quality)
    this.player.appendSelectedHlsTracks(params)

    const response = await this.fetcher("/hls/start", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "X-CSRF-Token": this.csrfToken()
      },
      body: params.toString()
    })

    if (!response.ok) {
      console.warn("HLS: start failed", response.status)
      return null
    }
    return response.json()
  }

  csrfToken() {
    return this.documentRoot?.querySelector("meta[name='csrf-token']")?.content
  }

  finishSeek() {
    this.clearSeekTimeout()
    this.player.isSeeking = false
    this.player.hideSeekingOverlay()
  }

  // The previous session is already stopped when a restart fails, so the
  // element has nothing to play. Say so and offer the same restart again
  // instead of hiding the overlay over a dead element.
  failSeek(startSeconds) {
    this.clearSeekTimeout()
    const targetSeconds = this.player.pendingSeekSeconds ?? startSeconds
    this.player.isSeeking = false
    this.player.pendingSeekSeconds = null
    this.player.showSeekingOverlay("Stream error. Tap to retry.", { force: true })
    this.player.setOverlayRetry(() => {
      this.player.isSeeking = true
      this.player.showSeekingOverlay("Seeking...")
      this.restart(targetSeconds)
    })
  }

  // The fallback timer of one seek must not release the overlay of the next.
  clearSeekTimeout() {
    clearTimeout(this.seekTimeoutId)
    this.seekTimeoutId = null
  }

  showStartupFailure() {
    if (!this.player.hasStartupOverlayTarget) return

    const label = this.player.startupOverlayTarget.querySelector("span.text-white")
    const detail = this.player.startupOverlayTarget.querySelector("span.text-sv-text-muted")
    if (label) label.textContent = "Stream failed to start"
    if (detail) detail.textContent = "Try going back and selecting another stream"
  }
}
