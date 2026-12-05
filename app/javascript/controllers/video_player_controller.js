import { Controller } from "@hotwired/stimulus"
import { WebVttParser } from "player/web_vtt_parser"
import { PlaybackCoordinator } from "player/playback_coordinator"
import { nextEpisodePromptStart } from "player/next_episode_prompt"
import { introSkipRange, introSkipVisible } from "player/intro_skip"

const MIN_VALID_DURATION_SECONDS = 60
const SUBTITLE_STARTUP_WINDOW_SECONDS = 5
const SUBTITLE_STARTUP_LOOK_BEHIND_SECONDS = 2
const STREAM_STALL_TIMEOUT_MS = 60000
const BUFFER_AHEAD_SECONDS = 30
const BUFFER_AHEAD_MAX_WAIT_MS = 15000
// A seek restarts the MSE session and its forward buffer from zero. Waiting
// for the 30s startup cushion there meant every seek sat through ~11s of
// encoding (30s of media at roughly 2.5x realtime on a 4K HEVC transcode)
// before the first frame appeared. The seeking overlay already tells the user
// the jump is in progress, so a seek resumes on a small cushion and lets the
// paced producer build the rest. 4s covers the 2-4s write gaps observed on 4K
// HEVC without letting playback outrun the encoder.
const SEEK_RESUME_BUFFER_SECONDS = 4
// After a stall, rebuild a meaningful buffer before resuming so ffmpeg
// can catch up and transient upstream dips don't cause immediate
// re-stall. 10s absorbs variable-rate sources (RealDebrid links from
// torrent swarms, HEVC transcode below 1×) without making the user wait
// 30s. The original 30s was raised to fix a userPaused auto-resume bug
// that has since been fixed — 10s is sufficient to absorb transcode dips
// while keeping the wait tolerable.
const REBUFFER_AHEAD_SECONDS = 10
// Stall watchdog timeout for rebuffer stalls (playback already started).
// Must be longer than REBUFFER_MAX_WAIT_MS so the deadline (which resumes
// with partial buffer) fires before the watchdog (which reconnects).
// 20s gives ffmpeg time to accumulate buffer; if no data arrives for 20s
// the fetch is truly dead.
const REBUFFER_STALL_TIMEOUT_MS = 20000
// Maximum time to wait for the rebuffer gate (REBUFFER_AHEAD_SECONDS)
// before resuming with whatever buffer has accumulated.  On a slow
// or trickling source, data arrives in small bursts that never reach
// the gate threshold — without a deadline, the video would sit on
// "Buffering" forever.  12s gives ffmpeg time to build buffer even on
// a slow source; the stall watchdog handles a genuinely dead source.
const REBUFFER_MAX_WAIT_MS = 12000
const MSE_FORWARD_BUFFER_HIGH_SECONDS = 45
// The gap between the high and low water marks is how long the reader
// stays parked once the forward cushion is full, and parking is what
// starves the response. One second of playback drains one second of
// cushion, so 45→42 caps a park at ~3s. The band only means anything
// while appends keep up with reads: the read loop below also waits for
// an in-flight append whenever a complete fragment is already queued
// (see MSE_APPEND_WAIT_TIMEOUT_MS), so the cushion it measures includes
// everything read but not yet appended.
const MSE_FORWARD_BUFFER_LOW_SECONDS = 42
const MSE_PENDING_BUFFER_HIGH_BYTES = 16 * 1024 * 1024
const MSE_PENDING_BUFFER_LOW_BYTES = 8 * 1024 * 1024
const MSE_CAPACITY_POLL_MS = 250
// A queued fragment that is already complete must land before the reader
// pulls more bytes. Without this, the loop drains everything the browser
// has buffered in one microtask burst while `updateend` tasks wait, so the
// 45/42 band trails an unappended byte queue by up to MSE_PENDING_BUFFER_
// HIGH_BYTES and every park overshoots. The wait is bounded: if no
// updateend arrives the reader resumes anyway, and a fragment that is not
// yet whole never blocks the read (it could not be appended at all).
const MSE_APPEND_WAIT_TIMEOUT_MS = 1000
// Seamless continuation: when a stream body dies mid-film, a new /transcode
// response at the buffered end is appended into the same SourceBuffer
// instead of rebuilding the MediaSource (which is the black frame). One
// second of overlap replaces the last second of old frames rather than
// risking a gap, because a re-encode starts on an IDR at the requested
// timestamp but not necessarily the same frame the old encoder emitted.
const CONTINUATION_OVERLAP_SECONDS = 1.0
// Below this much forward buffer a continuation cannot outrun playback, so
// the MediaSource swap (the old recovery) is the only option left.
const CONTINUATION_MIN_CUSHION_SECONDS = 8
// A paused element keeps its cushion fixed. Defer the continuation until
// playback resumes, unless the cushion is already this low, so a long pause
// cannot loop reconnects while the user is away.
const CONTINUATION_PAUSE_CUSHION_SECONDS = 10
// A hole at the join smaller than this is jumped once; a larger one means
// the two responses are not on the same timeline and the session is swapped.
const CONTINUATION_MAX_JOIN_GAP_SECONDS = 1.0
const CONTINUATION_MAX_FAILURES = 2
// The replacement response must deliver its first bytes before the cushion
// drains to this; below it the swap is the only recovery left.
const CONTINUATION_FIRST_CHUNK_DEADLINE_SECONDS = 5
const CONTINUATION_SOURCE_BUFFER_IDLE_MS = 2000
// A capacity wait shorter than this is ordinary loop noise; anything
// longer means the read loop was genuinely parked (client backpressure).
const MSE_READ_PAUSE_RECORD_MS = 5
// Puma aborts a live response whose socket stays unwritable for 10s
// (Puma::Const::WRITE_TIMEOUT in Response#fast_write_str). A parked
// reader fills the kernel and proxy buffers, so Puma's wait expires and
// the body dies mid-film: the player then burns its cushion and rebuilds
// the MSE session, which is the black frame followed by a still frame
// before playback resumes. Never let the response go unread this long,
// even when the element is paused or frozen and the cushion stops
// draining, so the write always makes progress inside Puma's window.
const MSE_READ_LIVENESS_MS = 4000
const MSE_MIME_TYPE = 'video/mp4; codecs="avc1.640028,mp4a.40.2"'
const REMUX_PRESENTATION_PROBE_SECONDS = 0.001
const REMUX_PRESENTATION_PROBE_TIMEOUT_MS = 500
const MAX_REMUX_PRESENTATION_OFFSET_SECONDS = 1
const REMUX_SEEK_TOLERANCE_SECONDS = 0.25
const REMUX_SEEK_TIMEOUT_MS = 500
const INTERACTIVE_SELECTOR = "button, a, input, textarea, select, [contenteditable='true']"
// Arrow-key seek step. Large enough to be a useful jump, small enough
// that a couple of presses do not overshoot a scene.
const KEYBOARD_SEEK_STEP_SECONDS = 15
// Land just past the intro's last frame; seeking to the exact boundary can
// show a fraction of a second of it and reads as a failed skip.
const INTRO_SKIP_LEAD_SECONDS = 0.25
const SAFARI_AUTOPLAY_GUIDANCE_KEY = "streamvault:safari-autoplay-guidance-seen"
// Remembers the quality menu across page loads; episode changes keep the rung.
const QUALITY_STORAGE_KEY = "streamvault:quality"
const QUALITY_OPTIONS = [ "auto", "1080p", "720p", "480p" ]

export default class extends Controller {
  static get targets() {
    return [
      "video", "controls", "seekBar", "seekFilled", "seekBuffered", "seekHandle",
      "playButton", "playIcon", "pauseIcon", "currentTime", "durationDisplay",
      "volumeIcon", "muteIcon", "startupOverlay", "startupStatus", "autoplayGuidance", "autoplayPlayButton",
      "seekingOverlay", "seekingOverlayMessage", "sourceInfo", "sourceToggle", "sourceDetails", "sourceUrl",
      "sourceFilename", "backButton", "audioControls", "audioMenu", "audioOptions", "audioButtonLabel",
      "subtitleControls", "subtitleMenu", "subtitleOptions", "subtitleButtonLabel", "subtitleOverlay",
      "nextEpisodePrompt", "nextEpisodeButton", "nextEpisodeStatus", "nextEpisodeLabel",
      "introPrompt",
      "titleLabel", "positionLabel", "speedControls", "speedMenu", "speedButtonLabel",
      "pipButton", "pipNotice", "quality",
      "muteButton", "audioButton", "subtitleButton", "speedButton"
    ]
  }
  static get values() {
    return {
      streamingUrl: String, source: String, directStreamUrl: String, filename: String, imdbId: String, type: String,
      directPlayHint: Boolean,
      season: String, episode: String, resumeAt: String, startSeconds: Number,
      title: String, duration: Number, posterUrl: String,
      defaultLanguage: String, preferredLanguages: String,
      tracksUrl: String, seekUrl: String, subtitlesUrl: String, resumeUrl: String,
      nextEpisodeUrl: String, nextEpisodePromptSeconds: { type: Number, default: 90 }
    }
  }

  connect() {
    this.invalidatePlaybackRequest()
    this.playbackDisconnected = false
    this.nextEpisode = null
    this.nextEpisodeRequest = null
    this.nextEpisodeAbortController = null
    this.advancingEpisode = false
    this.progressInterval = null
    this.playbackRate = 1
    this.uiHideTimer = null
    this.knownDuration = this.validDuration(this.durationValue) ? this.durationValue : 0
    this.isSeeking = false
    this.isDragging = false
    this.mouseMoveHandler = this.onMouseMove.bind(this)
    this.keydownHandler = this.onKeyDown.bind(this)
    this.videoClickHandler = this.onVideoClick.bind(this)
    this.documentClickHandler = this.onDocumentClick.bind(this)
    this.updatePlayIconHandler = this.updatePlayIcon.bind(this)
    this.timeUpdateHandler = this.onTimeUpdate.bind(this)
    this.progressHandler = this.onProgress.bind(this)
    this.volumeChangeHandler = this.updateVolumeIcon.bind(this)
    this.videoWaitingHandler = () => this.onVideoWaiting()
    this.videoReadyHandler = () => this.onVideoReady()
    this.playbackObservationResetHandler = () => {
      this.playbackObservation = null
      clearTimeout(this.bufferingOverlayTimer)
      this.bufferingOverlayTimer = null
      this.updateNextEpisodePrompt()
    }
    // Transcode quality: "auto" lets the server pick (CRF, capped at 1080p).
    // A fixed rung caps resolution and bitrate; auto mode also steps down a
    // rung after repeated stalls so a slow link settles instead of looping.
    this.quality = this.storedQuality()
    this.autoQuality = this.quality === "auto"
    this.autoQualityStalls = 0
    this.syncQualitySelect()
    this.audioTracks = []
    this.subtitleTracks = []
    this.selectedAudioStream = this.currentUrlParam("audio_stream")
    this.selectedSubtitleStream = this.currentUrlParam("subtitle_stream")
    this.subtitleCues = []
    this.subtitleWindowStart = null
    this.subtitleWindowEnd = null
    this.subtitleLoading = false
    this.subtitleLoadToken = 0
    this.subtitleAbortController = null
    this.subtitleRetryAfter = 0
    this.subtitlePrefetches = new Map()
    this.subtitlePrefetchResults = new Map()
    this.subtitlePlaybackHoldToken = null
    this.tracksData = null
    this.introRange = null
    this.introRangeResolved = false
    this.introDismissed = false
    this.mediaTracksLoaded = false
    this.directPlayActive = false
    this.primedDirectPlayUrl = null
    this.startupOverlayHideTimer = null
    this.playPromptCleanup = null
    this.dragMoveHandler = null
    this.suppressNextSeekClick = false
    this.suppressSeekClickTimer = null
    this.mediaSource = null
    this.sourceBuffer = null
    this.fetchController = null
    this.mseFetchEnded = false
    this.pendingSeekSeconds = null
    this.remuxLoadToken = 0
    this.remuxSeekController = null
    this.remuxLoadCleanup = null
    this.stallWatchdogTimer = null
    this.bufferingOverlayTimer = null
    this.pendingAppendBuffer = null
    this.quotaRetryTimer = null
    this.quotaBlockedAtTime = null
    this.mseReadPaused = false
    this.mseQuotaErrorCount = 0
    this.maxParkMs = 0
    // Seamless continuation state (see continueMseStream). continuationCount
    // and continuationFailures describe the entire playback, not one session:
    // a source that failed two continuations falls back to session swaps.
    this.continuationCount = 0
    this.continuationFailures = 0
    this.continuationInFlight = false
    this.continuationAwaitingFirstAppend = false
    this.continuationAppendBaseline = 0
    this.continuationFirstChunkAt = null
    this.continuationFailureAt = null
    this.continuationGapMs = null
    this.continuationGapJump = null
    this.continuationDeadlineTimer = null
    this.continuationDeferTimer = null
    this.continuationLoadId = 0
    this.lastResumeOffsetSeconds = null
    this.mseEndReason = null
    this.systemRebufferPaused = false
    this.rebufferDeadlineTimer = null
    this.bufferAheadDeadlineTimer = null
    this.prematureEndRecoveryTimer = null
    this.lastProgressTime = 0
    this.lastProgressPosition = 0
    this.lastBufferEnd = 0
    this.lastBufferDataTime = 0
    this.lastProgressEventTime = 0
    this.progressWatchdogArmed = false
    this.streamRecoveryActive = false
    this.playbackStarted = false
    this.isStalled = false
    // Set by a seek; lets the restarted MSE session resume on a small
    // forward buffer instead of the full startup cushion.
    this.seekResumePending = false
    this.playbackObservation = null
    // True when the user deliberately paused (button/spacebar). The
    // rebuffer gate in maybeStartPlayback must never auto-resume a
    // user pause — only a rebuffer pause (buffer ran dry).
    this.userPaused = false
    // True once navigateBack has saved progress and aborted the fetch;
    // suppresses the duplicate save in the beforeunload handler.
    this.navigatingAway = false
    this.bufferAheadDeadline = null
    this.rebufferDeadline = null
    this.mseSupported = window.MediaSource && MediaSource.isTypeSupported(MSE_MIME_TYPE)
    this.hlsSessionId = null
    this.playbackId = globalThis.crypto?.randomUUID?.() ||
      `${Date.now()}-${Math.random().toString(16).slice(2)}`


    // Show source info
    this.sourceInfoTarget.classList.remove("hidden")
    this.sourceUrlTarget.textContent = "Protected debrid source"
    this.sourceFilenameTarget.textContent = this.filenameValue || "Unknown"
    this.showOverlayUi()
    this.element.addEventListener("mousemove", this.mouseMoveHandler)
    document.addEventListener("keydown", this.keydownHandler)
    document.addEventListener("click", this.documentClickHandler)
    // Video event listeners
    this.videoTarget.addEventListener("click", this.videoClickHandler)
    this.videoTarget.addEventListener("play", this.updatePlayIconHandler)
    this.videoTarget.addEventListener("pause", this.updatePlayIconHandler)
    this.videoTarget.addEventListener("timeupdate", this.timeUpdateHandler)
    this.videoTarget.addEventListener("progress", this.progressHandler)
    this.videoTarget.addEventListener("volumechange", this.volumeChangeHandler)
    this.videoTarget.addEventListener("waiting", this.videoWaitingHandler)
    this.videoTarget.addEventListener("playing", this.videoReadyHandler)
    for (const event of ["seeking", "seeked", "emptied"]) {
      this.videoTarget.addEventListener(event, this.playbackObservationResetHandler)
    }
    // canplay is intentionally NOT listened to — it fires when the browser
    // has just one frame, which hides the buffering overlay prematurely
    // during a stall. Confirm playback through "playing" or forward motion.
    this.videoEndedHandler = () => this.onVideoEnded()
    this.videoTarget.addEventListener("ended", this.videoEndedHandler)
    this.videoErrorHandler = (e) => this.onVideoError(e)
    this.videoTarget.addEventListener("error", this.videoErrorHandler)

    this.pipChangeHandler = null
    this.setupPictureInPicture()

    // Resume: transcode streams already start at the resume position
    // via ffmpeg -ss, so no client-side seek needed.  Direct play uses
    // the native <video> element which seeks via Range requests.

    // Duration: probe in the background via AJAX — never block video
    // playback. The video starts immediately; the seek bar populates
    // when the probe completes (usually a few seconds).
    this.currentTimeTarget.textContent = this.formatTime(this.startSecondsValue)
    this.updateDurationDisplay()
    this.onTimeUpdate()
    this.syncStartupOverlay()
    this.playbackCoordinator().connect()
    this.probeDuration()
    void this.loadNextEpisode()

    // Save progress on page unload — but skip if navigateBack already
    // saved (navigatingAway flag prevents a duplicate save).
    this.beforeUnloadHandler = () => { if (!this.navigatingAway) this.saveProgressSync() }
    window.addEventListener("beforeunload", this.beforeUnloadHandler)
    // Safari on iOS does not reliably fire beforeunload, and an HLS session
    // has no connection whose drop would end it: without this its ffmpeg
    // keeps running until the server's idle sweep.
    this.pageHideHandler = () => {
      if (!this.navigatingAway) this.saveProgressSync()
      void this.stopHlsSession()
    }
    window.addEventListener("pagehide", this.pageHideHandler)
    // A page restored from the back/forward cache comes back with its stream
    // already torn down by navigateBack or the pagehide handler. Start over
    // rather than present a player that can never play.
    this.pageShowHandler = (event) => { if (event.persisted) window.location.reload() }
    window.addEventListener("pageshow", this.pageShowHandler)
  }

  disconnect() {
    this.invalidatePlaybackRequest()
    this.playbackDisconnected = true
    this.nextEpisodeAbortController?.abort()
    this.updateNextEpisodePrompt()
    this.playbackCoordinator().disconnect()
    // Save progress only if navigateBack hasn't already done it.
    if (!this.navigatingAway) this.saveProgressSync()
    this.clearUiHideTimer()
    this.clearStartupOverlayTimer()
    this.clearPlayPrompt()
    this.clearSuppressSeekClickTimer()
    this.clearOverlayRetry()
    this.clearStallWatchdog()
    clearTimeout(this.bufferingOverlayTimer)
    clearTimeout(this.quotaRetryTimer)
    clearTimeout(this.rebufferDeadlineTimer)
    clearTimeout(this.bufferAheadDeadlineTimer)
    clearTimeout(this.prematureEndRecoveryTimer)
    clearTimeout(this.pipNoticeTimer)
    this.cancelMseContinuation()
    this.playbackStarted = false
    this.bufferAheadDeadline = null
    this.rebufferDeadline = null
    this.cancelRemuxLoad()
    this.remuxLoadToken += 1
    this.pendingAppendBuffer = null
    this.systemRebufferPaused = false
    this.cancelSeekDrag()
    this.teardownPictureInPicture()
    this.element.removeEventListener("mousemove", this.mouseMoveHandler)
    document.removeEventListener("keydown", this.keydownHandler)
    document.removeEventListener("click", this.documentClickHandler)
    this.videoTarget.removeEventListener("click", this.videoClickHandler)
    this.videoTarget.removeEventListener("play", this.updatePlayIconHandler)
    this.videoTarget.removeEventListener("pause", this.updatePlayIconHandler)
    this.videoTarget.removeEventListener("timeupdate", this.timeUpdateHandler)
    this.videoTarget.removeEventListener("progress", this.progressHandler)
    this.videoTarget.removeEventListener("volumechange", this.volumeChangeHandler)
    this.videoTarget.removeEventListener("waiting", this.videoWaitingHandler)
    this.videoTarget.removeEventListener("playing", this.videoReadyHandler)
    for (const event of ["seeking", "seeked", "emptied"]) {
      this.videoTarget.removeEventListener(event, this.playbackObservationResetHandler)
    }
    this.videoTarget.removeEventListener("ended", this.videoEndedHandler)
    this.videoTarget.removeEventListener("error", this.videoErrorHandler)
    window.removeEventListener("beforeunload", this.beforeUnloadHandler)
    window.removeEventListener("pagehide", this.pageHideHandler)
    window.removeEventListener("pageshow", this.pageShowHandler)
    this.removeTextSubtitleTrack()
    if (this.fetchController) { this.fetchController.abort(); this.fetchController = null }
    this.bufferQueue = []
    this.fmp4Buffer = null
    this.fmp4BufferSize = 0
    this.pendingSeekSeconds = null
    // Skip video element teardown when navigating away — the page is
    // being destroyed and pauseAndDetachVideo's videoTarget.load()
    // forces a synchronous decode-pipeline flush that blocks the
    // main thread, delaying the new page from rendering.  The browser
    // tears down the video element during unload.
    if (!this.navigatingAway) this.pauseAndDetachVideo()
  }

  async probeDuration() {
    // The streaming page normally already carries Cinemeta/watch-history
    // duration. Avoid opening the remote media with a redundant FFprobe while
    // the compatibility probe is trying to produce the first playable frame.
    if (this.validDuration(this.knownDuration)) return

    try {
      const source = this.sourceToken()
      if (!source) return

      const response = await fetch(`/transcode/duration?source=${encodeURIComponent(source)}`)
      const data = await response.json()
      const probedDuration = Number(data.duration)
      if (this.validDuration(probedDuration)) {
        this.knownDuration = probedDuration
        this.updateDurationDisplay()
        // Now that we know the duration, position the seek bar at the
        // current playback point (which starts at startSecondsValue).
        this.onTimeUpdate()
      }
    } catch (e) {
      console.warn("Duration probe failed:", e)
    }
  }

  sourceToken() {
    if (this.hasSourceValue && this.sourceValue) return this.sourceValue

    try {
      const url = new URL(this.streamingUrlValue, window.location.origin)
      return url.searchParams.get("source")
    } catch {
      return null
    }
  }

  currentUrlParam(name) {
    try {
      const url = new URL(this.streamingUrlValue || this.videoTarget.currentSrc || this.videoTarget.src, window.location.origin)
      return url.searchParams.get(name)
    } catch {
      return null
    }
  }

  urlWithPlaybackId(value) {
    const url = new URL(value, window.location.origin)
    url.searchParams.set("playback_id", this.playbackId)
    return url.pathname + url.search
  }
  playbackCoordinator() {
    this._playbackCoordinator ||= new PlaybackCoordinator(this, {
      fetcher: (...args) => fetch(...args),
      documentRoot: document,
      origin: window.location.origin,
      userAgent: () => globalThis.navigator?.userAgent || "",
      createMediaSource: () => new MediaSource(),
      createObjectUrl: (value) => URL.createObjectURL(value),
      revokeObjectUrl: (value) => URL.revokeObjectURL(value)
    })
    return this._playbackCoordinator
  }

  playbackEngine() {
    return this.playbackCoordinator().engine
  }


  primeDirectPlay() {
    return this.playbackEngine().primeDirectPlay()
  }

  setupMseSource(streamUrl) {
    // The new session restarts the element timeline, so the previous
    // session's freeze clock must not carry over (see startProgressWatchdog).
    this.stopProgressWatchdog()
    // A swap or seek replaces the SourceBuffer: an in-flight continuation
    // belongs to the session being discarded.
    this.cancelMseContinuation()
    this.continuationGapJump = null
    this.lastResumeOffsetSeconds = null
    return this.playbackEngine().setupMseSource(streamUrl)
  }

  // iPhone and iPod Touch don't support MediaSource Extensions.
  // iPad (iPadOS 17.1+) supports ManagedMediaSource, so the MSE
  // path works there — exclude it explicitly.
  isIOS() {
    return this.playbackEngine().isIOS()
  }

  isSafari() {
    return this.playbackEngine().isSafari()
  }

  isChromium() {
    return this.playbackEngine().isChromium()
  }

  isHls() {
    return this.playbackEngine().isHls()
  }

  isDirectPlay() {
    return this.playbackEngine().isDirectPlay()
  }

  isNativeDirectPlay() {
    return this.playbackEngine().isNativeDirectPlay()
  }

  playbackTimelineOffset() {
    return this.playbackEngine().timelineOffset()
  }

  isRemuxDirectPlay() {
    return this.playbackEngine().isRemuxDirectPlay()
  }

  directPlayEligible() {
    return this.playbackEngine().directPlayEligible()
  }

  defaultAudioStreamIndex() {
    return this.playbackEngine().defaultAudioStreamIndex()
  }

  remuxDirectEligible() {
    return this.playbackEngine().remuxDirectEligible()
  }

  browserCanPlayCodec(codec) {
    return this.playbackEngine().browserCanPlayCodec(codec)
  }

  platformSupportsHevc() {
    return this.playbackEngine().platformSupportsHevc()
  }

  // Start direct play: set <video> src to the proxied RD URL so the
  // browser downloads at network speed.  No ffmpeg, no MSE, no box
  // parser — the browser handles everything natively.
  startDirectPlay() {
    this.directPlayActive = true
    this.remuxDirectPlay = false
    this.isSeeking = false
    this.subtitlePlaybackHoldToken = null
    this.streamRecoveryAttempts = 0
    this.streamRecoveryActive = false

    if (this.mediaSource) {
      if (this.mediaSource.readyState === "open") { try { this.mediaSource.endOfStream() } catch {} }
      this.mediaSource = null
      this.sourceBuffer = null
    }
    if (this.fetchController) { this.fetchController.abort(); this.fetchController = null }

    const directUrl = this.urlWithPlaybackId(this.directStreamUrlValue)
    const play = () => { void this.requestPlayback() }
    const seekAndPlay = () => {
      if (this.startSecondsValue <= 0) {
        play()
        return
      }

      const targetSeconds = this.startSecondsValue
      const onSeeked = () => play()
      this.videoTarget.addEventListener("seeked", onSeeked, { once: true })
      try {
        this.videoTarget.currentTime = targetSeconds
      } catch {
        this.videoTarget.removeEventListener("seeked", onSeeked)
        play()
      }
    }

    // Keep an already-primed source alive. Reassigning it would discard the
    // MP4 index Chromium downloaded in parallel with the track probe.
    // A primed source that already failed did so while direct play was not
    // active, so onVideoError ignored it. Load it again and let the normal
    // error path choose a fallback.
    this.videoTarget.autoplay = false
    const primed = this.primedDirectPlayUrl === directUrl && !this.videoTarget.error
    if (primed && this.videoTarget.readyState >= 1) {
      seekAndPlay()
    } else {
      if (this.startSecondsValue > 0) this.onDirectPlayMetadata(seekAndPlay)
      if (!primed) this.videoTarget.src = directUrl
      if (this.startSecondsValue <= 0) play()
    }
    this.primedDirectPlayUrl = null
    // Don't set playbackStarted=true or start progress watchdog here —
    // onVideoReady() sets them when "playing" fires.
  }

  // Run a callback on the metadata of the native source being loaded now.
  // The element is reused by every later reload and fallback path, and a
  // native seek target is an absolute time that must never be applied to a
  // session-relative MSE, HLS or remux timeline.
  onDirectPlayMetadata(callback) {
    const loadToken = this.directPlayLoadToken = (this.directPlayLoadToken || 0) + 1
    this.videoTarget.addEventListener("loadedmetadata", () => {
      if (loadToken !== this.directPlayLoadToken || !this.isNativeDirectPlay()) return
      callback()
    }, { once: true })
  }

  // Position on the source timeline while a direct path is active. A native
  // source that failed before its metadata reports currentTime 0, so the
  // start position it was asked for is the only known answer.
  directPlayPosition() {
    if (this.isNativeDirectPlay() && this.videoTarget.readyState < 1) return this.startSecondsValue || 0
    return this.currentPlaybackPosition()
  }

  // Leave native or remux direct play and return the position to carry onto
  // the next path. Native time is absolute while every other path adds
  // startSecondsValue, so the position is read before the flags flip and the
  // offset is dropped: a later currentPlaybackPosition() then still agrees.
  leaveDirectPlay() {
    const position = this.directPlayPosition()
    if (this.isNativeDirectPlay() && !(this.videoTarget.readyState < 1)) {
      this.startSecondsValue = 0
      this.element.dataset.videoPlayerStartSecondsValue = "0"
    }
    this.directPlayActive = false
    this.remuxDirectPlay = false
    return position
  }

  // Start remux direct play. Non-zero positions resolve to the preceding
  // source keyframe, but ffmpeg receives the exact target so Matroska seeking
  // does not jump back by a second cue. The native element skips the copied
  // pre-roll when its fMP4 timeline is seekable; otherwise the verified seek
  // falls back to the exact MSE/transcode path rather than playing misaligned
  // video and audio.
  async startRemuxDirectPlay() {
    this.directPlayActive = true
    this.remuxDirectPlay = true
    this.isSeeking = false
    this.subtitlePlaybackHoldToken = null
    this.streamRecoveryAttempts = 0
    this.streamRecoveryActive = false

    if (this.mediaSource) {
      if (this.mediaSource.readyState === "open") { try { this.mediaSource.endOfStream() } catch {} }
      this.mediaSource = null
      this.sourceBuffer = null
    }
    if (this.fetchController) { this.fetchController.abort(); this.fetchController = null }

    await this.loadRemuxAt(this.startSecondsValue)
  }

  async loadRemuxAt(targetSeconds) {
    this.cancelRemuxLoad()
    const token = ++this.remuxLoadToken
    const seekController = new AbortController()
    this.remuxSeekController = seekController
    const plan = await this.loadRemuxSeekPlan(targetSeconds, seekController.signal)
    if (this.remuxSeekController === seekController) this.remuxSeekController = null
    if (token !== this.remuxLoadToken) return
    if (!plan) {
      this.fallbackRemuxToMse(targetSeconds)
      return
    }

    const anchorSeconds = Number(plan.anchor_seconds)
    const inputSeekSeconds = Number(plan.input_seek_seconds ?? targetSeconds)
    const skipSeconds = Number(plan.skip_seconds)
    if (!Number.isFinite(anchorSeconds) || !Number.isFinite(inputSeekSeconds) || !Number.isFinite(skipSeconds)) {
      this.fallbackRemuxToMse(targetSeconds)
      return
    }

    this.startSecondsValue = anchorSeconds
    this.element.dataset.videoPlayerStartSecondsValue = anchorSeconds.toString()
    this.loadRemuxSource(
      this.buildRemuxDirectUrl(inputSeekSeconds, token),
      skipSeconds,
      targetSeconds,
      token
    )
  }

  async loadRemuxSeekPlan(targetSeconds, signal = null) {
    const source = this.sourceToken()
    if (!source) return null

    try {
      const endpoint = this.hasSeekUrlValue ? this.seekUrlValue : "/transcode/seek"
      const url = new URL(endpoint, window.location.origin)
      url.searchParams.set("source", source)
      url.searchParams.set("start_seconds", targetSeconds)
      const response = await fetch(url.pathname + url.search, {
        headers: { "Accept": "application/json" },
        signal
      })
      if (!response.ok) return null
      const plan = await response.json()
      return plan.copy_safe === true ? plan : null
    } catch (error) {
      if (error.name !== "AbortError") console.warn("Remux seek planning failed:", error)
      return null
    }
  }

  cancelRemuxLoad() {
    if (this.remuxSeekController) {
      this.remuxSeekController.abort()
      this.remuxSeekController = null
    }
    if (this.remuxLoadCleanup) {
      const cleanup = this.remuxLoadCleanup
      this.remuxLoadCleanup = null
      cleanup()
    }
  }

  loadRemuxSource(remuxUrl, skipSeconds, targetSeconds, token) {
    const video = this.videoTarget
    let completed = false
    let timeoutId = null
    const shouldMeasurePresentationOffset = skipSeconds > 0 && this.isChromium()
    let presentationOffsetSeconds = shouldMeasurePresentationOffset ? null : 0
    let presentationFrameCallbackId = null
    let presentationProbeTimeoutId = null
    let measuringPresentationOffset = false
    let seekTimeoutId = null
    let seekedHandler = null
    let seekPending = false

    const clearPresentationFrameCallback = () => {
      if (presentationFrameCallbackId === null) return
      if (typeof video.cancelVideoFrameCallback === "function") {
        video.cancelVideoFrameCallback(presentationFrameCallbackId)
      }
      presentationFrameCallbackId = null
    }
    const cleanup = () => {
      video.removeEventListener("loadeddata", maybeStart)
      video.removeEventListener("canplay", maybeStart)
      video.removeEventListener("progress", maybeStart)
      if (seekedHandler) video.removeEventListener("seeked", seekedHandler)
      seekedHandler = null
      seekPending = false
      clearPresentationFrameCallback()
      clearTimeout(presentationProbeTimeoutId)
      presentationProbeTimeoutId = null
      clearTimeout(timeoutId)
      clearTimeout(seekTimeoutId)
      seekTimeoutId = null
      if (this.remuxLoadCleanup === cleanup) this.remuxLoadCleanup = null
    }
    const play = () => {
      if (token !== this.remuxLoadToken) return
      if (this.userPaused) {
        this.completePausedSeek()
        return
      }
      void this.requestPlayback()
    }
    const playAfterSeek = (expectedTime) => {
      if (token !== this.remuxLoadToken) return
      if (Math.abs(video.currentTime - expectedTime) > REMUX_SEEK_TOLERANCE_SECONDS) {
        this.fallbackRemuxToMse(targetSeconds)
        return
      }
      play()
    }
    const maybeStart = () => {
      if (completed) return
      if (token !== this.remuxLoadToken) {
        cleanup()
        return
      }

      // Chromium exposes copied B-frame composition delay through the first
      // presented frame. Safari may never fire this callback while paused, so
      // it proceeds with the source pre-roll instead of blocking startup.
      if (presentationOffsetSeconds === null) {
        if (measuringPresentationOffset || video.readyState < 2) return
        if (typeof video.requestVideoFrameCallback !== "function") {
          presentationOffsetSeconds = 0
        } else {
          measuringPresentationOffset = true
          try {
            presentationFrameCallbackId = video.requestVideoFrameCallback((_now, metadata) => {
              presentationFrameCallbackId = null
              clearTimeout(presentationProbeTimeoutId)
              presentationProbeTimeoutId = null
              measuringPresentationOffset = false
              if (completed || token !== this.remuxLoadToken) return

              const mediaTime = Number(metadata.mediaTime)
              presentationOffsetSeconds =
                Number.isFinite(mediaTime) && mediaTime >= 0 && mediaTime <= MAX_REMUX_PRESENTATION_OFFSET_SECONDS
                  ? mediaTime
                  : 0
              if (presentationOffsetSeconds > 0) {
                this.startSecondsValue = Math.max(0, this.startSecondsValue - presentationOffsetSeconds)
                this.element.dataset.videoPlayerStartSecondsValue = this.startSecondsValue.toString()
              }
              maybeStart()
            })
            presentationProbeTimeoutId = setTimeout(() => {
              presentationProbeTimeoutId = null
              if (completed || token !== this.remuxLoadToken) return
              clearPresentationFrameCallback()
              measuringPresentationOffset = false
              presentationOffsetSeconds = 0
              maybeStart()
            }, REMUX_PRESENTATION_PROBE_TIMEOUT_MS)
            video.currentTime = REMUX_PRESENTATION_PROBE_SECONDS
            return
          } catch {
            clearPresentationFrameCallback()
            clearTimeout(presentationProbeTimeoutId)
            presentationProbeTimeoutId = null
            measuringPresentationOffset = false
            presentationOffsetSeconds = 0
          }
        }
      }

      const playbackStartSeconds = skipSeconds + presentationOffsetSeconds
      if (!this.mediaRangeContains(playbackStartSeconds, 0.5)) return

      completed = true
      clearTimeout(timeoutId)
      timeoutId = null
      if (playbackStartSeconds > 0) {
        seekPending = true
        seekedHandler = () => {
          if (!seekPending) return
          seekPending = false
          clearTimeout(seekTimeoutId)
          seekTimeoutId = null
          cleanup()
          playAfterSeek(playbackStartSeconds)
        }
        video.addEventListener("seeked", seekedHandler, { once: true })
        seekTimeoutId = setTimeout(() => {
          if (!seekPending || token !== this.remuxLoadToken) return
          seekPending = false
          cleanup()
          this.fallbackRemuxToMse(targetSeconds)
        }, REMUX_SEEK_TIMEOUT_MS)
        try {
          video.currentTime = playbackStartSeconds
        } catch {
          seekPending = false
          cleanup()
          this.fallbackRemuxToMse(targetSeconds)
        }
      } else {
        cleanup()
        play()
      }
    }

    this.remuxLoadCleanup = cleanup
    video.addEventListener("loadeddata", maybeStart)
    video.addEventListener("canplay", maybeStart)
    video.addEventListener("progress", maybeStart)
    timeoutId = setTimeout(() => {
      if (completed || token !== this.remuxLoadToken) return
      completed = true
      cleanup()
      this.fallbackRemuxToMse(targetSeconds)
    }, STREAM_STALL_TIMEOUT_MS)

    video.autoplay = false
    video.src = remuxUrl
    // Assigning src starts resource selection; calling load() as well can
    // cancel and duplicate the same long-lived FFmpeg request.
  }

  mediaRangeContains(position, minAheadSeconds) {
    const ranges = this.videoTarget.buffered
    for (let i = 0; i < ranges.length; i++) {
      if (ranges.start(i) <= position + 0.25 && ranges.end(i) >= position + minAheadSeconds) return true
    }
    return false
  }

  fallbackRemuxToMse(targetSeconds) {
    this.cancelRemuxLoad()
    this.remuxLoadToken += 1
    this.directPlayActive = false
    this.remuxDirectPlay = false
    this.startSecondsValue = targetSeconds
    this.element.dataset.videoPlayerStartSecondsValue = targetSeconds.toString()

    const url = new URL(this.streamingUrlValue, window.location.origin)
    url.searchParams.set("start_seconds", targetSeconds)
    if (this.selectedAudioStream) url.searchParams.set("audio_stream", this.selectedAudioStream)
    if (this.burnedSubtitleSelected()) url.searchParams.set("subtitle_stream", this.selectedSubtitleStream)
    const nextSrc = url.pathname + url.search
    this.streamingUrlValue = nextSrc
    this.element.dataset.videoPlayerStreamingUrlValue = nextSrc
    this.setupMseSource(nextSrc)
  }

  // Build the remux URL from the exact input seek target. A unique load ID
  // distinguishes controller reloads from duplicate browser requests.
  buildRemuxDirectUrl(startSeconds = this.startSecondsValue, loadToken = null) {
    const base = this.tracksData?.remux_direct_url
    if (!base) return this.streamingUrlValue
    const url = new URL(base, window.location.origin)
    if (startSeconds > 0) {
      url.searchParams.set("start_seconds", startSeconds)
    } else {
      url.searchParams.delete("start_seconds")
    }
    if (this.selectedAudioStream) url.searchParams.set("audio_stream", this.selectedAudioStream)
    if (this.burnedSubtitleSelected()) url.searchParams.set("subtitle_stream", this.selectedSubtitleStream)
    if (loadToken !== null) url.searchParams.set("load_id", loadToken)
    url.searchParams.set("playback_id", this.playbackId)
    return url.pathname + url.search
  }

  appendSelectedHlsTracks(params) {
    if (this.selectedAudioStream) params.set('audio_stream', this.selectedAudioStream)
    if (this.burnedSubtitleSelected()) params.set('subtitle_stream', this.selectedSubtitleStream)
  }

  hlsSessionClient() {
    return this.playbackCoordinator().hls
  }

  async startHlsPlayback() {
    return this.hlsSessionClient().start()
  }

  invalidatePlaybackRequest() {
    this.playRequestId = (this.playRequestId || 0) + 1
  }

  async requestPlayback() {
    const video = this.videoTarget
    const blocked = () => this.userPaused || this.navigatingAway || this.playbackDisconnected ||
      this.systemRebufferPaused || this.subtitlePlaybackHoldToken != null
    if (blocked()) return false
    this.invalidatePlaybackRequest()
    const requestId = this.playRequestId
    const source = video.src
    const current = () => this.playRequestId === requestId &&
      this.videoTarget === video && video.src === source && !blocked()

    try {
      // Start in the caller's event turn and preserve the user's sound state.
      // A blocked audible attempt must not be replaced with silent playback.
      await video.play()
      if (!current() || video.paused === true || video.seeking) return false
      this.clearPlayPrompt()
      this.hideStartupOverlay()
      return true
    } catch (error) {
      if (!current() || error?.name === "AbortError") return false
      // Resource selection can unpause before failing. Suppress only policy
      // rejections from an already unpaused element, not real media errors.
      if (error?.name === "NotAllowedError" && video.paused === false) return false
      this.handleAutoplayFailure(error)
      return false
    }
  }

  showPlaybackFailure(error) {
    console.warn("Playback could not start:", error?.name || "UnknownError")
    if (!this.hasStartupOverlayTarget) return
    this.clearPlayPrompt()
    this.clearStartupOverlayTimer()
    const overlay = this.startupOverlayTarget
    overlay.classList.remove("hidden", "opacity-0", "pointer-events-none")
    overlay.setAttribute("aria-hidden", "false")
    const spinner = overlay.querySelector(".animate-spin")
    const label = overlay.querySelector("span.text-white")
    const detail = overlay.querySelector("span.text-sv-text-muted")
    if (spinner) spinner.style.display = "none"
    if (label) label.textContent = "Unable to start playback"
    if (detail) detail.textContent = "Go back and try another stream."
  }

  handleAutoplayFailure(error) {
    if (error?.name === "AbortError") return
    if (error?.name !== "NotAllowedError") {
      this.showPlaybackFailure(error)
      return
    }
    console.info("Playback: browser autoplay policy requires a user gesture")
    this.showPlayPrompt({ explainAutoplay: this.shouldShowSafariAutoplayGuidance() })
  }

  shouldShowSafariAutoplayGuidance() {
    if (!this.isSafari() || this.isIOS() || this.safariAutoplayGuidanceShown) return false

    try {
      return window.localStorage?.getItem(SAFARI_AUTOPLAY_GUIDANCE_KEY) !== "1"
    } catch {
      return true
    }
  }

  markSafariAutoplayGuidanceSeen() {
    this.safariAutoplayGuidanceShown = true
    try {
      window.localStorage?.setItem(SAFARI_AUTOPLAY_GUIDANCE_KEY, "1")
    } catch {
      // Storage may be unavailable in private browsing. The current controller
      // still remembers that the explanation has already been shown.
    }
  }

  showPlayPrompt({ explainAutoplay = false } = {}) {
    if (!this.hasStartupOverlayTarget) return
    this.clearStartupOverlayTimer()

    this.clearPlayPrompt()
    const overlay = this.startupOverlayTarget
    const status = this.hasStartupStatusTarget ? this.startupStatusTarget : null
    const guidance = this.hasAutoplayGuidanceTarget ? this.autoplayGuidanceTarget : null
    const playButton = this.hasAutoplayPlayButtonTarget ? this.autoplayPlayButtonTarget : null
    const spinner = overlay.querySelector(".animate-spin")
    const label = overlay.querySelector("span.text-white")
    const sub = overlay.querySelector("span.text-sv-text-muted")
    const showGuidance = explainAutoplay && guidance && playButton
    const interactiveTarget = showGuidance ? playButton : overlay

    overlay.classList.remove("hidden", "opacity-0", "pointer-events-none")
    overlay.setAttribute("aria-hidden", "false")
    if (spinner) spinner.style.display = "none"

    if (showGuidance) {
      this.markSafariAutoplayGuidanceSeen()
      if (status) status.classList.add("hidden")
      guidance.classList.remove("hidden")
      overlay.classList.remove("cursor-pointer")
      overlay.setAttribute("role", "dialog")
      overlay.setAttribute("aria-modal", "true")
      overlay.setAttribute("aria-labelledby", "safari-autoplay-title")
      overlay.removeAttribute("tabindex")
      overlay.removeAttribute("aria-label")
      playButton.focus?.({ preventScroll: true })
    } else {
      if (status) status.classList.remove("hidden")
      if (guidance) guidance.classList.add("hidden")
      overlay.classList.add("cursor-pointer")
      overlay.setAttribute("role", "button")
      overlay.setAttribute("tabindex", "0")
      overlay.setAttribute("aria-label", "Play video")
      overlay.removeAttribute("aria-modal")
      overlay.removeAttribute("aria-labelledby")
      if (label) label.textContent = "Play"
      if (sub) sub.textContent = "Tap or press Enter to start"
    }

    const attemptPlay = (event) => {
      if (event.type === "keydown" && event.key !== "Enter" && event.key !== " ") return
      event.preventDefault()
      event.stopPropagation()
      if (guidance) guidance.classList.add("hidden")
      if (status) status.classList.remove("hidden")
      overlay.setAttribute("role", "status")
      overlay.removeAttribute("aria-modal")
      overlay.removeAttribute("aria-labelledby")
      if (spinner) spinner.style.display = ""
      if (label) label.textContent = "Starting playback"
      if (sub) sub.textContent = "Loading stream..."

      void this.requestPlayback()
    }

    interactiveTarget.addEventListener("click", attemptPlay)
    if (!showGuidance) interactiveTarget.addEventListener("keydown", attemptPlay)
    this.playPromptCleanup = () => {
      interactiveTarget.removeEventListener("click", attemptPlay)
      if (!showGuidance) interactiveTarget.removeEventListener("keydown", attemptPlay)
      overlay.classList.remove("cursor-pointer")
      overlay.setAttribute("role", "status")
      overlay.removeAttribute("tabindex")
      overlay.removeAttribute("aria-label")
      overlay.removeAttribute("aria-modal")
      overlay.removeAttribute("aria-labelledby")
      if (guidance) guidance.classList.add("hidden")
      if (status) status.classList.remove("hidden")
    }
  }

  clearPlayPrompt() {
    if (!this.playPromptCleanup) return

    const cleanup = this.playPromptCleanup
    this.playPromptCleanup = null
    cleanup()
  }

  // Poll the HLS playlist URL until enough segments are ready, ffmpeg
  // fails (424), or a timeout is reached.  Waiting for at least 2
  // segments (instead of 1) gives iOS Safari a buffer head start: by
  // the time it fetches and decodes the first segment, ffmpeg has
  // already produced the second and is working on the third.  This
  // reduces the periodic black-screen underruns that happen when
  // playback starts with a single segment buffer and the transcode
  // throughput dips.  Falls back to 1 segment if the timeout is nearly
  // reached, so a slow source doesn't fail entirely.
  async waitForPlaylist(playlistUrl) {
    return this.hlsSessionClient().waitForPlaylist(playlistUrl)
  }

  // Restart the HLS transcode from a new position (seek).
  // Stops the current session, starts a new one with the updated
  // start_seconds, and swaps the video source to the new playlist.
  async restartHlsSession(startSeconds) {
    return this.hlsSessionClient().restart(startSeconds)
  }

  // Best-effort: tell the backend to kill the ffmpeg HLS process for
  // the current session.  Fire-and-forget — disconnect must not block,
  // and the session TTL cleans up if the request never lands.
  async stopHlsSession() {
    return this.hlsSessionClient().stop()
  }

  async startStreamingFetch(url, { continuation = false, loadId = null } = {}) {
    const fetchController = new AbortController()
    this.fetchController = fetchController
    if (continuation) {
      // The cushion is the only clock during a continuation: the stall
      // watchdog would fire long after the join guard has already decided.
      this.clearStallWatchdog()
    } else {
      // Arm the stall watchdog before awaiting the fetch.  If the source
      // is dead (e.g. an expired RealDebrid link) the server returns a
      // 502 after its first-data timeout, and the only thing that will
      // trigger recovery is this watchdog — neither onBufferUpdateEnd nor
      // a fresh "waiting" event will fire when no data ever arrives.
      this.startStallWatchdog()
    }
    // Per-stream diagnostics.  These are what separate a transport
    // failure (bytes stopped arriving) from an application stall (reads
    // parked on the capacity gate) in the telemetry we actually read.
    this.streamBytesRead = 0
    this.streamStartedAt = Date.now()
    this.readPausedMs = 0
    this.readPauseCount = 0
    this.maxParkMs = 0
    let requestUrl = url
    if (loadId !== null) {
      const parsed = new URL(url, window.location.origin)
      parsed.searchParams.set("load_id", loadId)
      requestUrl = parsed.pathname + parsed.search
    }
    let firstChunk = true
    let lastChunkAt = Date.now()
    try {
      const response = await fetch(this.urlWithPlaybackId(requestUrl), { signal: fetchController.signal })
      if (!response.ok) {
        console.warn("Stream fetch failed:", response.status)
        // A 502 means ffmpeg couldn't open the source (expired link,
        // auth failure).  Trigger recovery instead of leaving the
        // video frozen on "Buffering…".
        this.reportStall("stream_error", {
          fetch_error: `http_${response.status}`,
          first_chunk: firstChunk,
          last_chunk_age_ms: Math.max(0, Date.now() - lastChunkAt)
        })
        if (continuation) {
          this.handleContinuationFailure(`http_${response.status}`)
        } else {
          this.handleStreamStall()
        }
        return
      }
      const reader = response.body.getReader()
      while (true) {
        // No per-chunk timeout: ffmpeg transcodes in bursts, and
        // pausing between bursts is normal. The stall watchdog on the
        // video element detects true playback stalls (buffer ran dry
        // with no new data arriving).
        const capacityWaitStartedAt = Date.now()
        const capacityAvailable = await this.waitForMseReadCapacity(fetchController.signal)
        const capacityWaited = Date.now() - capacityWaitStartedAt
        if (capacityWaited >= MSE_READ_PAUSE_RECORD_MS) {
          this.readPausedMs += capacityWaited
          this.readPauseCount += 1
        }
        if (!capacityAvailable) return
        const { done, value } = await reader.read()
        if (done) {
          // The server closed the response early (e.g. Cloudflare 100s
          // origin timeout, or ffmpeg exited mid-stream). If the video
          // is not actually near the end, recover by reconnecting.
          // Record the moment the body ended: the buffer state here says
          // whether the cushion was still healthy when the stream died.
          this.reportStall("stream_end", {
            first_chunk: firstChunk,
            last_chunk_age_ms: Math.max(0, Date.now() - lastChunkAt)
          })
          if (continuation && this.continuationInFlight) {
            // A continuation that ends before its join is a failed attempt,
            // whether it produced nothing or stopped short of a fragment.
            this.handleContinuationFailure(this.streamBytesRead === 0 ? "empty_body" : "ended_before_join")
          } else {
            // A continued response that outlived its join is just another
            // dead body now: route it through the normal recovery path so
            // it can continue again or swap.
            this.handlePrematureStreamEnd("stream_end")
          }
          break
        }
        this.streamBytesRead += value?.byteLength || 0
        lastChunkAt = Date.now()
        if (firstChunk) {
          firstChunk = false
          this.streamRecoveryAttempts = 0
          this.streamRecoveryActive = false
          if (continuation) {
            // The deadline stays armed: it now guards the first *append*,
            // not just the first bytes (an init segment appends without
            // extending the timeline).
            this.continuationFirstChunkAt = Date.now()
          } else {
            // Set a deadline: if the buffer-ahead threshold isn't reached
            // within BUFFER_AHEAD_MAX_WAIT_MS, start playback with whatever
            // we have — better to play with a small buffer than stall on
            // a slow source forever.
            this.bufferAheadDeadline = Date.now() + BUFFER_AHEAD_MAX_WAIT_MS
            clearTimeout(this.bufferAheadDeadlineTimer)
            this.bufferAheadDeadlineTimer = setTimeout(() => {
              this.bufferAheadDeadlineTimer = null
              this.maybeStartPlayback(true)
            }, BUFFER_AHEAD_MAX_WAIT_MS)
          }
        }
        this.queueBufferChunk(value)
      }
    } catch (e) {
      if (e.name === "AbortError") return
      console.warn("Stream fetch failed:", e)
      this.reportStall("stream_error", {
        fetch_error: e?.name || "unknown",
        // The name alone cannot tell a transport reset from a bug in
        // this loop; keep the browser's own message (bounded, no URLs).
        fetch_error_message: String(e?.message || "").slice(0, 120),
        first_chunk: firstChunk,
        last_chunk_age_ms: Math.max(0, Date.now() - lastChunkAt)
      })
      if (continuation && this.continuationInFlight) {
        this.handleContinuationFailure("stream_error")
      } else {
        // Either an ordinary fetch, or a continued response that already
        // joined and died later. The latter needs the normal recovery path,
        // or nothing restarts the stream and the cushion runs dry.
        this.handlePrematureStreamEnd("stream_error")
      }
    } finally {
      if (this.fetchController === fetchController) this.fetchController = null
    }
  }

  async waitForMseReadCapacity(signal) {
    let parkedAhead = null
    let drainedAt = Date.now()
    let parkStartedAt = null
    let bandParked = false

    const endPark = () => {
      if (parkStartedAt === null) return
      this.maxParkMs = Math.max(this.maxParkMs || 0, Date.now() - parkStartedAt)
      parkStartedAt = null
    }

    while (!signal.aborted) {
      const bufferedAhead = this.playbackStarted
        ? this.bufferedAheadOfCurrent()
        : Math.max(0, this.currentBufferEnd() - this.videoTarget.currentTime)
      const pendingBytes = this.fmp4BufferSize || 0
      const manager = this.mseBufferManager()
      const appendInFlight = !!(this.bufferAppending || this.sourceBuffer?.updating)
      // A complete fragment waiting behind an append in flight is the read
      // burst the band could not see. Hold the next read until it lands,
      // then re-check: with nothing queued this is not a band park.
      const completeBoxPending = manager.hasCompleteBoxPending()
      if (appendInFlight && completeBoxPending) {
        if (parkStartedAt === null) parkStartedAt = Date.now()
        this.mseReadPaused = true
        await manager.awaitUpdateEnd(MSE_APPEND_WAIT_TIMEOUT_MS)
        this.mseReadPaused = bandParked
        endPark()
        continue
      }

      const overHighWater =
        this.pendingAppendBuffer !== null ||
        bufferedAhead >= MSE_FORWARD_BUFFER_HIGH_SECONDS ||
        // The byte cap is an absolute memory guard for appendable data. It
        // must never park the reader mid-fragment: those bytes cannot be
        // appended until the last chunk arrives, so waiting there deadlocks
        // a fragment larger than the cap.
        (completeBoxPending && pendingBytes >= MSE_PENDING_BUFFER_HIGH_BYTES)

      if (!bandParked && !overHighWater) return true

      const belowLowWater =
        this.pendingAppendBuffer === null &&
        bufferedAhead <= MSE_FORWARD_BUFFER_LOW_SECONDS &&
        pendingBytes <= MSE_PENDING_BUFFER_LOW_BYTES
      if (belowLowWater) {
        bandParked = false
        this.mseReadPaused = false
        endPark()
        return true
      }

      // A paused or frozen element keeps the cushion fixed, so the water
      // marks alone would park this loop forever. Let a chunk through once
      // the cushion has stopped draining so the response keeps moving and
      // Puma's write timeout cannot tear it down.
      bandParked = true
      this.mseReadPaused = true
      if (parkStartedAt === null) parkStartedAt = Date.now()
      if (parkedAhead === null || bufferedAhead < parkedAhead - 0.05) drainedAt = Date.now()
      parkedAhead = bufferedAhead
      if (Date.now() - drainedAt >= MSE_READ_LIVENESS_MS) {
        bandParked = false
        this.mseReadPaused = false
        endPark()
        return true
      }

      await this.#sleep(MSE_CAPACITY_POLL_MS)
    }

    this.mseReadPaused = false
    endPark()
    return false
  }

  // ── Stall watchdog ────────────────────────────────────────────────
  //
  // The watchdog monitors the VIDEO ELEMENT, not the network fetch.
  // When the video fires "waiting" (buffer ran dry), we start a timer.
  // If the video doesn't fire "playing"/"canplay" within
  // STREAM_STALL_TIMEOUT_MS, the stream is truly stalled — the fetch
  // is not delivering data fast enough to sustain playback. We then
  // reconnect from the current position. If the video resumes before
  // the timer fires, the timer is cancelled and no recovery occurs.
  //
  // This avoids false recoveries during normal transcoding pauses:
  // ffmpeg may pause between bursts, but as long as the MSE buffer
  // has enough data to keep the video playing, no "waiting" event
  // fires and the watchdog never triggers.

  onVideoWaiting() {
    // A continuation can leave a sub-second hole at the join. Step over it
    // instead of treating the hole as a stall and swapping the session.
    if (this.maybeJumpContinuationGap()) return
    // Progress before this wait cannot prove that the new stall recovered.
    this.playbackObservation = null
    const waitingVideo = this.videoTarget
    const waitingSource = waitingVideo.src
    const waitIsCurrent = () => this.videoTarget === waitingVideo &&
      waitingVideo.src === waitingSource && !this.userPaused &&
      !this.navigatingAway && !waitingVideo.ended && !waitingVideo.seeking &&
      this.subtitlePlaybackHoldToken == null
    if (!waitIsCurrent()) return

    // In HLS mode (iOS), the MSE stall watchdog can't reconnect (no
    // MediaSource on iPhone).  Show the buffering overlay for user
    // feedback and arm the progress watchdog so a dead ffmpeg is
    // detected instead of hanging forever.
    if (this.isHls()) {
      clearTimeout(this.bufferingOverlayTimer)
      const waitPos = this.videoTarget.currentTime
      this.bufferingOverlayTimer = setTimeout(() => {
        this.bufferingOverlayTimer = null
        if (!waitIsCurrent()) return
        // Re-check: if currentTime advanced, the stall resolved.
        if (this.videoTarget.currentTime > waitPos + 0.1) return
        this.showBufferingOverlay()
        this.startProgressWatchdog()
      }, 200)
      return
    }

    // Native media playback, including remux, is browser-buffered. Chrome
    // deliberately maintains only a small buffer for chunked remux responses,
    // so forcing a deep application-level gate here creates the stalls it is
    // meant to prevent. Debounce transient waits and let the browser resume.
    if (this.isDirectPlay()) {
      clearTimeout(this.bufferingOverlayTimer)
      const waitPos = this.videoTarget.currentTime
      this.bufferingOverlayTimer = setTimeout(() => {
        this.bufferingOverlayTimer = null
        if (!waitIsCurrent()) return
        if (this.videoTarget.currentTime > waitPos + 0.1) return
        if (this.hasBufferedAhead(2)) return
        this.isStalled = true
        this.showBufferingOverlay()
        this.startProgressWatchdog()
      }, 1500)
      return
    }

    // Before the startup gate has opened there is nothing to rebuffer:
    // the startup overlay already owns this wait and maybeStartPlayback
    // decides when to begin. Entering the gate here paused every rebuilt
    // session on a black frame and showed "Buffering…" over it.
    if (!this.playbackStarted) return

    // MSE path: Chrome does NOT set paused=true when the MSE buffer runs
    // dry — the video stays "playing" but currentTime stops advancing.
    // Debounce 200ms to filter genuinely transient waits (ffmpeg burst
    // arrived, MSE appended).  Re-check by testing whether currentTime
    // actually advanced during the 200ms, NOT whether paused===false —
    // paused stays false during an MSE underrun.
    clearTimeout(this.bufferingOverlayTimer)
    const waitPos = this.videoTarget.currentTime
    const hadBufferedAheadAtWait = this.hasBufferedAhead(2)
    this.bufferingOverlayTimer = setTimeout(() => {
        this.bufferingOverlayTimer = null
        if (!waitIsCurrent()) return
        const playbackAdvanced = this.videoTarget.currentTime > waitPos + 0.1
        // A wait that began with data is a decoder re-init and can resolve
        // through either playback progress or the existing buffer. A wait
        // that began dry must not be dismissed by a tiny append that moves
        // the playhead briefly; require the full rebuffer high-water mark.
        if (hadBufferedAheadAtWait) {
          if (playbackAdvanced || this.hasBufferedAhead(2)) return
        } else if (playbackAdvanced && this.bufferedAheadOfCurrent() >= REBUFFER_AHEAD_SECONDS) {
          return
        }
        this.beginSystemRebuffer()
        // After a stall with playback already started, use a shorter
        // watchdog. The explicit system pause prevents trickle-resume churn.
        this.startStallWatchdog(this.playbackStarted ? REBUFFER_STALL_TIMEOUT_MS : STREAM_STALL_TIMEOUT_MS)
    }, 200)
  }

  beginSystemRebuffer() {
    if (this.userPaused) return

    this.stopProgressWatchdog()
    this.isStalled = true
    this.systemRebufferPaused = true
    // Everything below is per-hold state for the rebuffer telemetry: the
    // durations are the only way to tell this hold apart from a session
    // swap in the logs, and they pair with the eviction counters.
    this.rebufferStartedAt = Date.now()
    this.rebufferAheadAtBegin = this.bufferedAheadOfCurrent()
    this.rebufferDeadlineFired = false
    this.reportStall("rebuffer_begin", {
      ahead_at_begin: Math.round(this.rebufferAheadAtBegin * 10) / 10,
      had_buffered_ahead: this.hasBufferedAhead(2)
    })
    this.showBufferingOverlay()
    this.videoTarget.pause()
    this.rebufferDeadline = Date.now() + REBUFFER_MAX_WAIT_MS
    clearTimeout(this.rebufferDeadlineTimer)
    this.rebufferDeadlineTimer = setTimeout(() => {
      this.rebufferDeadlineTimer = null
      this.rebufferDeadlineFired = true
      this.maybeStartPlayback(true)
    }, REBUFFER_MAX_WAIT_MS)
  }

  clearSystemRebufferGate() {
    clearTimeout(this.rebufferDeadlineTimer)
    this.rebufferDeadlineTimer = null
    this.rebufferDeadline = null
    this.systemRebufferPaused = false

    // Report only a hold we deliberately started. setupMseSource,
    // togglePlay and disconnect also clear this gate and must not
    // manufacture a rebuffer that never happened.
    const startedAt = this.rebufferStartedAt
    if (startedAt == null) return
    this.rebufferStartedAt = null
    const aheadAtEnd = this.bufferedAheadOfCurrent()
    this.reportStall("rebuffer_end", {
      duration_ms: Math.max(0, Date.now() - startedAt),
      ahead_at_begin: Math.round((this.rebufferAheadAtBegin ?? 0) * 10) / 10,
      ahead_at_end: Math.round(aheadAtEnd * 10) / 10,
      deadline_fired: this.rebufferDeadlineFired === true
    })
    this.rebufferAheadAtBegin = null
    this.rebufferDeadlineFired = false
  }

  // Returns true if there's at least `minSeconds` (default 0.5s) of
  // buffered data ahead of the current position.
  hasBufferedAhead(minSeconds = 0.5) {
    const video = this.videoTarget
    if (!video) return false
    const ranges = video.buffered
    if (!ranges || ranges.length === 0) return false
    const pos = video.currentTime
    for (let i = 0; i < ranges.length; i++) {
      if (ranges.start(i) <= pos && ranges.end(i) > pos + minSeconds) {
        return true
      }
    }
    return false
  }

  recoveryMonitor() {
    return this.playbackCoordinator().recovery
  }

  startStallWatchdog(timeoutMs = STREAM_STALL_TIMEOUT_MS) {
    return this.recoveryMonitor().startStallWatchdog(timeoutMs)
  }

  clearStallWatchdog() {
    return this.recoveryMonitor().clearStallWatchdog()
  }

  startProgressWatchdog() {
    return this.recoveryMonitor().startProgressWatchdog()
  }

  tickProgressWatchdog() {
    return this.recoveryMonitor().tickProgressWatchdog()
  }

  checkProgressStall() {
    return this.recoveryMonitor().checkProgressStall()
  }

  currentBufferEnd() {
    return this.recoveryMonitor().currentBufferEnd()
  }

  resetProgressBaseline() {
    return this.recoveryMonitor().resetProgressBaseline()
  }

  stopProgressWatchdog() {
    return this.recoveryMonitor().stopProgressWatchdog()
  }

  handleStreamStall(eventType = "stall") {
    // The monitor ignores stalls that arrive while a recovery is already
    // running, so those must not count toward the auto-quality ladder either.
    if (!this.streamRecoveryActive) this.maybeDowngradeAutoQuality()
    return this.recoveryMonitor().handleStreamStall(eventType)
  }

  // Quality menu: "auto" keeps the server's default encode, a fixed rung caps
  // resolution and bitrate.  Playback restarts at the same position so the
  // change takes effect immediately instead of on the next episode.
  changeQuality(event) {
    const value = event?.target?.value || "auto"
    this.quality = value === "auto" ? "auto" : value
    this.autoQuality = value === "auto"
    this.autoQualityStalls = 0
    this.element.dataset.videoPlayerQualityValue = this.quality
    this.persistQuality()

    if (!this.playbackStarted) return

    // Direct play copies the source untouched, so a fixed rung has to move
    // playback onto the transcode path.
    const position = this.isDirectPlay() ? this.leaveDirectPlay() : this.currentPlaybackPosition()
    this.restartPlaybackAt(Math.floor(position))
  }

  // The rung the user pinned, or null when the server should decide.
  fixedQuality() {
    return this.quality === "auto" ? null : this.quality
  }

  storedQuality() {
    try {
      const stored = window.localStorage.getItem(QUALITY_STORAGE_KEY)
      return QUALITY_OPTIONS.includes(stored) ? stored : "auto"
    } catch {
      return "auto"
    }
  }

  persistQuality() {
    try {
      window.localStorage.setItem(QUALITY_STORAGE_KEY, this.quality)
    } catch {
      // Private browsing modes can refuse storage; the choice still applies
      // for this page.
    }
  }

  // Keeps the menu in sync when automatic quality steps down on its own.
  syncQualitySelect() {
    if (this.hasQualityTarget) this.qualityTarget.value = this.quality
  }

  // Automatic quality: every second stall drops one rung (720p, then 480p).
  // One stall is normal on a torrent-backed link; two mean the encoder is
  // outrunning the connection.
  maybeDowngradeAutoQuality() {
    if (!this.autoQuality) return

    this.autoQualityStalls += 1
    if (this.autoQualityStalls % 2 !== 0) return

    const ladder = [ "720p", "480p" ]
    const current = ladder.indexOf(this.quality)
    const next = current === -1 ? ladder[0] : ladder[current + 1]
    if (!next) return

    this.quality = next
    this.syncQualitySelect()
    // Direct play ignores the rung, so the next reconnect has to move onto the
    // transcode path for the downgrade to actually cap the stream.
    if (this.isDirectPlay()) this.leaveDirectPlay()
    console.info(`[Player] Auto quality stepped down to ${next} after repeated stalls`)
    this.reportStall("quality_downgrade", { quality: next })
  }

  // Every rebuild of the transcode URL carries the selected rung, so seeks,
  // stall recovery and manual quality changes agree on the encoder settings.
  // Streaming URL for the current quality selection (used by the MSE path,
  // whose URL otherwise comes straight from the server-rendered data value).
  transcodeUrlWithQuality(streamUrl) {
    const url = new URL(streamUrl, window.location.origin)
    this.applyQualityParam(url)
    return url.pathname + url.search
  }

  applyQualityParam(url) {
    if (this.quality && this.quality !== "auto") {
      url.searchParams.set("quality", this.quality)
    } else {
      url.searchParams.delete("quality")
    }
  }

  // Restart direct/remux playback from the current position.  Unlike
  // reconnectFromCurrentPosition (which switches to MSE), this keeps
  // the same direct/remux path — just reloads the URL with the current
  // start_seconds so ffmpeg re-seeks and produces data from there.
  reconnectDirectPlay() {
    const targetSeconds = Math.floor(this.currentPlaybackPosition())
    this.startSecondsValue = targetSeconds
    this.element.dataset.videoPlayerStartSecondsValue = targetSeconds.toString()
    this.streamRecoveryActive = false
    this.isStalled = false

    // Hide the "Buffering..." overlay — we're reconnecting.  The
    // startup overlay is already hidden (playback started earlier).
    // Show a brief "Buffering..." to give user feedback during the
    // reconnect, but with pointer-events-none so they can still seek.
    this.showBufferingOverlay()

    this.clearStallWatchdog()
    this.stopProgressWatchdog()
    this.startStallWatchdog(STREAM_STALL_TIMEOUT_MS)

    if (this.isRemuxDirectPlay()) {
      console.log(`[Player] Reconnecting remux direct play at ${targetSeconds}s`)
      this.loadRemuxAt(targetSeconds)
      return
    }

    // Native direct play reloads the Range-capable source, then seeks back
    // to the absolute playhead after metadata is available.
    console.log(`[Player] Reconnecting direct play at ${targetSeconds}s`)
    const play = () => { void this.requestPlayback() }
    this.onDirectPlayMetadata(() => {
      if (targetSeconds > 0) {
        this.videoTarget.addEventListener("seeked", play, { once: true })
        this.videoTarget.currentTime = targetSeconds
      } else {
        play()
      }
    })
    this.videoTarget.src = this.urlWithPlaybackId(this.directStreamUrlValue)
    this.videoTarget.load()
  }

  // HLS stall recovery (iOS).  When the progress watchdog detects
  // that currentTime has frozen for PROGRESS_STALL_TIMEOUT_MS while
  // the video is supposedly playing, the ffmpeg HLS process has
  // likely died or the upstream source stalled.  Restart the HLS
  // transcode from the current playback position — the same path a
  // user seek takes — so playback resumes instead of hanging on a
  // frozen frame or "Buffering" forever.
  handleHlsStall(eventType = "hls_stall") {
    // HLS restarts the session at the current rung instead of seeking a
    // transcode URL, so auto mode has to step down here too; otherwise
    // Safari and iOS never leave 1080p.
    if (!this.userPaused && !this.isSeeking) this.maybeDowngradeAutoQuality()
    return this.recoveryMonitor().handleHlsStall(eventType)
  }

  handlePrematureStreamEnd(reason = "premature_end") {
    return this.recoveryMonitor().handlePrematureEnd(reason)
  }

  finishOrRecoverMseEnd() {
    return this.recoveryMonitor().finishOrRecoverMseEnd()
  }

  bufferedAheadOfCurrent() {
    return this.recoveryMonitor().bufferedAhead()
  }

  // End of the furthest buffered range, independent of the playhead. Used
  // to tell "a fragment landed on the timeline" from "an init segment just
  // appended" during a continuation.
  furthestBufferedEnd() {
    const ranges = this.sourceBuffer?.buffered || this.videoTarget?.buffered
    if (!ranges || ranges.length === 0) return 0
    return ranges.end(ranges.length - 1)
  }

  reportStall(eventType, details = {}) {
    return this.recoveryMonitor().report(eventType, details)
  }

  playbackPath() {
    return this.recoveryMonitor().path()
  }

  // The one place the MSE stream URL is built.  A recovery, a seek and a
  // continuation must not drift apart on track selection or start time.
  buildMseStreamUrl(absoluteStartSeconds) {
    const url = new URL(this.streamingUrlValue, window.location.origin)
    const seconds = Math.max(0, Number(absoluteStartSeconds) || 0)
    if (seconds > 0) {
      // Keep sub-second precision: a continuation resumes at the buffered
      // end minus its overlap, and rounding to a whole second there would
      // either repeat or skip up to a second of media.
      url.searchParams.set("start_seconds", Math.round(seconds * 1000) / 1000)
    } else {
      url.searchParams.delete("start_seconds")
    }

    if (this.selectedAudioStream) {
      url.searchParams.set("audio_stream", this.selectedAudioStream)
    } else {
      url.searchParams.delete("audio_stream")
    }

    if (this.burnedSubtitleSelected()) {
      url.searchParams.set("subtitle_stream", this.selectedSubtitleStream)
    } else {
      url.searchParams.delete("subtitle_stream")
    }

    this.applyQualityParam(url)
    return url.pathname + url.search
  }

  // Abort the current fetch, tear down the MSE pipeline, and restart
  // from the current playback position. This is the same machinery
  // a manual seek uses, but triggered automatically by the watchdog.
  //
  // The recovery *attempt counter* is preserved across the restart so
  // repeated stalls eventually give up (STREAM_MAX_RECOVERY_ATTEMPTS)
  // instead of looping forever.  The *active* flag is NOT preserved:
  // restartPlaybackAt and setupMseSource already clear it, and
  // restoring it to true afterwards would permanently block all
  // further recovery if the reconnect fetch produces no data (the
  async reconnectFromCurrentPosition() {
    const targetSeconds = Math.floor(this.currentPlaybackPosition())
    const savedAttempts = this.streamRecoveryAttempts
    // Record what the swap costs before it happens: the cushion is how
    // much healthy playback the old session still had, and failure_age
    // is how long the player waited before reconnecting.
    this.reportStall("mse_swap", {
      cushion_seconds: Math.round(this.bufferedAheadOfCurrent() * 10) / 10,
      failure_age_ms: this.lastStallReportedAt ? Math.max(0, Date.now() - this.lastStallReportedAt) : 0
    })

    // Backoff before the 2nd and 3rd reconnect attempts so a transient
    // upstream throttle has time to clear before we hammer the same RD
    // link again.  handleStreamStall pre-increments streamRecoveryAttempts
    // before calling us, so savedAttempts is 1 on the first stall, 2 on
    // the second, 3 on the third.  Skip the backoff on the first attempt
    // (no delay on a fresh stall).  During the sleep, streamRecoveryActive
    // is still true (set by handleStreamStall) so the guard at
    // handleStreamStall:1087 blocks concurrent re-entry.  The "Buffering…"
    // overlay is already shown by handleStreamStall and stays visible.
    if (savedAttempts >= 2) {
      await this.#sleep(2000)
      // A seek, a resumed stream or leaving the page during the backoff
      // owns playback now; this reconnect would overwrite it with the
      // position from before the wait.
      if (this.playbackDisconnected || this.navigatingAway || !this.streamRecoveryActive) return
    }

    // Don't show the "Seeking..." overlay for automatic recovery —
    // it sets isSeeking=true which blocks the seek bar and shows a
    // jarring "Seeking" message for what is actually a rebuffer.
    // Instead, keep the existing "Buffering..." overlay (already
    // shown by showBufferingOverlay, which has pointer-events-none).
    // We only set isSeeking + show "Seeking..." for explicit user
    // seeks (performSeek → restartPlaybackAt).
    this.streamRecoveryAttempts = 0
    this.streamRecoveryActive = false
    this.startSecondsValue = targetSeconds
    this.element.dataset.videoPlayerStartSecondsValue = targetSeconds.toString()

    const nextSrc = this.buildMseStreamUrl(targetSeconds)
    this.streamingUrlValue = nextSrc
    this.element.dataset.videoPlayerStreamingUrlValue = nextSrc

    // A recovery is a restart, not a cold start: the source was healthy
    // until the response died, so resume on the small cushion instead of
    // waiting for the 30s startup target. That wait was the visible black
    // frame after every teardown.
    this.seekResumePending = true

    this.setupMseSource(nextSrc)

    this.clearSubtitleCues()
    this.reloadTextSubtitlesAt(targetSeconds)
    this.streamRecoveryAttempts = savedAttempts
  }

  // ── Seamless continuation ─────────────────────────────────────────
  //
  // Rebuilding the MediaSource is what puts a black frame on screen after
  // a stream death: the element loses its decoded frame, then waits for a
  // new source and a new cushion. A continuation instead appends a new
  // response into the existing SourceBuffer at the buffered end, so the
  // frame on screen stays and playback resumes as soon as the first
  // fragment lands.

  mseContinuationBlockReason() {
    if (this.playbackDisconnected || this.navigatingAway) return "inactive"
    if (this.isHls() || this.isDirectPlay()) return "path"
    if (!this.sourceBuffer || this.mediaSource?.readyState !== "open") return "no_source"
    if (!this.playbackStarted) return "not_started"
    if ((this.continuationFailures || 0) >= CONTINUATION_MAX_FAILURES) return "failed"
    if (this.bufferedAheadOfCurrent() <= CONTINUATION_MIN_CUSHION_SECONDS) return "cushion"
    return null
  }

  async continueMseStream(reason = "premature_end") {
    if (this.continuationInFlight) return false

    // A paused element keeps its cushion, so a continuation started now
    // would sit on a response that nobody consumes until playback resumes.
    if (this.userPaused) {
      this.deferMseContinuation(reason)
      return false
    }

    if (this.mseContinuationBlockReason()) {
      this.handleStreamStall("premature_end")
      return false
    }

    const sourceBuffer = this.sourceBuffer
    const manager = this.mseBufferManager()
    const cushion = this.bufferedAheadOfCurrent()
    const resumePoint = Math.max(0, this.currentBufferEnd() - CONTINUATION_OVERLAP_SECONDS)

    this.continuationInFlight = true
    this.continuationAwaitingFirstAppend = true
    this.continuationAppendBaseline = manager.appendCount
    this.continuationBufferedEndBefore = this.furthestBufferedEnd()
    this.continuationFirstChunkAt = null
    this.continuationCount = (this.continuationCount || 0) + 1
    this.continuationFailureAt ||= Date.now()
    this.lastResumeOffsetSeconds = resumePoint
    this.reportStall("stream_continue", {
      continuation_reason: reason,
      cushion_seconds: Math.round(cushion * 10) / 10,
      resume_offset_seconds: Math.round(resumePoint * 1000) / 1000
    })

    // The dead response's tail may end mid-box and belongs to no timeline.
    this.fmp4Buffer = null
    this.fmp4BufferSize = 0
    this.pendingAppendBuffer = null
    this.mseFetchEnded = false
    this.clearStallWatchdog()

    const idle = await this.#waitForSourceBufferIdle(sourceBuffer, CONTINUATION_SOURCE_BUFFER_IDLE_MS)
    if (!idle || this.sourceBuffer !== sourceBuffer) {
      this.handleContinuationFailure(idle ? "source_buffer_replaced" : "source_buffer_busy")
      return false
    }

    try {
      // abort() resets the segment parser so the new init segment is read
      // as a new stream; the offset places its t=0 at the join.
      sourceBuffer.abort()
      sourceBuffer.timestampOffset = resumePoint
    } catch (error) {
      console.warn("Could not start the continuation segment parser:", error)
      this.handleContinuationFailure("timestamp_offset")
      return false
    }

    // The cushion is the only deadline that matters: if the first bytes, or
    // the first appended fragment, do not land before it runs down, the swap
    // is the safer recovery.
    clearTimeout(this.continuationDeadlineTimer)
    this.continuationDeadlineTimer = setTimeout(() => {
      this.continuationDeadlineTimer = null
      if (!this.continuationAwaitingFirstAppend) return
      this.handleContinuationFailure(this.continuationFirstChunkAt != null ? "no_first_append" : "no_first_chunk")
    }, Math.max(1000, (cushion - CONTINUATION_FIRST_CHUNK_DEADLINE_SECONDS) * 1000))

    const url = this.buildMseStreamUrl(this.startSecondsValue + resumePoint)
    this.continuationLoadId = (this.continuationLoadId || 0) + 1
    void this.startStreamingFetch(url, { continuation: true, loadId: this.continuationLoadId })
    return true
  }

  deferMseContinuation(reason) {
    clearTimeout(this.continuationDeferTimer)
    const check = () => {
      this.continuationDeferTimer = null
      if (this.playbackDisconnected || this.navigatingAway) return
      if (this.userPaused && this.bufferedAheadOfCurrent() > CONTINUATION_PAUSE_CUSHION_SECONDS) {
        this.continuationDeferTimer = setTimeout(check, 1000)
        return
      }
      void this.continueMseStream(reason)
    }
    this.continuationDeferTimer = setTimeout(check, 250)
  }

  handleContinuationFailure(reason) {
    if (!this.continuationInFlight) return

    this.cancelMseContinuation()
    this.continuationFailures = (this.continuationFailures || 0) + 1
    this.reportStall("continuation_failed", { continuation_reason: reason })
    if (this.sourceBuffer) {
      try { this.sourceBuffer.timestampOffset = 0 } catch {}
    }
    if (this.fetchController) { this.fetchController.abort(); this.fetchController = null }
    this.handleStreamStall("premature_end")
  }

  cancelMseContinuation() {
    clearTimeout(this.continuationDeadlineTimer)
    clearTimeout(this.continuationDeferTimer)
    this.continuationDeadlineTimer = null
    this.continuationDeferTimer = null
    this.continuationInFlight = false
    this.continuationAwaitingFirstAppend = false
    this.continuationFirstChunkAt = null
  }

  // The first append after a continuation start proves the new response is
  // on the SourceBuffer. It is also where the join can be inspected for a
  // hole, and where the failure-to-first-frame gap is measured.
  finishMseContinuation() {
    if (!this.continuationAwaitingFirstAppend) return
    const manager = this.mseBufferManager()
    if (manager.appendCount <= (this.continuationAppendBaseline || 0)) return
    // An init segment appends without moving the timeline. Wait for the
    // first media fragment, or the join has nothing to inspect yet.
    if (this.furthestBufferedEnd() <= (this.continuationBufferedEndBefore || 0) + 0.01) return

    this.continuationAwaitingFirstAppend = false
    this.continuationInFlight = false
    clearTimeout(this.continuationDeadlineTimer)
    this.continuationDeadlineTimer = null

    const gapMs = this.continuationFailureAt ? Math.max(0, Date.now() - this.continuationFailureAt) : null
    this.continuationGapMs = gapMs
    this.continuationFailureAt = null
    this.reportStall("stream_continue_ok", {
      continuation_gap_ms: gapMs,
      buffer_ahead: Math.round(this.bufferedAheadOfCurrent() * 10) / 10
    })

    const gap = this.continuationJoinGap()
    if (!gap) {
      // A clean join is the only thing that earns a reset: a join with a
      // hole below must leave the count climbing toward the failure cap.
      this.continuationFailures = 0
      return
    }
    this.reportStall("continuation_gap", {
      continuation_gap_seconds: Math.round(gap.size * 1000) / 1000
    })
    if (gap.size > CONTINUATION_MAX_JOIN_GAP_SECONDS) {
      console.warn(`Continuation join left a ${gap.size.toFixed(2)}s hole — swapping the session.`)
      this.reportStall("continuation_failed", {
        continuation_reason: "join_gap",
        continuation_gap_seconds: Math.round(gap.size * 1000) / 1000
      })
      this.continuationFailures = (this.continuationFailures || 0) + 1
      if (this.sourceBuffer) {
        try { this.sourceBuffer.timestampOffset = 0 } catch {}
      }
      this.handleStreamStall("premature_end")
      return
    }
    this.continuationFailures = 0
    this.continuationGapJump = { from: gap.start, to: gap.end }
  }

  continuationJoinGap() {
    const ranges = this.sourceBuffer?.buffered
    if (!ranges) return null
    for (let index = 1; index < ranges.length; index++) {
      const start = ranges.end(index - 1)
      const end = ranges.start(index)
      const size = end - start
      if (size <= 0.05) continue
      // Only a hole around the join matters; older evictions are not gaps.
      if (end < (this.lastResumeOffsetSeconds || 0) - 0.5) continue
      return { start, end, size }
    }
    return null
  }

  // hls.js-style gap jump: step the playhead over a small hole once, when
  // it reaches the join. A hole larger than the tolerance never gets here;
  // it takes the session swap instead.
  maybeJumpContinuationGap() {
    const jump = this.continuationGapJump
    if (!jump) return false
    const position = this.videoTarget.currentTime
    if (position > jump.to + 0.5) {
      this.continuationGapJump = null
      return false
    }
    if (position < jump.from - 0.3) return false
    this.continuationGapJump = null
    try {
      this.videoTarget.currentTime = jump.to + 0.05
      return true
    } catch {
      return false
    }
  }

  #waitForSourceBufferIdle(sourceBuffer, timeoutMs) {
    if (!sourceBuffer?.updating) return Promise.resolve(true)
    const deadline = Date.now() + timeoutMs
    return new Promise((resolve) => {
      const check = () => {
        if (!sourceBuffer.updating) return resolve(true)
        if (Date.now() >= deadline) return resolve(false)
        setTimeout(check, 50)
      }
      setTimeout(check, 50)
    })
  }

  // Private: promise-based sleep. Used by reconnectFromCurrentPosition
  // to back off between reconnect attempts. No existing equivalent.
  #sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms))
  }

  // fMP4 box parser: the HTTP response delivers arbitrary byte chunks
  // that don't align with fMP4 box boundaries.  Appending a partial
  // moof or mdat box to SourceBuffer triggers
  // CHUNK_DEMUXER_ERROR_APPEND_FAILED.  This parser accumulates bytes
  // and only feeds complete top-level boxes (or moof+mdat pairs) to
  // appendBuffer, holding back partial boxes until more data arrives.
  mseBufferManager() {
    return this.playbackCoordinator().buffer
  }

  queueBufferChunk(chunk) {
    return this.mseBufferManager().queueChunk(chunk)
  }

  extractCompleteBoxes() {
    return this.mseBufferManager().extractCompleteBoxes()
  }

  flushBufferQueue() {
    return this.mseBufferManager().flush()
  }

  evictForQuota() {
    return this.mseBufferManager().evictForQuota()
  }

  scheduleQuotaRetry() {
    return this.mseBufferManager().scheduleQuotaRetry()
  }

  onBufferUpdateEnd() {
    const manager = this.mseBufferManager()
    manager.onUpdateEnd()
    this.finishMseContinuation()
  }

  // Start (or resume) playback once the buffer holds at least
  // BUFFER_AHEAD_SECONDS ahead of the current position.  This runs on
  // every appendBuffer completion — not just the initial start — so it
  // also gates rebuffering: when the video stalls (buffer ran dry),
  // it stays paused until enough data accumulates to sustain playback
  // for a while, rather than resuming on a trickle and immediately
  // re-stalling.
  //
  // For the initial start, a max-wait deadline (BUFFER_AHEAD_MAX_WAIT_MS
  // from the first chunk) ensures we don't stall forever on a very slow
  // source: if the threshold isn't reached in time, we start with
  // whatever we have.
  maybeStartPlayback(deadlineTriggered = false) {
    if (this.navigatingAway || this.playbackDisconnected || this.subtitlePlaybackHoldToken != null) return
    if (!this.sourceBuffer || this.sourceBuffer.buffered.length === 0) return

    const bufferedAhead = this.bufferedAheadOfCurrent()
    if (this.userPaused) {
      if (bufferedAhead >= 0.5) this.completePausedSeek()
      return
    }

    if (!this.playbackStarted) {
      const deadlineReached = deadlineTriggered ||
        (this.bufferAheadDeadline && Date.now() >= this.bufferAheadDeadline)
      const startupBufferSeconds = this.seekResumePending
        ? SEEK_RESUME_BUFFER_SECONDS
        : BUFFER_AHEAD_SECONDS
      if (bufferedAhead >= startupBufferSeconds || (deadlineReached && bufferedAhead >= 0.5)) {
        this.seekResumePending = false
        this.playbackStarted = true
        this.bufferAheadDeadline = null
        clearTimeout(this.bufferAheadDeadlineTimer)
        this.bufferAheadDeadlineTimer = null
        void this.requestPlayback()
      }
      return
    }

    // A confirmed MSE underrun explicitly pauses the element. Resume only
    // after rebuilding the high-water buffer, or after the real deadline
    // timer fires with at least a playable amount of data.
    if (this.systemRebufferPaused && !this.videoTarget.ended && !this.userPaused && !this.isSeeking) {
      const deadlineReached = deadlineTriggered ||
        (this.rebufferDeadline && Date.now() >= this.rebufferDeadline)
      if (bufferedAhead >= REBUFFER_AHEAD_SECONDS || (deadlineReached && bufferedAhead >= 0.5)) {
        this.clearSystemRebufferGate()
        this.isStalled = false
        void this.requestPlayback()
      }
    }
  }

  maybeHideBufferingOverlay() {
    this.observePlaybackProgress()
  }

  evictOldBuffer() {
    return this.mseBufferManager().evictOldBuffer()
  }

  // ── Play / pause ──────────────────────────────────────────────────

  // Relative seeks (skip buttons and arrow keys) reuse performSeek so remux
  // streams, transcodes, and direct play all take their normal seek path.
  seekRelative(offset) {
    const duration = this.knownDuration
    if (!(duration > 0) || !Number.isFinite(offset) || offset === 0) return

    const target = Math.max(0, Math.min(duration, this.currentPlaybackPosition() + offset))
    this.performSeek(target / duration)
  }

  seekBy(event) {
    event.preventDefault()
    this.seekRelative(Number(event.currentTarget.dataset.seekOffset))
    this.showOverlayUi()
  }

  togglePlay() {
    if (this.videoTarget.paused && !this.systemRebufferPaused) {
      this.userPaused = false
      void this.requestPlayback()
    } else {
      this.userPaused = true
      this.invalidatePlaybackRequest()
      this.videoTarget.pause()
      this.clearStallWatchdog()
      this.stopProgressWatchdog()
      this.clearSystemRebufferGate()
      this.isStalled = false
    }
  }
  onVideoClick(event) {
    event.preventDefault()
    this.togglePlay()
    this.showOverlayUi()
  }

  onKeyDown(event) {
    // Escape closes an open menu from wherever the focus is, and hands the
    // focus back to the button that opened it.
    if (event.key === "Escape" && this.trackMenuOpen()) {
      const trigger = this.openTrackMenuTrigger()
      event.preventDefault()
      this.closeTrackMenus()
      trigger?.focus()
      return
    }

    if (event.key === " " || event.key === "Spacebar") {
      if (event.repeat || this.isInteractiveElement(event.target)) return

      event.preventDefault()
      this.togglePlay()
      this.showOverlayUi()
      return
    }

    // Modifier chords belong to the browser/OS (Cmd+Left is "back" in most
    // browsers), and a held key must not fire a burst of seeks: each one
    // restarts ffmpeg or the MSE session.
    if (event.repeat || event.metaKey || event.ctrlKey || event.altKey) return
    if (this.isInteractiveElement(event.target)) return

    const seekDelta = this.keyboardSeekDelta(event)
    if (seekDelta !== null) {
      if (event.shiftKey) return

      event.preventDefault()
      this.seekBySeconds(seekDelta)
      this.showOverlayUi()
      return
    }

    switch (event.key) {
      case "f":
      case "F":
        event.preventDefault()
        this.toggleFullscreen()
        return
      case "m":
      case "M":
        event.preventDefault()
        this.toggleMute()
        this.showOverlayUi()
        return
      default:
    }
  }

  keyboardSeekDelta(event) {
    if (event.key === "ArrowRight" || event.key === "Right" || event.code === "ArrowRight") {
      return KEYBOARD_SEEK_STEP_SECONDS
    }
    if (event.key === "ArrowLeft" || event.key === "Left" || event.code === "ArrowLeft") {
      return -KEYBOARD_SEEK_STEP_SECONDS
    }
    return null
  }

  isInteractiveElement(element) {
    return element instanceof Element && element.closest(INTERACTIVE_SELECTOR)
  }

  navigateBack(event) {
    event.preventDefault()
    event.stopImmediatePropagation()
    const href = event.currentTarget.href
    this.stopPlaybackForNavigation()
    window.location.href = href
  }

  // Tear down playback before navigating away.  The ONLY thing that
  // must happen synchronously is aborting the fetch so the backend
  // kills ffmpeg (Media::Transcoder ensure block on ClientDisconnected).
  // The video element teardown (revokeObjectURL, src="", load) is
  // skipped: load() forces a synchronous media-engine pipeline flush
  // that blocks the main thread for a noticeable moment — especially
  // with a deep MSE buffer and hardware decoding — and the page is
  // being destroyed anyway.  pause() alone is cheap (no flush) and is
  // called first so the user sees the stream stop the instant they
  // click back, instead of the video playing on while the new page
  // loads.  The beforeunload handler is skipped to avoid a duplicate
  // save (navigateBack already saved).
  stopPlaybackForNavigation() {
    this.invalidatePlaybackRequest()
    this.cancelMseContinuation()
    this.teardownPictureInPicture()
    if (this.hasVideoTarget) { try { this.videoTarget.pause() } catch {} }
    this.playbackCoordinator().disconnect()
    this.saveProgressSync()
    this.navigatingAway = true
    if (this.fetchController) { this.fetchController.abort(); this.fetchController = null }
    this.bufferQueue = []
    this.fmp4Buffer = null; this.fmp4BufferSize = 0
  }

  // Auto-advance to the next episode when the current one finishes.
  // Only applies to shows — movies just stop (progress already saved).
  async onVideoEnded() {
    if (this.typeValue !== "show" || this.advancingEpisode || this.navigatingAway || this.playbackDisconnected) return
    await this.loadNextEpisode()
    if (this.playbackDisconnected || this.navigatingAway) return
    if (this.nextEpisode?.url) {
      await this.skipToNextEpisode()
    } else {
      await this.saveProgress(true)
    }
  }

  async loadNextEpisode() {
    if (this.typeValue !== "show" || !this.nextEpisodeUrlValue || this.playbackDisconnected) return
    if (this.nextEpisodeRequest) return this.nextEpisodeRequest

    const controller = new AbortController()
    this.nextEpisodeAbortController = controller
    const timeout = setTimeout(() => controller.abort(), 10000)
    this.nextEpisodeRequest = (async () => {
      try {
        const response = await fetch(this.nextEpisodeUrlValue, {
          headers: { Accept: "application/json" }, signal: controller.signal
        })
        if (!response.ok) throw new Error("Next episode lookup failed")
        const data = await response.json()
        if (controller.signal.aborted || this.playbackDisconnected || this.navigatingAway) return
        this.nextEpisode = data.available && data.url ? data : null
        this.updateNextEpisodePrompt()
      } catch {
        // A metadata outage must not interrupt the current episode. Allow an
        // end-of-playback retry, but never poll on every timeupdate event.
        if (this.nextEpisodeAbortController === controller) this.nextEpisodeRequest = null
      } finally {
        clearTimeout(timeout)
      }
    })()
    return this.nextEpisodeRequest
  }

  updateNextEpisodePrompt() {
    if (!this.hasNextEpisodePromptTarget) return
    const start = nextEpisodePromptStart({
      duration: this.effectiveDuration(), chapters: this.tracksData?.chapters,
      fallbackSeconds: this.nextEpisodePromptSecondsValue
    })
    const visible = this.typeValue === "show" && !!this.nextEpisode?.url &&
      this.playbackStarted && !this.playbackDisconnected && !this.navigatingAway &&
      !this.isSeeking && !this.videoTarget.seeking && start !== null &&
      this.currentPlaybackPosition() >= start
    this.nextEpisodePromptTarget.classList.toggle("hidden", !visible)
    this.nextEpisodeButtonTarget.disabled = !!this.advancingEpisode
    if (this.hasNextEpisodeLabelTarget) {
      this.nextEpisodeLabelTarget.textContent = this.nextEpisode?.title || ""
    }
  }

  async skipToNextEpisode() {
    if (this.typeValue !== "show" || !this.nextEpisode?.url || this.advancingEpisode ||
        this.navigatingAway || this.playbackDisconnected) return

    this.advancingEpisode = true
    this.updateNextEpisodePrompt()
    if (this.hasNextEpisodeStatusTarget) this.nextEpisodeStatusTarget.textContent = "Starting next episode…"
    try {
      // Wait for older progress writes before persisting completion. Suppress
      // periodic/unload saves so they cannot overwrite it with the credits position.
      if (!await this.saveProgress(true)) throw new Error("Completion save failed")
      if (this.playbackDisconnected || this.navigatingAway) return
      this.stopPlaybackForNavigation()
      window.location.href = this.nextEpisode.url
    } catch {
      if (this.hasNextEpisodeStatusTarget) {
        this.nextEpisodeStatusTarget.textContent = "Could not save progress. Please try again."
      }
    } finally {
      if (!this.navigatingAway) this.advancingEpisode = false
      this.updateNextEpisodePrompt()
    }
  }

  // ── Skip intro ────────────────────────────────────────────────────

  refreshIntroRange() {
    this.introDismissed = false
    this.introRange = null
    this.introRangeResolved = false
    this.updateIntroPrompt()
  }

  // Resolved lazily: the tracks response can arrive before the element knows
  // its duration, and a range computed from an unknown duration is discarded.
  introRangeForPlayback() {
    if (this.introRange) return this.introRange
    if (this.introRangeResolved) return null

    const duration = this.effectiveDuration()
    if (!(duration > 0)) return null

    this.introRange = this.typeValue === "show" ?
      introSkipRange({ intro: this.tracksData?.intro, chapters: this.tracksData?.chapters, duration }) : null
    this.introRangeResolved = true
    return this.introRange
  }

  updateIntroPrompt() {
    if (!this.hasIntroPromptTarget) return

    const visible = this.typeValue === "show" &&
      this.playbackStarted && !this.playbackDisconnected && !this.navigatingAway &&
      !this.isSeeking && !this.videoTarget.seeking &&
      introSkipVisible({
        range: this.introRangeForPlayback(),
        position: this.currentPlaybackPosition(),
        dismissed: this.introDismissed
      })
    this.introPromptTarget.classList.toggle("hidden", !visible)
  }

  skipIntro() {
    const range = this.introRangeForPlayback()
    if (!range || this.introDismissed || this.playbackDisconnected || this.navigatingAway) return

    this.introDismissed = true
    this.updateIntroPrompt()
    // seekToSeconds() floors, so a fractional intro end would land back
    // inside the intro if the lead were added without rounding up.
    this.seekToSeconds(Math.ceil(range.end + INTRO_SKIP_LEAD_SECONDS))
  }

  onVideoError(e) {
    const video = this.videoTarget
    const err = video.error
    if (!err) return

    console.error("Video error:", {
      code: err.code,
      message: err.message,
      src: video.src,
      currentSrc: video.currentSrc,
      readyState: video.readyState,
      networkState: video.networkState,
      isHls: this.isHls()
    })

    if (this.isHls()) {
      this.showSeekingOverlay("Stream error. Tap to retry.", { force: true })
      this.setOverlayRetry(() => {
        this.hideSeekingOverlay()
        if (this.hlsSessionId) {
          video.load()
          void this.requestPlayback()
        } else {
          this.startHlsPlayback()
        }
      })
      return
    }

    if (this.isDirectPlay() && this.isSafari()) {
      console.warn("Safari native playback failed — falling back to HLS.")
      const targetSeconds = Math.floor(this.directPlayPosition())
      this.startSecondsValue = targetSeconds
      this.element.dataset.videoPlayerStartSecondsValue = targetSeconds.toString()
      this.showBufferingOverlay()
      this.startHlsPlayback()
      return
    }

    // Remux can repair a failed network/container delivery, but it copies
    // the video codec unchanged. Decode/unsupported-source errors must go
    // directly to video transcoding instead of retrying the same codec.
    if (err.code === 2 && this.isNativeDirectPlay() && this.remuxDirectEligible()) {
      console.warn("Native direct network failed — falling back to remux.")
      const targetSeconds = Math.floor(this.leaveDirectPlay())
      this.startSecondsValue = targetSeconds
      this.element.dataset.videoPlayerStartSecondsValue = targetSeconds.toString()
      this.showBufferingOverlay()
      this.startRemuxDirectPlay()
      return
    }

    if (this.isDirectPlay()) {
      console.warn("Direct play failed — falling back to MSE/transcode.")
      const targetSeconds = Math.floor(this.leaveDirectPlay())
      this.streamingUrlValue = this.element.dataset.videoPlayerStreamingUrlValue
      this.restartPlaybackAt(targetSeconds)
    }
  }

  pauseAndDetachVideo() {
    if (!this.hasVideoTarget) return
    try {
      if (this.fetchController) { this.fetchController.abort(); this.fetchController = null }
      this.bufferQueue = []
      this.fmp4Buffer = null; this.fmp4BufferSize = 0
      if (this.mediaSource) {
        if (this.mediaSource.readyState === "open") { try { this.mediaSource.endOfStream() } catch {} }
        this.mediaSource = null
        this.sourceBuffer = null
      }
      this.videoTarget.pause()
      if (this.videoTarget.src.startsWith("blob:")) URL.revokeObjectURL(this.videoTarget.src)
      this.videoTarget.src = ""
      this.videoTarget.removeAttribute("src")
      this.videoTarget.load()
    } catch {}
  }

  updatePlayIcon() {
    if (this.hasPlayButtonTarget) {
      this.playButtonTarget.setAttribute("aria-label", this.videoTarget.paused ? "Play" : "Pause")
    }
    if (this.videoTarget.paused) {
      this.playIconTarget.classList.remove("hidden")
      this.pauseIconTarget.classList.add("hidden")
      // Disarm the progress watchdog on a deliberate pause —
      // currentTime won't advance, but this is not a stall.
      this.stopProgressWatchdog()
    } else {
      this.playIconTarget.classList.add("hidden")
      this.pauseIconTarget.classList.remove("hidden")
      // Re-arm on resume (also covers recovery from a rebuffer pause
      // gated by maybeStartPlayback).
      this.startProgressWatchdog()
    }
  }

  onVideoReady() {
    const video = this.videoTarget
    if (video.paused || video.ended || video.seeking || this.userPaused || this.navigatingAway) return
    if (this.systemRebufferPaused || this.subtitlePlaybackHoldToken != null) return

    this.playbackStarted = true
    this.seekResumePending = false
    clearTimeout(this.bufferingOverlayTimer)
    this.bufferingOverlayTimer = null
    this.isStalled = false
    this.clearStallWatchdog()
    this.streamRecoveryAttempts = 0
    this.streamRecoveryActive = false
    this.clearPlayPrompt()
    this.hideStartupOverlay()
    this.startProgressWatchdog()
    this.hideSeekingOverlay()
  }

  observePlaybackProgress() {
    const video = this.videoTarget
    const blocked = video.paused || video.ended || video.seeking || this.userPaused ||
      this.isSeeking || this.systemRebufferPaused || this.navigatingAway ||
      this.subtitlePlaybackHoldToken != null
    if (blocked) {
      this.playbackObservation = null
      return
    }

    const observation = { source: video.src, currentSource: video.currentSrc, position: video.currentTime }
    const previous = this.playbackObservation
    if (!previous || previous.source !== observation.source ||
        previous.currentSource !== observation.currentSource || observation.position < previous.position) {
      this.playbackObservation = observation
      return
    }
    // Keep a baseline across small updates; downloads and appends aren't motion.
    if (observation.position <= previous.position + 0.1) return
    this.playbackObservation = observation
    this.onVideoReady()
  }

  syncStartupOverlay() {
    this.observePlaybackProgress()
  }

  hideStartupOverlay() {
    if (!this.hasStartupOverlayTarget) return
    if (this.startupOverlayTarget.getAttribute?.("aria-hidden") === "true") return

    this.startupOverlayTarget.classList.add("opacity-0", "pointer-events-none")
    this.startupOverlayTarget.setAttribute("aria-hidden", "true")
    this.clearStartupOverlayTimer()
    this.startupOverlayHideTimer = setTimeout(() => {
      if (this.hasStartupOverlayTarget) this.startupOverlayTarget.classList.add("hidden")
    }, 220)
  }

  clearStartupOverlayTimer() {
    if (!this.startupOverlayHideTimer) return

    clearTimeout(this.startupOverlayHideTimer)
    this.startupOverlayHideTimer = null
  }

  // ── Volume / mute ─────────────────────────────────────────────────

  toggleMute() {
    const muted = !this.videoTarget.muted
    this.invalidatePlaybackRequest()
    this.videoTarget.muted = muted
  }

  updateVolumeIcon() {
    const silent = this.videoTarget.muted || this.videoTarget.volume === 0
    if (this.hasMuteButtonTarget) this.muteButtonTarget.setAttribute("aria-label", silent ? "Unmute" : "Mute")
    if (silent) {
      this.volumeIconTarget.classList.add("hidden")
      this.muteIconTarget.classList.remove("hidden")
    } else {
      this.volumeIconTarget.classList.remove("hidden")
      this.muteIconTarget.classList.add("hidden")
    }
  }

  // ── Audio / subtitles ─────────────────────────────────────────────

  async loadMediaTracks() {
    if (this.mediaTracksLoaded) return
    if (!this.hasTracksUrlValue) return

    const source = this.sourceToken()
    if (!source) return

    try {
      const url = new URL(this.tracksUrlValue, window.location.origin)
      url.searchParams.set("source", source)
      this.addContentMetadataParams(url)
      const response = await fetch(url.pathname + url.search, { headers: { "Accept": "application/json" } })
      if (!response.ok) return

      const data = await response.json()
      this.tracksData = data
      const sourceDuration = Number(data.duration)
      if (this.validDuration(sourceDuration)) {
        this.knownDuration = sourceDuration
        this.updateDurationDisplay()
      }
      this.refreshIntroRange()
      this.updateNextEpisodePrompt()
      this.mediaTracksLoaded = true
      this.audioTracks = Array.isArray(data.audio) ? data.audio : []
      this.subtitleTracks = Array.isArray(data.subtitles) ? data.subtitles : []
      this.selectedAudioStream ||= this.preferredAudioTrack()?.index?.toString() || null
      if (this.selectedSubtitleStream && !this.subtitleTrackForStream(this.selectedSubtitleStream)) {
        this.selectedSubtitleStream = null
      }
      this.renderTrackControls()
      if (this.textSubtitleSelected()) this.loadSubtitleTrack(this.currentPlaybackPosition(), {
        durationSeconds: SUBTITLE_STARTUP_WINDOW_SECONDS,
        lookBehindSeconds: SUBTITLE_STARTUP_LOOK_BEHIND_SECONDS,
        holdPlayback: true
      })
    } catch (e) {
      console.warn("Track probe failed:", e)
    }
  }

  preferredAudioTrack() {
    const languagePriority = this.languagePriority()
    const preferredTracks = this.audioTracks
      .filter((track) => languagePriority.includes(track.language))
      .sort((a, b) => {
        const languageDelta = languagePriority.indexOf(a.language) - languagePriority.indexOf(b.language)
        if (languageDelta !== 0) return languageDelta
        return Number(a.position || 0) - Number(b.position || 0)
      })

    return preferredTracks[0] || this.audioTracks.find((track) => track.default) || this.audioTracks[0]
  }

  languagePriority() {
    const languages = [this.defaultLanguageValue, ...this.preferredLanguages()]
    return [...new Set(languages.map((language) => language?.toString().toUpperCase()).filter(Boolean))]
  }

  preferredLanguages() {
    try {
      const parsed = JSON.parse(this.preferredLanguagesValue || "[]")
      return Array.isArray(parsed) ? parsed : []
    } catch {
      return []
    }
  }

  renderTrackControls() {
    this.renderAudioControls()
    this.renderSubtitleControls()
  }

  renderAudioControls() {
    if (!this.hasAudioControlsTarget || !this.hasAudioOptionsTarget) return
    if (this.audioTracks.length <= 1) {
      this.audioControlsTarget.classList.add("hidden")
      return
    }

    this.audioControlsTarget.classList.remove("hidden")
    this.audioOptionsTarget.replaceChildren()
    this.audioTracks.forEach((track) => {
      this.audioOptionsTarget.appendChild(this.trackOptionButton({
        label: track.label || "Audio",
        selected: track.index?.toString() === this.selectedAudioStream,
        datasetName: "audioStream",
        datasetValue: track.index,
        action: "click->video-player#selectAudioTrack"
      }))
    })
    this.updateAudioButtonLabel()
  }

  renderSubtitleControls() {
    if (!this.hasSubtitleControlsTarget || !this.hasSubtitleOptionsTarget) return
    if (this.subtitleTracks.length === 0) {
      this.subtitleControlsTarget.classList.add("hidden")
      return
    }

    this.subtitleControlsTarget.classList.remove("hidden")
    this.subtitleOptionsTarget.replaceChildren()
    this.subtitleOptionsTarget.appendChild(this.trackOptionButton({
      label: "Off",
      selected: !this.selectedSubtitleStream,
      datasetName: "subtitleStream",
      datasetValue: "",
      action: "click->video-player#selectSubtitleTrack"
    }))

    this.subtitleTracks.forEach((track) => {
      this.subtitleOptionsTarget.appendChild(this.trackOptionButton({
        label: track.label || "Subtitle",
        selected: track.index?.toString() === this.selectedSubtitleStream,
        datasetName: "subtitleStream",
        datasetValue: track.index,
        action: track.external === true
          ? "click->video-player#selectSubtitleTrack pointerenter->video-player#prefetchSubtitleTrack focus->video-player#prefetchSubtitleTrack"
          : "click->video-player#selectSubtitleTrack"
      }))
    })
    this.updateSubtitleButtonLabel()
  }

  trackOptionButton({ label, selected, datasetName, datasetValue, action }) {
    const button = document.createElement("button")
    button.type = "button"
    button.className = `block w-full text-left px-2 py-1.5 rounded transition-colors ${selected ? "bg-sv-accent text-white" : "hover:bg-sv-surface-hover text-sv-text-muted hover:text-white"}`
    button.dataset[datasetName] = datasetValue?.toString() || ""
    button.dataset.action = action
    button.textContent = label
    return button
  }

  selectAudioTrack(event) {
    const selectedStream = event.currentTarget.dataset.audioStream
    if (!selectedStream || selectedStream === this.selectedAudioStream) {
      this.closeTrackMenus()
      return
    }

    this.selectedAudioStream = selectedStream
    this.renderAudioControls()
    this.closeTrackMenus()

    const targetSeconds = Math.floor(this.currentPlaybackPosition())
    this.restartPlaybackAt(targetSeconds)
  }

  selectSubtitleTrack(event) {
    const previousBurnedSubtitle = this.burnedSubtitleSelected()
    const selectedStream = event.currentTarget.dataset.subtitleStream || null
    if (selectedStream === this.selectedSubtitleStream) {
      this.closeTrackMenus()
      return
    }

    this.selectedSubtitleStream = selectedStream
    this.subtitleRetryAfter = 0
    this.clearSubtitleCues()
    this.renderSubtitleControls()
    this.closeTrackMenus()

    const targetSeconds = Math.floor(this.currentPlaybackPosition())
    if (previousBurnedSubtitle || this.burnedSubtitleSelected()) {
      this.restartPlaybackAt(targetSeconds)
    } else if (this.textSubtitleSelected()) {
      this.loadSubtitleTrack(targetSeconds, {
        durationSeconds: SUBTITLE_STARTUP_WINDOW_SECONDS,
        lookBehindSeconds: SUBTITLE_STARTUP_LOOK_BEHIND_SECONDS,
        holdPlayback: true
      })
    }
  }

  currentPlaybackPosition() {
    return this.videoTarget.currentTime + this.playbackTimelineOffset()
  }

  reloadTextSubtitlesAt(position, holdPlayback = false) {
    if (!this.textSubtitleSelected()) return

    this.loadSubtitleTrack(position, {
      durationSeconds: SUBTITLE_STARTUP_WINDOW_SECONDS,
      lookBehindSeconds: SUBTITLE_STARTUP_LOOK_BEHIND_SECONDS,
      holdPlayback: holdPlayback
    })
  }

  selectedSubtitleTrack() {
    if (!this.selectedSubtitleStream) return null

    return this.subtitleTrackForStream(this.selectedSubtitleStream)
  }

  subtitleTrackForStream(subtitleStream) {
    if (!subtitleStream) return null

    return this.subtitleTracks.find((track) => track.index?.toString() === subtitleStream) || null
  }

  textSubtitleSelected() {
    return this.selectedSubtitleTrack()?.text_supported === true
  }

  burnedSubtitleSelected() {
    if (!this.selectedSubtitleStream) return false

    const track = this.selectedSubtitleTrack()
    return !track || track.text_supported !== true
  }

  externalSubtitleSelected() {
    return this.selectedSubtitleTrack()?.external === true
  }

  prefetchSubtitleTrack(event) {
    this.prefetchSubtitleStream(event.currentTarget.dataset.subtitleStream)
  }

  prefetchLikelyExternalSubtitle() {
    const selectedTrack = this.subtitleTrackForStream(this.selectedSubtitleStream)
    const track = selectedTrack?.external === true ? selectedTrack : this.subtitleTracks.find((candidate) => candidate.external === true)
    this.prefetchSubtitleStream(track?.index?.toString())
  }

  subtitlePipeline() {
    return this.playbackCoordinator().subtitles
  }

  prefetchSubtitleStream(subtitleStream) {
    return this.subtitlePipeline().prefetch(subtitleStream)
  }

  addContentMetadataParams(url) {
    return this.subtitlePipeline().addContentMetadata(url)
  }

  async loadSubtitleTrack(currentPosition = this.currentPlaybackPosition(), options = {}) {
    return this.subtitlePipeline().load(currentPosition, options)
  }

  subtitleRequestUrl(source, subtitleStream, windowStart, durationSeconds) {
    return this.subtitlePipeline().requestUrl(source, subtitleStream, windowStart, durationSeconds)
  }

  subtitleRequestKey(subtitleStream, windowStart, durationSeconds) {
    return this.subtitlePipeline().requestKey(subtitleStream, windowStart, durationSeconds)
  }

  async fetchSubtitleResponse(url, signal) {
    return this.subtitlePipeline().fetchResponse(url, signal)
  }

  rememberPrefetchedSubtitleResponse(requestKey, response) {
    return this.subtitlePipeline().rememberPrefetchedResponse(requestKey, response)
  }

  applySubtitleResponse(response, windowStart) {
    return this.subtitlePipeline().applyResponse(response, windowStart)
  }

  beginSubtitlePlaybackHold(holdPlayback, loadToken) {
    return this.subtitlePipeline().beginPlaybackHold(holdPlayback, loadToken)
  }

  finishSubtitlePlaybackHold(loadToken) {
    return this.subtitlePipeline().finishPlaybackHold(loadToken)
  }

  removeTextSubtitleTrack() {
    return this.subtitlePipeline().removeTextTrack()
  }

  resetSubtitleWindow() {
    return this.subtitlePipeline().resetWindow()
  }

  subtitleWindowDuration(value) {
    return this.subtitlePipeline().windowDuration(value)
  }

  subtitleLookBehind(value, durationSeconds) {
    return this.subtitlePipeline().lookBehind(value, durationSeconds)
  }

  scheduleSubtitleRetry(delayMs = 5000) {
    return this.subtitlePipeline().scheduleRetry(delayMs)
  }

  primeSubtitleContinuation(requestedSubtitleStream) {
    return this.subtitlePipeline().primeContinuation(requestedSubtitleStream)
  }

  abortSubtitleLoad() {
    return this.subtitlePipeline().abortLoad()
  }

  clearSubtitleCues() {
    return this.subtitlePipeline().clearCues()
  }

  mergeSubtitleCues(existingCues, incomingCues, currentPosition) {
    return this.subtitlePipeline().mergeCues(existingCues, incomingCues, currentPosition)
  }

  pruneSubtitleCues(cues, currentPosition) {
    return this.subtitlePipeline().pruneCues(cues, currentPosition)
  }

  webVttParser() {
    this._webVttParser ||= new WebVttParser()
    return this._webVttParser
  }

  parseWebVtt(text, offsetSeconds = 0) {
    return this.webVttParser().parse(text, offsetSeconds)
  }

  parseWebVttCue(block) {
    return this.webVttParser().parseCue(block)
  }

  parseCueTimestamp(value) {
    return this.webVttParser().parseTimestamp(value)
  }

  cleanCueText(text) {
    return this.webVttParser().cleanText(text)
  }

  updateSubtitleOverlay(currentPos) {
    if (!this.hasSubtitleOverlayTarget) return
    this.ensureSubtitleWindow(currentPos)
    if (this.subtitleCues.length === 0) return

    const activeCues = this.subtitleCues
      .filter((cue) => currentPos >= cue.start && currentPos <= cue.end)
      .map((cue) => cue.text)

    if (activeCues.length === 0) {
      this.subtitleOverlayTarget.textContent = ""
      this.subtitleOverlayTarget.classList.add("hidden")
      return
    }

    this.subtitleOverlayTarget.textContent = activeCues.join("\n")
    this.subtitleOverlayTarget.classList.remove("hidden")
  }

  ensureSubtitleWindow(currentPos) {
    return this.subtitlePipeline().ensureWindow(currentPos)
  }

  updateAudioButtonLabel() {
    if (!this.hasAudioButtonLabelTarget) return

    const selectedTrack = this.audioTracks.find((track) => track.index?.toString() === this.selectedAudioStream)
    this.audioButtonLabelTarget.textContent = selectedTrack?.language_label || "Audio"
  }

  updateSubtitleButtonLabel() {
    if (!this.hasSubtitleButtonLabelTarget) return

    const selectedTrack = this.subtitleTracks.find((track) => track.index?.toString() === this.selectedSubtitleStream)
    this.subtitleButtonLabelTarget.textContent = selectedTrack?.language_label || "CC"
  }

  toggleAudioMenu(event) {
    event.stopPropagation()
    this.toggleTrackMenu(this.audioMenuTarget, this.hasSubtitleMenuTarget ? this.subtitleMenuTarget : null)
  }

  toggleSubtitleMenu(event) {
    event.stopPropagation()
    this.toggleTrackMenu(this.subtitleMenuTarget, this.hasAudioMenuTarget ? this.audioMenuTarget : null)
    if (!this.subtitleMenuTarget.classList.contains("hidden")) this.prefetchLikelyExternalSubtitle()
  }

  toggleSpeedMenu(event) {
    event.stopPropagation()
    if (this.hasAudioMenuTarget) this.audioMenuTarget.classList.add("hidden")
    if (this.hasSubtitleMenuTarget) this.subtitleMenuTarget.classList.add("hidden")
    this.toggleTrackMenu(this.speedMenuTarget, null)
  }

  selectSpeed(event) {
    event.preventDefault()
    const rate = Number(event.currentTarget.dataset.speed)
    if (!Number.isFinite(rate) || rate <= 0) return

    this.applyPlaybackRate(rate)
    this.closeTrackMenus()
  }

  // The menu is a radio group, so Up/Down walk the options instead of the
  // document handler seeking the media by 15 seconds.
  onSpeedMenuKeydown(event) {
    if (event.key === "Escape") {
      event.preventDefault()
      this.closeTrackMenus()
      this.speedMenuTarget.classList.add("hidden")
      this.speedControlsTarget.querySelector("button")?.focus()
      return
    }

    const direction = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0
    if (direction === 0) return

    const options = Array.from(this.speedMenuTarget.querySelectorAll("[data-video-player-speed]"))
    if (options.length === 0) return

    event.preventDefault()
    const current = options.indexOf(event.target)
    const next = current === -1
      ? (direction > 0 ? 0 : options.length - 1)
      : (current + direction + options.length) % options.length
    options[next].focus()
  }

  // defaultPlaybackRate survives the src reloads used when seeking a remux or
  // transcode, so the chosen speed sticks across a seek.
  applyPlaybackRate(rate) {
    const video = this.videoTarget
    this.playbackRate = rate
    video.defaultPlaybackRate = rate
    video.playbackRate = rate
    this.updateSpeedLabel()
    this.markSpeedOptions()
  }

  updateSpeedLabel() {
    if (!this.hasSpeedButtonLabelTarget) return

    this.speedButtonLabelTarget.textContent = `${this.playbackRate || 1}×`
  }

  markSpeedOptions() {
    if (!this.hasSpeedMenuTarget) return

    this.speedMenuTarget.querySelectorAll("[data-video-player-speed]").forEach((option) => {
      const selected = Number(option.dataset.videoPlayerSpeed) === this.playbackRate
      option.setAttribute("aria-checked", selected ? "true" : "false")
      option.classList.toggle("bg-white/15", selected)
      option.classList.toggle("font-semibold", selected)
    })
  }

  toggleTrackMenu(menu, otherMenu) {
    otherMenu?.classList.add("hidden")
    menu.classList.toggle("hidden")
    this.syncTrackMenuTriggers()
    this.showOverlayUi()
    if (!menu.classList.contains("hidden")) this.clearUiHideTimer()
  }

  closeTrackMenus() {
    if (this.hasAudioMenuTarget) this.audioMenuTarget.classList.add("hidden")
    if (this.hasSubtitleMenuTarget) this.subtitleMenuTarget.classList.add("hidden")
    if (this.hasSpeedMenuTarget) this.speedMenuTarget.classList.add("hidden")
    this.syncTrackMenuTriggers()
    this.scheduleUiHide()
  }

  // Each menu paired with the button that opens it.
  trackMenuTriggers() {
    const pairs = []
    if (this.hasAudioMenuTarget && this.hasAudioButtonTarget) pairs.push([this.audioMenuTarget, this.audioButtonTarget])
    if (this.hasSubtitleMenuTarget && this.hasSubtitleButtonTarget) pairs.push([this.subtitleMenuTarget, this.subtitleButtonTarget])
    if (this.hasSpeedMenuTarget && this.hasSpeedButtonTarget) pairs.push([this.speedMenuTarget, this.speedButtonTarget])
    return pairs
  }

  syncTrackMenuTriggers() {
    this.trackMenuTriggers().forEach(([menu, trigger]) => {
      trigger.setAttribute("aria-expanded", menu.classList.contains("hidden") ? "false" : "true")
    })
  }

  openTrackMenuTrigger() {
    return this.trackMenuTriggers().find(([menu]) => !menu.classList.contains("hidden"))?.[1] || null
  }

  trackMenuOpen() {
    return (this.hasAudioMenuTarget && !this.audioMenuTarget.classList.contains("hidden")) ||
      (this.hasSubtitleMenuTarget && !this.subtitleMenuTarget.classList.contains("hidden")) ||
      (this.hasSpeedMenuTarget && !this.speedMenuTarget.classList.contains("hidden"))
  }

  onDocumentClick(event) {
    if (!this.trackMenuOpen()) return
    if (this.hasAudioControlsTarget && this.audioControlsTarget.contains(event.target)) return
    if (this.hasSubtitleControlsTarget && this.subtitleControlsTarget.contains(event.target)) return
    if (this.hasSpeedControlsTarget && this.speedControlsTarget.contains(event.target)) return

    this.closeTrackMenus()
  }

  // ── Picture in picture ────────────────────────────────────────────
  // Every playback path renders into the single <video> element, so PiP
  // is a browser call on that element rather than a new stream. Chrome
  // (Android included) exposes the standard API; Safari exposes
  // webkitSetPresentationMode. A browser with neither keeps the button
  // hidden instead of showing a dead control.

  // Safari answers webkitSupportsPresentationMode for the mode it will
  // really grant. iPhone returns false for inline video and only grants
  // picture in picture from its native fullscreen player.
  supportsWebkitPresentationMode() {
    if (!this.hasVideoTarget) return false

    const video = this.videoTarget
    if (typeof video.webkitSetPresentationMode !== "function") return false
    return typeof video.webkitSupportsPresentationMode === "function"
      ? video.webkitSupportsPresentationMode("picture-in-picture") === true
      : true
  }

  supportsStandardPictureInPicture() {
    if (!this.hasVideoTarget) return false

    // A missing flag means the browser does not implement the property.
    // Only an explicit false means picture in picture is denied.
    return typeof this.videoTarget.requestPictureInPicture === "function" &&
      document.pictureInPictureEnabled !== false
  }

  pictureInPictureSupported() {
    return this.supportsWebkitPresentationMode() || this.supportsStandardPictureInPicture()
  }

  pictureInPictureActive() {
    if (!this.hasVideoTarget) return false

    const video = this.videoTarget
    return document.pictureInPictureElement === video ||
      video.webkitPresentationMode === "picture-in-picture"
  }

  setupPictureInPicture() {
    if (!this.hasPipButtonTarget || !this.hasVideoTarget) return
    this.reportPictureInPictureDiagnostic("pip_setup", { supported: this.pictureInPictureSupported() })
    if (!this.pictureInPictureSupported()) return

    this.pipButtonTarget.classList.remove("hidden")
    this.pipChangeHandler = () => this.updatePictureInPictureState()
    this.videoTarget.addEventListener("enterpictureinpicture", this.pipChangeHandler)
    this.videoTarget.addEventListener("leavepictureinpicture", this.pipChangeHandler)
    this.videoTarget.addEventListener("webkitpresentationmodechanged", this.pipChangeHandler)
    this.updatePictureInPictureState()
  }

  // Called from disconnect and before navigating away: a PiP window that
  // outlives its page would keep a detached element on screen.
  teardownPictureInPicture() {
    if (!this.hasVideoTarget) return

    if (this.pipChangeHandler) {
      this.videoTarget.removeEventListener("enterpictureinpicture", this.pipChangeHandler)
      this.videoTarget.removeEventListener("leavepictureinpicture", this.pipChangeHandler)
      this.videoTarget.removeEventListener("webkitpresentationmodechanged", this.pipChangeHandler)
      this.pipChangeHandler = null
    }
    if (this.pictureInPictureActive()) void this.exitPictureInPicture()
  }

  updatePictureInPictureState() {
    if (!this.hasPipButtonTarget) return

    const active = this.pictureInPictureActive()
    const label = active ? "Exit picture in picture" : "Picture in picture"
    this.pipButtonTarget.setAttribute("aria-pressed", active ? "true" : "false")
    this.pipButtonTarget.setAttribute("aria-label", label)
    this.pipButtonTarget.setAttribute("title", label)
    this.pipButtonTarget.classList.toggle("text-iris-400", active)
  }

  isStandaloneWebApp() {
    try {
      return Boolean(globalThis.navigator?.standalone) ||
        Boolean(globalThis.matchMedia?.("(display-mode: standalone)")?.matches)
    } catch {
      return false
    }
  }

  // WebKit refuses picture in picture in iOS Home Screen web apps, with no
  // API to detect it beyond the display mode itself. Say so instead of
  // pretending the tap failed.
  pictureInPictureBlockedByStandaloneMode() {
    return this.isIOS() && this.isStandaloneWebApp()
  }

  async togglePictureInPicture() {
    if (!this.hasVideoTarget) return
    this.reportPictureInPictureDiagnostic("pip_tap")
    if (this.pictureInPictureActive()) return this.exitPictureInPicture()

    if (this.pictureInPictureBlockedByStandaloneMode()) {
      this.reportPictureInPictureDiagnostic("pip_standalone_blocked")
      this.showPictureInPictureNotice(`Picture in picture isn't available in the Home Screen app. Open ${window.location.host} in Safari to use it.`)
      return
    }

    if (!this.pictureInPictureSupported()) return this.showPictureInPictureNotice()

    const video = this.videoTarget
    // iOS only enters PiP for an element that is playing. The click is
    // the gesture both play() and the PiP request need, so resume here
    // rather than leaving the user with a control that does nothing.
    if (video.paused) {
      this.userPaused = false
      void this.requestPlayback()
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
    if (this.isIOS()) {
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
    const video = this.videoTarget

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
    if (!this.hasVideoTarget) return Promise.resolve(false)

    const video = this.videoTarget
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
    const video = this.videoTarget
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
    if (!this.hasPipNoticeTarget) return

    this.pipNoticeTarget.textContent = message
    this.pipNoticeTarget.classList.remove("hidden")
    clearTimeout(this.pipNoticeTimer)
    this.pipNoticeTimer = setTimeout(() => {
      this.pipNoticeTarget.classList.add("hidden")
      this.pipNoticeTimer = null
    }, 6000)
  }

  // Temporary diagnosis for the iPhone path: the server log carries the
  // API surface this device actually exposes, which the phone itself
  // cannot show without a cable. Whitelisted fields only.
  reportPictureInPictureDiagnostic(eventName, { stage = null, error = null, supported = null } = {}) {
    try {
      const video = this.videoTarget
      const enabled = document.pictureInPictureEnabled
      const flags = [
        `wk=${typeof video?.webkitSetPresentationMode === "function" ? 1 : 0}`,
        `wkSup=${this.supportsWebkitPresentationMode() ? 1 : 0}`,
        `std=${typeof video?.requestPictureInPicture === "function" ? 1 : 0}`,
        `flag=${enabled === undefined ? "u" : (enabled ? 1 : 0)}`,
        `ios=${this.isIOS() ? 1 : 0}`,
        `sa=${this.isStandaloneWebApp() ? 1 : 0}`,
        `sup=${supported === null ? "?" : (supported ? 1 : 0)}`,
        `src=${String(video?.currentSrc || video?.src || "").split(":")[0].slice(0, 5)}`,
        `full=${video?.webkitDisplayingFullscreen ? 1 : 0}`
      ].join(";")

      const body = JSON.stringify({
        event: eventName,
        playback_id: this.playbackId,
        path: this.playbackPath(),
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
    if (!this.hasVideoTarget) return

    const video = this.videoTarget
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

  // ── Fullscreen ────────────────────────────────────────────────────

  toggleFullscreen() {
    // Standard Fullscreen API — works on desktop and Android.
    // Both calls return a promise that rejects when fullscreen is denied.
    if (document.fullscreenElement) {
      document.exitFullscreen()?.catch?.(() => {})
    } else if (this.element.requestFullscreen) {
      this.element.requestFullscreen()?.catch?.(() => {})
    } else {
      // iOS Safari (including PWA standalone mode) doesn't support
      // the Fullscreen API on arbitrary elements.  Use the video
      // element's native webkitEnterFullscreen instead — it enters
      // iOS's built-in fullscreen video player.
      const video = this.videoTarget
      if (video.webkitEnterFullscreen) {
        video.webkitEnterFullscreen()
      }
    }
  }

  // ── Seek bar ──────────────────────────────────────────────────────

  // The seek bar shows the position within the full movie (not within
  // the current transcode fragment).  For transcode streams, seeking
  // restarts ffmpeg with -ss at the new position.
  seek(event) {
    if (this.suppressNextSeekClick) {
      this.suppressNextSeekClick = false
      return
    }
    if (this.isDragging) return // drag handler manages this
    const percent = this.seekPercentFromEvent(event)
    this.performSeek(percent)
  }

  startSeekDrag(event) {
    this.cancelSeekDrag()
    this.isDragging = true
    event.preventDefault()
    this.dragMoveHandler = (e) => this.onSeekDragMove(e)
    document.addEventListener("mousemove", this.dragMoveHandler)
    document.addEventListener("touchmove", this.dragMoveHandler)
  }

  onSeekDragMove(event) {
    if (!this.isDragging) return
    const percent = this.seekPercentFromEvent(event)
    this.updateSeekVisuals(percent)
  }

  stopSeekDrag(event) {
    if (!this.isDragging) return
    const percent = this.seekPercentFromEvent(event)
    this.cancelSeekDrag()
    this.suppressNextSeekClick = true
    this.clearSuppressSeekClickTimer()
    this.suppressSeekClickTimer = setTimeout(() => {
      this.suppressNextSeekClick = false
      this.suppressSeekClickTimer = null
    }, 250)
    this.performSeek(percent)
  }

  cancelSeekDrag() {
    this.isDragging = false
    if (!this.dragMoveHandler) return

    document.removeEventListener("mousemove", this.dragMoveHandler)
    document.removeEventListener("touchmove", this.dragMoveHandler)
    this.dragMoveHandler = null
  }

  clearSuppressSeekClickTimer() {
    if (!this.suppressSeekClickTimer) return

    clearTimeout(this.suppressSeekClickTimer)
    this.suppressSeekClickTimer = null
  }

  seekPercentFromEvent(event) {
    const rect = this.seekBarTarget.getBoundingClientRect()
    const point = event.changedTouches?.[0] || event.touches?.[0] || event
    const clientX = point.clientX ?? rect.left
    const percent = (clientX - rect.left) / rect.width
    return Math.max(0, Math.min(1, percent))
  }

  performSeek(percent) {
    if (this.knownDuration <= 0) return
    this.seekToSeconds(Math.floor(percent * this.knownDuration))
  }

  // Keyboard seeking jumps by a fixed offset from the current position
  // instead of a percentage, then reuses the same restart path as a
  // click on the seek bar.
  seekBySeconds(offsetSeconds) {
    if (this.knownDuration <= 0) return
    const position = this.currentPlaybackPosition()
    const targetSeconds = Math.max(0, Math.min(this.knownDuration, position + offsetSeconds))
    this.seekToSeconds(targetSeconds)
  }

  seekToSeconds(requestedSeconds) {
    if (this.knownDuration <= 0) return
    const duration = this.knownDuration
    // A restart at the very end has nothing left to encode, so no playing
    // event would ever release the seek. Stop one second short of it.
    const latestSeconds = Math.floor(duration > 1 ? duration - 1 : duration)
    const targetSeconds = Math.max(0, Math.min(latestSeconds, Math.floor(requestedSeconds)))
    if (targetSeconds === Math.floor(this.currentPlaybackPosition())) return
    this.seekResumePending = true

    if (this.isSeeking) {
      if (this.isRemuxDirectPlay()) {
        this.pendingSeekSeconds = null
        this.restartPlaybackAt(targetSeconds)
        this.currentTimeTarget.textContent = this.formatTime(targetSeconds)
        this.updateSeekVisuals(targetSeconds / this.knownDuration)
        return
      }
      this.pendingSeekSeconds = targetSeconds
      return
    }
    this.restartPlaybackAt(targetSeconds)
    this.currentTimeTarget.textContent = this.formatTime(targetSeconds)
    this.updateSeekVisuals(targetSeconds / this.knownDuration)
  }

  restartPlaybackAt(targetSeconds) {
    this.invalidatePlaybackRequest()
    this.playbackObservation = null
    if (this.isHls()) {
      this.isSeeking = true
      this.showSeekingOverlay("Seeking...")
      this.restartHlsSession(targetSeconds)
      return
    }

    // Remux seeks resolve the preceding source keyframe and skip its
    // pre-roll in the native element, preserving -c:v copy.
    if (this.isRemuxDirectPlay()) {
      this.isSeeking = true
      this.showSeekingOverlay("Seeking...")
      this.videoTarget.pause()
      this.stopProgressWatchdog()
      this.clearSubtitleCues()
      this.reloadTextSubtitlesAt(targetSeconds)
      this.resetProgressBaseline()
      this.loadRemuxAt(targetSeconds)
      return
    }

    // Native direct play cannot burn bitmap subtitles. Switch to the
    // transcode path below so ffmpeg receives and overlays the selection.
    if (this.isNativeDirectPlay() && this.burnedSubtitleSelected()) {
      this.directPlayActive = false
      this.remuxDirectPlay = false
    }

    // Direct play: browser handles seeking via Range requests.
    // Reset the progress watchdog so the freeze detector doesn't
    // fire during the seek (currentTime briefly stalls).
    if (this.isNativeDirectPlay()) {
      this.startSecondsValue = targetSeconds
      this.element.dataset.videoPlayerStartSecondsValue = targetSeconds.toString()
      this.videoTarget.currentTime = targetSeconds
      this.clearSubtitleCues()
      this.reloadTextSubtitlesAt(targetSeconds)
      this.resetProgressBaseline()
      return
    }

    this.isSeeking = true
    this.showSeekingOverlay()
    this.streamRecoveryAttempts = 0
    this.streamRecoveryActive = false
    this.startSecondsValue = targetSeconds
    this.element.dataset.videoPlayerStartSecondsValue = targetSeconds.toString()

    const nextSrc = this.buildMseStreamUrl(targetSeconds)
    this.streamingUrlValue = nextSrc
    this.element.dataset.videoPlayerStreamingUrlValue = nextSrc

    this.setupMseSource(nextSrc)

    this.clearSubtitleCues()
    this.reloadTextSubtitlesAt(targetSeconds, true)
  }

  // ── Time / progress updates ───────────────────────────────────────

  onTimeUpdate() {
    this.maybeJumpContinuationGap()
    const currentPos = this.currentPlaybackPosition()
    const duration = this.effectiveDuration()

    this.currentTimeTarget.textContent = this.formatTime(currentPos)
    this.updateSubtitleOverlay(currentPos)
    if (duration > 0) {
      this.updateSeekVisuals(currentPos / duration)
    }

    // Update the buffer bar every time the playhead moves — not just
    // when new data arrives (onProgress).  Without this, the grey buffer
    // bar stays at its old position while the playhead advances through
    // the buffer, making it look like there's lots of buffer ahead when
    // there isn't.  This is the #1 cause of "buffering happens when the
    // timeline shows lots of buffer ahead" — the timeline was lying.
    this.updateBufferBar()

    // A moving playhead, not accumulated buffer depth, confirms playback.
    this.observePlaybackProgress()
    this.updateNextEpisodePrompt()
    this.updateIntroPrompt()
  }

  // Update the grey buffer bar to show from the playhead to the end of
  // the buffered range containing currentTime.  Called from both
  // onTimeUpdate (every ~250ms) and onProgress (when new data arrives).
  updateBufferBar() {
    const video = this.videoTarget
    if (!video.buffered.length || this.knownDuration <= 0) return

    const timelineOffset = this.playbackTimelineOffset()
    const ct = video.currentTime + timelineOffset
    let bufferEndAbsolute = ct
    for (let i = 0; i < video.buffered.length; i++) {
      const rangeStart = video.buffered.start(i) + timelineOffset
      const rangeEnd = video.buffered.end(i) + timelineOffset
      if (ct >= rangeStart && ct <= rangeEnd) {
        bufferEndAbsolute = rangeEnd
        break
      }
    }

    const playheadPercent = Math.min(100, (ct / this.knownDuration) * 100)
    const bufferEndPercent = Math.min(100, (bufferEndAbsolute / this.knownDuration) * 100)
    this.seekBufferedTarget.style.left = `${playheadPercent}%`
    this.seekBufferedTarget.style.width = `${Math.max(0, bufferEndPercent - playheadPercent)}%`
  }

  onProgress() {
    this.lastProgressEventTime = Date.now()
    this.observePlaybackProgress()
    this.updateBufferBar()
  }

  updateSeekVisuals(fraction) {
    const percent = Math.max(0, Math.min(1, fraction)) * 100
    this.seekFilledTarget.style.width = `${percent}%`
    this.seekHandleTarget.style.left = `${percent}%`
    this.updateSeekBarValue(percent / 100)
  }

  // The bar is exposed as a slider, so assistive technology reads the
  // position from these attributes rather than from the painted widths.
  updateSeekBarValue(fraction) {
    if (!this.hasSeekBarTarget) return
    const duration = Math.floor(this.effectiveDuration())
    if (!(duration > 0)) return
    const seconds = Math.round(fraction * duration)
    this.seekBarTarget.setAttribute("aria-valuemax", String(duration))
    this.seekBarTarget.setAttribute("aria-valuenow", String(seconds))
    this.seekBarTarget.setAttribute("aria-valuetext", `${this.formatTime(seconds)} of ${this.formatTime(duration)}`)
  }

  effectiveDuration() {
    if (this.knownDuration > 0) return this.knownDuration
    const d = this.videoTarget.duration
    return this.validDuration(d) ? d + this.playbackTimelineOffset() : 0
  }

  updateDurationDisplay() {
    const duration = this.effectiveDuration()
    this.durationDisplayTarget.textContent = duration > 0 ? this.formatTime(duration) : "--:--"
  }

  validDuration(seconds) {
    return Number.isFinite(seconds) && seconds >= MIN_VALID_DURATION_SECONDS
  }

  formatTime(seconds) {
    if (!seconds || !isFinite(seconds) || seconds < 0) return "0:00"
    const h = Math.floor(seconds / 3600)
    const m = Math.floor((seconds % 3600) / 60)
    const s = Math.floor(seconds % 60)
    if (h > 0) return `${h}:${m.toString().padStart(2, "0")}:${s.toString().padStart(2, "0")}`
    return `${m}:${s.toString().padStart(2, "0")}`
  }

  // ── Seeking overlay ───────────────────────────────────────────────

  // `force` reveals the overlay outside a seek: a stream error must be shown
  // whatever state the overlay was left in (hidden, or a click-through
  // "Buffering..." spinner). `clickThrough` keeps the controls underneath
  // usable for a message that only gives advice.
  showSeekingOverlay(message = "Seeking...", { force = false, clickThrough = false } = {}) {
    this.clearOverlayRetry()
    if (this.hasSeekingOverlayMessageTarget) this.seekingOverlayMessageTarget.textContent = message
    if (this.isSeeking || force) {
      if (clickThrough) {
        this.seekingOverlayTarget.classList.add("pointer-events-none")
      } else {
        // Seeking and retry overlays are interactive. Remove the
        // pointer-events-none that showBufferingOverlay may have set.
        this.seekingOverlayTarget.classList.remove("pointer-events-none")
      }
      this.seekingOverlayTarget.classList.remove("hidden")
    }
  }

  // The overlay carries at most one tap-to-retry handler. Every error event
  // and recovery limit would otherwise stack another listener, and one tap
  // during a later seek would fire them all.
  setOverlayRetry(onRetry) {
    this.clearOverlayRetry()
    this.overlayRetryHandler = () => {
      this.clearOverlayRetry()
      onRetry()
    }
    this.seekingOverlayTarget.addEventListener("click", this.overlayRetryHandler)
  }

  clearOverlayRetry() {
    if (!this.overlayRetryHandler) return
    this.seekingOverlayTarget.removeEventListener("click", this.overlayRetryHandler)
    this.overlayRetryHandler = null
  }

  bufferedRangesDebug() {
    const r = this.videoTarget.buffered
    if (!r || r.length === 0) return "empty"
    return Array.from({ length: r.length }, (_, i) =>
      `[${r.start(i).toFixed(1)}-${r.end(i).toFixed(1)}]`
    ).join(" ")
  }

  // Show the overlay with a "Buffering..." message — used when the
  // video element runs out of data mid-playback (not a user seek).
  showBufferingOverlay() {
    this.clearOverlayRetry()
    if (this.hasSeekingOverlayMessageTarget) this.seekingOverlayMessageTarget.textContent = "Buffering..."
    // pointer-events-none so the user can still seek/click while the
    // buffering spinner is visible — the overlay is visual feedback,
    // not a modal.
    this.seekingOverlayTarget.classList.add("pointer-events-none")
    this.seekingOverlayTarget.classList.remove("hidden")
  }

  // Called only after a replacement source is ready (including remux pre-roll).
  // A deliberate pause must not wait for a playing event to release the UI.
  completePausedSeek() {
    if (!this.userPaused || !this.isSeeking || this.videoTarget.seeking ||
        this.navigatingAway || this.playbackDisconnected || this.subtitlePlaybackHoldToken != null) return
    this.hideSeekingOverlay()
  }

  hideSeekingOverlay() {
    this.clearOverlayRetry()
    if (this.subtitlePlaybackHoldToken !== null) return
    this.isSeeking = false
    this.seekingOverlayTarget.classList.add("hidden")
    this.seekingOverlayTarget.classList.remove("pointer-events-none")

    if (this.pendingSeekSeconds !== null) {
      const target = this.pendingSeekSeconds
      this.pendingSeekSeconds = null
      this.restartPlaybackAt(target)
    }
  }

  // ── Overlay UI (auto-hide) ────────────────────────────────────────

  showOverlayUi() {
    this.backButtonTarget.style.opacity = "1"
    // The bar spans the full width above the player, so it must not swallow
    // clicks meant for the Stream info control; only its link is interactive.
    this.backButtonTarget.style.pointerEvents = "none"
    this.backButtonTarget.style.visibility = "visible"
    this.sourceInfoTarget.style.opacity = "1"
    this.sourceInfoTarget.style.pointerEvents = "auto"
    this.controlsTarget.style.opacity = "1"
    this.controlsTarget.style.pointerEvents = "auto"
    this.scheduleUiHide()
  }

  hideOverlayUi() {
    if (!this.videoTarget.paused && !this.trackMenuOpen()) {
      this.backButtonTarget.style.opacity = "0"
      this.backButtonTarget.style.pointerEvents = "none"
      // Its link keeps pointer events so the bar can pass clicks through, so
      // the faded bar must also leave the click path entirely.
      this.backButtonTarget.style.visibility = "hidden"
      this.sourceInfoTarget.style.opacity = "0"
      this.sourceInfoTarget.style.pointerEvents = "none"
      this.controlsTarget.style.opacity = "0"
      this.controlsTarget.style.pointerEvents = "none"
    }
  }

  scheduleUiHide() {
    this.clearUiHideTimer()
    this.uiHideTimer = setTimeout(() => this.hideOverlayUi(), 4000)
  }

  clearUiHideTimer() {
    if (this.uiHideTimer) {
      clearTimeout(this.uiHideTimer)
      this.uiHideTimer = null
    }
  }

  onMouseMove() {
    this.showOverlayUi()
  }

  toggleSourceInfo() {
    this.sourceDetailsTarget.classList.toggle("hidden")
    if (this.hasSourceToggleTarget) {
      this.sourceToggleTarget.setAttribute("aria-expanded", this.sourceDetailsTarget.classList.contains("hidden") ? "false" : "true")
    }
    this.clearUiHideTimer()
    if (!this.sourceDetailsTarget.classList.contains("hidden")) {
      this.backButtonTarget.style.opacity = "1"
      this.backButtonTarget.style.visibility = "visible"
      this.sourceInfoTarget.style.opacity = "1"
      this.controlsTarget.style.opacity = "1"
    } else {
      this.scheduleUiHide()
    }
  }

  // ── Progress tracking ─────────────────────────────────────────────

  progressReporter() {
    return this.playbackCoordinator().progress
  }



  async saveProgress(completed = false) {
    return this.progressReporter().save(completed)
  }

  saveProgressSync() {
    return this.progressReporter().saveSync()
  }

  progressPayload() {
    return this.progressReporter().payload()
  }

  saveableDurationSeconds() {
    return this.progressReporter().saveableDurationSeconds()
  }
}
