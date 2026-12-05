import assert from "node:assert/strict"
import test from "node:test"

import { createVideoPlayerHarness } from "./support/video_player_harness.mjs"

const { harness, context, VideoPlayerController, timeRanges } = createVideoPlayerHarness()

test("native direct play uses absolute media time while fragment streams add their offset", () => {
  const player = new VideoPlayerController()
  player.videoTarget = { currentTime: 300 }
  player.startSecondsValue = 300
  player.directPlayActive = true
  player.remuxDirectPlay = false

  assert.equal(player.currentPlaybackPosition(), 300)

  player.remuxDirectPlay = true
  assert.equal(player.currentPlaybackPosition(), 600)

  player.directPlayActive = false
  player.remuxDirectPlay = false
  assert.equal(player.currentPlaybackPosition(), 600)
})

test("direct-play errors preserve the absolute playhead when falling back", () => {
  const player = new VideoPlayerController()
  player.videoTarget = {
    currentTime: 360,
    currentSrc: "https://streamvault.test/direct",
    error: { code: 3, message: "decode failed" },
    src: "https://streamvault.test/direct"
  }
  player.startSecondsValue = 300
  player.directPlayActive = true
  player.remuxDirectPlay = false
  player.hlsSessionId = null
  player.element = {
    dataset: { videoPlayerStreamingUrlValue: "/transcode?url=https%3A%2F%2Fexample.test%2Fmovie.mp4&start_seconds=300" }
  }

  let restartPosition
  player.restartPlaybackAt = (position) => { restartPosition = position }
  player.onVideoError({})

  assert.equal(restartPosition, 360)
  assert.equal(player.directPlayActive, false)
})

test("known page duration skips the redundant remote duration probe", async () => {
  const player = new VideoPlayerController()
  let fetchCount = 0
  harness.fetchHandler = async () => {
    fetchCount += 1
    return { json: async () => ({ duration: 8_888 }) }
  }
  player.knownDuration = 8_888

  await player.probeDuration()

  assert.equal(fetchCount, 0)
})

test("bitmap subtitle selection leaves native direct play for the transcode path", () => {
  const player = new VideoPlayerController()
  player.hlsSessionId = null
  player.directPlayActive = true
  player.remuxDirectPlay = false
  player.videoTarget = { currentTime: 300 }
  player.startSecondsValue = 0
  player.element = { dataset: {} }
  player.streamingUrlValue = "/transcode?url=https%3A%2F%2Fexample.test%2Fmovie.mp4"
  player.selectedAudioStream = null
  player.selectedSubtitleStream = "4"
  player.subtitleTracks = [{ index: 4, text_supported: false }]
  player.showSeekingOverlay = () => {}
  player.clearSubtitleCues = () => {}
  player.reloadTextSubtitlesAt = () => {}

  let transcodeUrl
  player.setupMseSource = (url) => { transcodeUrl = url }
  player.restartPlaybackAt(420)

  assert.equal(player.directPlayActive, false)
  assert.match(transcodeUrl, /start_seconds=420/)
  assert.match(transcodeUrl, /subtitle_stream=4/)
})

test("clearing cues cancels stale loads and invalidates the remembered window", () => {
  const player = new VideoPlayerController()
  let aborted = false
  player.subtitleLoadToken = 7
  player.subtitleAbortController = { abort: () => { aborted = true } }
  player.subtitleLoading = true
  player.subtitleWindowStart = 100
  player.subtitleWindowEnd = 115
  player.subtitleCues = [{ start: 101, end: 103, text: "Hello" }]
  player.hasSubtitleOverlayTarget = false

  player.clearSubtitleCues()

  assert.equal(aborted, true)
  assert.equal(player.subtitleLoadToken, 8)
  assert.equal(player.subtitleLoading, false)
  assert.equal(player.subtitleWindowStart, null)
  assert.equal(player.subtitleWindowEnd, null)
  assert.equal(player.subtitleCues.length, 0)
})

test("a backward seek keeps the cues it requested while the old session is still installed", () => {
  const player = new VideoPlayerController()
  // HLS and remux keep the previous offset until the new source is installed,
  // so the playhead still reads 50:00 when the 16:40 window answers.
  player.videoTarget = { currentTime: 0 }
  player.startSecondsValue = 3000
  player.directPlayActive = false
  player.remuxDirectPlay = false
  player.hasSubtitleOverlayTarget = false
  player.subtitleRetryAfter = 0
  player.subtitleCues = []

  player.applySubtitleResponse({
    ok: true, status: 200, text: "WEBVTT\n\n16:40.000 --> 16:42.000\nEarlier scene\n"
  }, 998)
  assert.deepEqual(player.subtitleCues.map((cue) => [cue.start, cue.end, cue.text]), [[1000, 1002, "Earlier scene"]])

  // An empty follow-up window must not prune them against the old playhead either.
  player.applySubtitleResponse({ ok: true, status: 204, text: "" }, 1003)
  assert.equal(player.subtitleCues.length, 1)
})

test("cues well behind both the playhead and the requested window are still pruned", () => {
  const player = new VideoPlayerController()
  player.videoTarget = { currentTime: 20 }
  player.startSecondsValue = 1000
  player.directPlayActive = false
  player.remuxDirectPlay = false
  player.hasSubtitleOverlayTarget = false
  player.subtitleRetryAfter = 0
  player.subtitleCues = [{ start: 1000, end: 1002, text: "Old" }]

  player.applySubtitleResponse({
    ok: true, status: 200, text: "WEBVTT\n\n17:05.000 --> 17:07.000\nCurrent\n"
  }, 1018)

  assert.deepEqual(player.subtitleCues.map((cue) => cue.text), ["Current"])
})

test("a window requested ahead of the playhead does not prune the cue on screen", () => {
  const player = new VideoPlayerController()
  player.videoTarget = { currentTime: 5 }
  player.startSecondsValue = 1000
  player.directPlayActive = false
  player.remuxDirectPlay = false
  player.hasSubtitleOverlayTarget = false
  player.subtitleRetryAfter = 0
  player.subtitleCues = [{ start: 1003, end: 1006, text: "On screen" }]

  player.applySubtitleResponse({
    ok: true, status: 200, text: "WEBVTT\n\n17:05.000 --> 17:07.000\nNext window\n"
  }, 1018)

  assert.deepEqual(player.subtitleCues.map((cue) => cue.text), ["On screen", "Next window"])
})

for (const readyState of [0, 1]) {
  test(`a primed direct source that already failed is loaded again (readyState ${readyState})`, () => {
    const player = new VideoPlayerController()
    const assignments = []
    player.playbackId = "playback-1"
    player.directStreamUrlValue = "/direct_stream?url=movie.mp4"
    player.startSecondsValue = 0
    player.mediaSource = null
    player.fetchController = null
    const directUrl = player.urlWithPlaybackId(player.directStreamUrlValue)
    let src = directUrl
    player.primedDirectPlayUrl = directUrl
    player.videoTarget = {
      autoplay: true, readyState, error: { code: 4, message: "" },
      get src() { return src },
      set src(value) { assignments.push(value); src = value },
      addEventListener: () => {},
      play: () => Promise.resolve()
    }

    player.startDirectPlay()

    // The failure happened before direct play was active, so nothing handled
    // it: only a fresh load can reach the fallback in onVideoError.
    assert.deepEqual(assignments, [directUrl])
    assert.equal(player.directPlayActive, true)
  })
}

test("a healthy primed direct source is kept without a second load", () => {
  const player = new VideoPlayerController()
  const assignments = []
  player.playbackId = "playback-1"
  player.directStreamUrlValue = "/direct_stream?url=movie.mp4"
  player.startSecondsValue = 0
  player.mediaSource = null
  player.fetchController = null
  const directUrl = player.urlWithPlaybackId(player.directStreamUrlValue)
  let src = directUrl
  player.primedDirectPlayUrl = directUrl
  player.videoTarget = {
    autoplay: true, readyState: 1, error: null,
    get src() { return src },
    set src(value) { assignments.push(value); src = value },
    addEventListener: () => {},
    play: () => Promise.resolve()
  }

  player.startDirectPlay()

  assert.deepEqual(assignments, [])
})

test("HLS receives selected audio and bitmap subtitle tracks but not text overlays", () => {
  const player = new VideoPlayerController()
  player.selectedAudioStream = "2"
  player.selectedSubtitleStream = "4"
  player.subtitleTracks = [{ index: 4, text_supported: false }]

  const bitmapParams = new URLSearchParams()
  player.appendSelectedHlsTracks(bitmapParams)
  assert.equal(bitmapParams.get("audio_stream"), "2")
  assert.equal(bitmapParams.get("subtitle_stream"), "4")

  player.selectedSubtitleStream = "3"
  player.subtitleTracks = [{ index: 3, text_supported: true }]
  const textParams = new URLSearchParams()
  player.appendSelectedHlsTracks(textParams)
  assert.equal(textParams.get("audio_stream"), "2")
  assert.equal(textParams.has("subtitle_stream"), false)
})

test("starting HLS clears an installed play prompt before its fetch settles", async () => {
  const player = new VideoPlayerController()
  const calls = []
  let settleFetch
  const previousFetchHandler = harness.fetchHandler
  harness.fetchHandler = async () => {
    calls.push("fetch")
    return new Promise((resolve) => { settleFetch = resolve })
  }
  player.streamingUrlValue = "/transcode?source=protected-source"
  player.cancelRemuxLoad = () => { calls.push("cancel-remux") }
  player.clearPlayPrompt = () => { calls.push("clear-prompt") }

  try {
    const start = player.startHlsPlayback()

    assert.deepEqual(calls, ["cancel-remux", "clear-prompt", "fetch"])

    settleFetch({ ok: false, status: 503 })
    await start
  } finally {
    harness.fetchHandler = previousFetchHandler
  }
})

test("iOS loads track metadata before starting HLS playback", async () => {
  const player = new VideoPlayerController()
  const calls = []
  player.streamingUrlValue = "/transcode?source=protected-source"
  player.isIOS = () => true
  player.loadMediaTracks = async () => { calls.push("tracks") }
  player.startHlsPlayback = () => { calls.push("hls") }

  await player.playbackEngine().ensureSource()

  assert.deepEqual(calls, ["tracks", "hls"])
})

test("macOS Safari uses native HLS when direct play is unavailable", async () => {
  const player = new VideoPlayerController()
  const calls = []
  player.streamingUrlValue = "/transcode?source=protected-source"
  player.mseSupported = true
  player.isIOS = () => false
  player.isSafari = () => true
  player.loadMediaTracks = async () => { calls.push("tracks") }
  player.directPlayEligible = () => false
  player.startHlsPlayback = () => { calls.push("hls") }
  player.startRemuxDirectPlay = () => { calls.push("remux") }
  player.setupMseSource = () => { calls.push("mse") }

  await player.playbackEngine().ensureSource()

  assert.deepEqual(calls, ["tracks", "hls"])
})

test("Safari play prompt retries playback from a user gesture", async () => {
  const player = new VideoPlayerController()
  const listeners = {}
  const attributes = {}
  const classes = new Set()
  const spinner = { style: {} }
  const label = { textContent: "" }
  const sub = { textContent: "" }
  const overlay = {
    classList: {
      add: (...values) => values.forEach((value) => classes.add(value)),
      remove: (...values) => values.forEach((value) => classes.delete(value))
    },
    setAttribute: (name, value) => { attributes[name] = value },
    removeAttribute: (name) => { delete attributes[name] },
    querySelector: (selector) => {
      if (selector === ".animate-spin") return spinner
      if (selector === "span.text-white") return label
      return sub
    },
    addEventListener: (name, callback) => { listeners[name] = callback },
    removeEventListener: (name, callback) => {
      if (listeners[name] === callback) delete listeners[name]
    }
  }
  let playCount = 0
  player.hasStartupOverlayTarget = true
  player.startupOverlayTarget = overlay
  player.videoTarget = {
    play: () => {
      playCount += 1
      return Promise.resolve()
    }
  }
  player.playPromptCleanup = null

  player.showPlayPrompt()

  assert.equal(attributes.role, "button")
  assert.equal(attributes.tabindex, "0")
  assert.equal(label.textContent, "Play")
  assert.equal(spinner.style.display, "none")

  listeners.click({ type: "click", preventDefault() {}, stopPropagation() {} })
  await new Promise((resolve) => setTimeout(resolve, 0))

  assert.equal(playCount, 1)
  assert.equal(attributes.role, "status")
  assert.equal(classes.has("opacity-0"), true)
  assert.equal(attributes["aria-hidden"], "true")
  assert.equal(listeners.click, undefined)
})

test("macOS Safari explains autoplay settings only on the first policy block", async () => {
  const player = new VideoPlayerController()
  const overlayAttributes = {}
  const overlayClasses = new Set()
  const statusClasses = new Set()
  const guidanceClasses = new Set(["hidden"])
  const buttonListeners = {}
  const spinner = { style: {} }
  const label = { textContent: "" }
  const sub = { textContent: "" }
  const storage = new Map()
  const previousStorage = context.window.localStorage
  let focused = false
  let playCount = 0

  const classList = (classes) => ({
    add: (...values) => values.forEach((value) => classes.add(value)),
    remove: (...values) => values.forEach((value) => classes.delete(value))
  })
  const overlay = {
    classList: classList(overlayClasses),
    setAttribute: (name, value) => { overlayAttributes[name] = value },
    removeAttribute: (name) => { delete overlayAttributes[name] },
    querySelector: (selector) => {
      if (selector === ".animate-spin") return spinner
      if (selector === "span.text-white") return label
      return sub
    }
  }
  const playButton = {
    addEventListener: (name, callback) => { buttonListeners[name] = callback },
    removeEventListener: (name, callback) => {
      if (buttonListeners[name] === callback) delete buttonListeners[name]
    },
    focus: () => { focused = true }
  }
  context.window.localStorage = {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value)
  }
  player.isSafari = () => true
  player.isIOS = () => false
  player.hasStartupOverlayTarget = true
  player.startupOverlayTarget = overlay
  player.hasStartupStatusTarget = true
  player.startupStatusTarget = { classList: classList(statusClasses) }
  player.hasAutoplayGuidanceTarget = true
  player.autoplayGuidanceTarget = { classList: classList(guidanceClasses) }
  player.hasAutoplayPlayButtonTarget = true
  player.autoplayPlayButtonTarget = playButton
  player.videoTarget = {
    play: () => {
      playCount += 1
      return Promise.resolve()
    }
  }
  player.playPromptCleanup = null

  try {
    player.handleAutoplayFailure({ name: "NotAllowedError" })

    assert.equal(overlayAttributes.role, "dialog")
    assert.equal(overlayAttributes["aria-modal"], "true")
    assert.equal(statusClasses.has("hidden"), true)
    assert.equal(guidanceClasses.has("hidden"), false)
    assert.equal(focused, true)
    assert.equal(storage.get("streamvault:safari-autoplay-guidance-seen"), "1")
    assert.equal(player.shouldShowSafariAutoplayGuidance(), false)

    buttonListeners.click({ type: "click", preventDefault() {}, stopPropagation() {} })
    await new Promise((resolve) => setTimeout(resolve, 0))

    assert.equal(playCount, 1)
    assert.equal(overlayAttributes.role, "status")
    assert.equal(overlayClasses.has("opacity-0"), true)
    assert.equal(overlayAttributes["aria-hidden"], "true")
    assert.equal(guidanceClasses.has("hidden"), true)
    assert.equal(buttonListeners.click, undefined)
  } finally {
    context.window.localStorage = previousStorage
  }
})

test("direct-play hint primes the native MP4 while track validation is pending", async () => {
  const player = new VideoPlayerController()
  const calls = []
  let finishTracks
  player.streamingUrlValue = "/transcode?source=protected-source"
  player.directPlayHintValue = true
  player.mseSupported = true
  player.isIOS = () => false
  player.loadMediaTracks = () => {
    calls.push("tracks")
    return new Promise((resolve) => { finishTracks = resolve })
  }
  player.primeDirectPlay = () => { calls.push("prime") }
  player.directPlayEligible = () => true
  player.startDirectPlay = () => { calls.push("direct") }

  const sourcePromise = player.playbackEngine().ensureSource()
  assert.deepEqual(calls, ["tracks", "prime"])

  finishTracks()
  await sourcePromise
  assert.deepEqual(calls, ["tracks", "prime", "direct"])
})

test("native direct-play priming starts resource selection without forcing load", () => {
  const player = new VideoPlayerController()
  let loadCount = 0
  player.playbackId = "playback-1"
  player.directStreamUrlValue = "/direct_stream?url=https%3A%2F%2Fexample.test%2Fmovie.mp4"
  player.selectedAudioStream = null
  player.selectedSubtitleStream = null
  player.videoTarget = {
    autoplay: true,
    preload: "none",
    src: "",
    load: () => { loadCount += 1 }
  }

  player.primeDirectPlay()

  assert.equal(player.videoTarget.autoplay, false)
  assert.equal(player.videoTarget.preload, "auto")
  assert.match(player.videoTarget.src, /playback_id=playback-1/)
  assert.equal(loadCount, 0)
})

test("native direct play assigns its source without restarting it with load", () => {
  const player = new VideoPlayerController()
  let loadCount = 0
  let playCount = 0
  player.playbackId = "playback-1"
  player.directStreamUrlValue = "/direct_stream?url=https%3A%2F%2Fexample.test%2Fmovie.mp4"
  player.startSecondsValue = 0
  player.mediaSource = null
  player.fetchController = null
  player.videoTarget = {
    autoplay: true,
    readyState: 0,
    src: "",
    addEventListener: () => {},
    load: () => { loadCount += 1 },
    play: () => { playCount += 1; return Promise.resolve() }
  }

  player.startDirectPlay()

  assert.match(player.videoTarget.src, /playback_id=playback-1/)
  assert.equal(loadCount, 0)
  assert.equal(playCount, 1)
})

test("native direct play exposes Safari autoplay rejection as a user play prompt", async () => {
  const player = new VideoPlayerController()
  const autoplayError = { name: "NotAllowedError" }
  let handledError
  player.playbackId = "playback-1"
  player.directStreamUrlValue = "/direct_stream?url=https%3A%2F%2Fexample.test%2Fmovie.mp4"
  player.startSecondsValue = 0
  player.mediaSource = null
  player.fetchController = null
  player.videoTarget = {
    autoplay: true,
    readyState: 0,
    src: "",
    addEventListener: () => {},
    play: () => Promise.reject(autoplayError)
  }
  player.handleAutoplayFailure = (error) => { handledError = error }

  player.startDirectPlay()
  await new Promise((resolve) => setTimeout(resolve, 0))

  assert.equal(handledError, autoplayError)
})

test("MSE fallback creates a High Profile Level 4.0 AVC SourceBuffer", () => {
  const player = new VideoPlayerController()
  let mediaSource
  let sourceBufferMime
  let fetchedUrl
  const sourceBuffer = {
    mode: null,
    addEventListener: () => {}
  }
  const OriginalMediaSource = context.MediaSource
  const originalCreateObjectUrl = context.URL.createObjectURL
  context.MediaSource = class {
    constructor() {
      mediaSource = this
      this.readyState = "closed"
    }

    addEventListener(name, callback) {
      this[name] = callback
    }

    addSourceBuffer(mime) {
      sourceBufferMime = mime
      return sourceBuffer
    }
  }
  context.URL.createObjectURL = () => "blob:streamvault-mse"

  try {
    player.fetchController = null
    player.videoTarget = { src: "" }
    player.mseSupported = true
    player.clearSystemRebufferGate = () => {}
    player.clearStallWatchdog = () => {}
    player.startStreamingFetch = (url) => { fetchedUrl = url }

    player.setupMseSource("/transcode?start_seconds=125")
    mediaSource.sourceopen()

    assert.equal(sourceBufferMime, 'video/mp4; codecs="avc1.640028,mp4a.40.2"')
    assert.equal(sourceBuffer.mode, "segments")
    assert.equal(fetchedUrl, "/transcode?start_seconds=125")
  } finally {
    context.MediaSource = OriginalMediaSource
    context.URL.createObjectURL = originalCreateObjectUrl
  }
})

test("HEVC MP4 direct play is selected only when the browser supports HEVC", () => {
  const player = new VideoPlayerController()
  player.directStreamUrlValue = "/direct_stream?url=movie.mp4"
  player.streamRecoveryAttempts = 0
  player.selectedAudioStream = null
  player.tracksData = { direct_playable: true, video_codec: "hevc" }
  player.burnedSubtitleSelected = () => false
  player.browserCanPlayCodec = () => false

  assert.equal(player.directPlayEligible(), false)

  player.browserCanPlayCodec = () => true
  assert.equal(player.directPlayEligible(), true)
})

test("Safari direct-plays HEVC only when the MP4 sample entry is hvc1", () => {
  const player = new VideoPlayerController()
  player.directStreamUrlValue = "/direct_stream?url=movie.mp4"
  player.streamRecoveryAttempts = 0
  player.selectedAudioStream = null
  player.burnedSubtitleSelected = () => false
  player.browserCanPlayCodec = () => true
  player.isSafari = () => true
  player.tracksData = { direct_playable: true, video_codec: "hevc", video_codec_tag: "hev1" }

  assert.equal(player.directPlayEligible(), false)

  player.tracksData.video_codec_tag = "hvc1"
  assert.equal(player.directPlayEligible(), true)
})

test("UHD HEVC skips native remux while 1080p HEVC keeps the fast path", () => {
  const player = new VideoPlayerController()
  player.streamRecoveryAttempts = 0
  player.burnedSubtitleSelected = () => false
  player.browserCanPlayCodec = () => true
  player.tracksData = {
    remux_direct_playable: true,
    video_codec: "hevc",
    video_width: 3840,
    video_height: 2160,
    video_pix_fmt: "yuv420p10le"
  }

  assert.equal(player.remuxDirectEligible(), false)

  player.tracksData.video_width = 1920
  player.tracksData.video_height = 1080
  assert.equal(player.remuxDirectEligible(), true)

  player.isSafari = () => true
  assert.equal(player.remuxDirectEligible(), false)
})

test("native direct network failure falls back to remux before video transcoding", () => {
  const player = new VideoPlayerController()
  let remuxStarts = 0
  player.videoTarget = {
    error: { code: 2, message: "network failed" },
    src: "/direct_stream",
    currentSrc: "/direct_stream",
    currentTime: 120.9,
    readyState: 2,
    networkState: 3
  }
  player.directPlayActive = true
  player.remuxDirectPlay = false
  player.startSecondsValue = 60
  player.streamRecoveryAttempts = 0
  player.tracksData = { remux_direct_playable: true, video_codec: "hevc" }
  player.element = { dataset: {} }
  player.isHls = () => false
  player.burnedSubtitleSelected = () => false
  player.browserCanPlayCodec = () => true
  player.showBufferingOverlay = () => {}
  player.startRemuxDirectPlay = () => { remuxStarts += 1 }

  player.onVideoError({})

  assert.equal(remuxStarts, 1)
  assert.equal(player.startSecondsValue, 120)
  assert.equal(player.element.dataset.videoPlayerStartSecondsValue, "120")
})

test("Safari native playback errors fall back to HLS at the same position", () => {
  const player = new VideoPlayerController()
  let hlsStarts = 0
  let transcodeTarget
  player.videoTarget = {
    error: { code: 4, message: "" },
    src: "/transcode?remux=1",
    currentSrc: "/transcode?remux=1",
    readyState: 0,
    networkState: 3
  }
  player.directPlayActive = true
  player.remuxDirectPlay = true
  player.element = { dataset: {} }
  player.currentPlaybackPosition = () => 120.9
  player.isHls = () => false
  player.isSafari = () => true
  player.showBufferingOverlay = () => {}
  player.startHlsPlayback = () => { hlsStarts += 1 }
  player.restartPlaybackAt = (target) => { transcodeTarget = target }

  player.onVideoError({})

  assert.equal(hlsStarts, 1)
  assert.equal(transcodeTarget, undefined)
  assert.equal(player.startSecondsValue, 120)
  assert.equal(player.element.dataset.videoPlayerStartSecondsValue, "120")
})

test("native HEVC decode and unsupported-source errors bypass copy remux", () => {
  for (const code of [3, 4]) {
    const player = new VideoPlayerController()
    let remuxStarts = 0
    let transcodeTarget
    player.videoTarget = {
      error: { code, message: "cannot decode" },
      src: "/direct_stream",
      currentSrc: "/direct_stream",
      currentTime: 120.9,
      readyState: 2,
      networkState: 3
    }
    player.directPlayActive = true
    player.remuxDirectPlay = false
    player.startSecondsValue = 60
    player.streamRecoveryAttempts = 0
    player.tracksData = { remux_direct_playable: true, video_codec: "hevc" }
    player.element = {
      dataset: { videoPlayerStreamingUrlValue: "/transcode?url=movie.mp4" }
    }
    player.isHls = () => false
    player.burnedSubtitleSelected = () => false
    player.browserCanPlayCodec = () => true
    player.startRemuxDirectPlay = () => { remuxStarts += 1 }
    player.restartPlaybackAt = (target) => { transcodeTarget = target }

    player.onVideoError({})

    assert.equal(remuxStarts, 0)
    assert.equal(transcodeTarget, 120)
    assert.equal(player.directPlayActive, false)
    assert.equal(player.remuxDirectPlay, false)
  }
})


test("auto quality downgrade moves direct playback onto the transcode path", () => {
  const player = new VideoPlayerController()
  player.quality = "auto"
  player.autoQuality = true
  player.autoQualityStalls = 1
  player.directPlayActive = true
  player.remuxDirectPlay = true
  player.videoTarget = { currentTime: 300, readyState: 3 }
  player.startSecondsValue = 1200
  player.syncQualitySelect = () => {}
  player.reportStall = () => {}

  player.maybeDowngradeAutoQuality()

  assert.equal(player.quality, "720p")
  // The rung only applies on the transcode path, so a direct/remux reconnect
  // must not be allowed to load the unlimited source.
  assert.equal(player.directPlayActive, false)
  assert.equal(player.remuxDirectPlay, false)
  // Remux time is already session-relative, so its offset stays.
  assert.equal(player.startSecondsValue, 1200)
  assert.equal(player.currentPlaybackPosition(), 1500)
})

function nativeDirectPlayer({ currentTime = 1500, startSeconds = 1200, readyState = 3 } = {}) {
  const player = new VideoPlayerController()
  const listeners = new Map()
  const transcodeUrls = []
  player.videoTarget = {
    currentTime, readyState, networkState: 2, paused: false, ended: false, seeking: false,
    src: "https://streamvault.test/direct_stream?url=movie.mp4",
    currentSrc: "https://streamvault.test/direct_stream?url=movie.mp4",
    error: null,
    buffered: timeRanges([]),
    pause() {},
    load() { this.currentTime = 0; this.readyState = 0 },
    addEventListener(name, callback) { listeners.set(name, [ ...(listeners.get(name) || []), callback ]) },
    removeEventListener() {}
  }
  Object.assign(player, {
    playbackId: "playback-1",
    startSecondsValue: startSeconds,
    directPlayActive: true,
    remuxDirectPlay: false,
    hlsSessionId: null,
    playbackStarted: true,
    userPaused: false,
    streamRecoveryActive: false,
    streamRecoveryAttempts: 0,
    quality: "auto",
    autoQuality: true,
    autoQualityStalls: 0,
    selectedAudioStream: null,
    selectedSubtitleStream: null,
    subtitleTracks: [],
    directStreamUrlValue: "/direct_stream?url=movie.mp4",
    streamingUrlValue: "/transcode?source=token&start_seconds=1200",
    element: { dataset: {
      videoPlayerStartSecondsValue: String(startSeconds),
      videoPlayerStreamingUrlValue: "/transcode?source=token&start_seconds=1200"
    } },
    reportStall() {},
    showSeekingOverlay() {},
    showBufferingOverlay() {},
    clearSubtitleCues() {},
    reloadTextSubtitlesAt() {},
    clearStallWatchdog() {},
    stopProgressWatchdog() {},
    startStallWatchdog() {},
    setupMseSource(url) { transcodeUrls.push(url) }
  })
  return {
    player, transcodeUrls,
    emit(name) {
      const callbacks = listeners.get(name) || []
      listeners.delete(name)
      callbacks.forEach((callback) => callback())
    }
  }
}

test("a manual quality change on native direct play restarts at the same position", () => {
  const { player, transcodeUrls } = nativeDirectPlayer()

  player.changeQuality({ target: { value: "720p" } })

  // currentTime is already absolute on native direct play: the resume offset
  // must not be added a second time when the flags flip.
  assert.equal(player.directPlayActive, false)
  assert.equal(player.startSecondsValue, 1500)
  assert.equal(player.element.dataset.videoPlayerStartSecondsValue, "1500")
  assert.equal(transcodeUrls.length, 1)
  assert.match(transcodeUrls[0], /start_seconds=1500(&|$)/)
  assert.match(transcodeUrls[0], /quality=720p/)
})

test("an automatic quality step-down on native direct play reconnects at the same position", async () => {
  const { player, transcodeUrls } = nativeDirectPlayer()
  // The second stall of the session is the one that steps down.
  player.autoQualityStalls = 1

  player.handleStreamStall("stall")
  await Promise.resolve()

  assert.equal(player.quality, "720p")
  assert.equal(player.directPlayActive, false)
  assert.equal(player.startSecondsValue, 1500)
  assert.equal(transcodeUrls.length, 1)
  assert.match(transcodeUrls[0], /start_seconds=1500(&|$)/)
  assert.match(transcodeUrls[0], /quality=720p/)
})

test("leaving native direct play keeps the playback position stable for later readers", () => {
  const { player } = nativeDirectPlayer()

  assert.equal(player.leaveDirectPlay(), 1500)
  assert.equal(player.directPlayActive, false)
  assert.equal(player.remuxDirectPlay, false)
  assert.equal(player.currentPlaybackPosition(), 1500)
})

for (const fallback of [ "transcode", "remux", "hls" ]) {
  test(`a native source that fails before metadata falls back to ${fallback} at the known start position`, () => {
    // A reconnect reloaded the source at 1:10:00, and the reload failed: the
    // element is back at currentTime 0 with no metadata.
    const { player, transcodeUrls } = nativeDirectPlayer({ currentTime: 4200, startSeconds: 1200 })
    let remuxStarts = 0
    let hlsStarts = 0
    player.reconnectDirectPlay()
    assert.equal(player.videoTarget.currentTime, 0)
    assert.equal(player.videoTarget.readyState, 0)
    player.videoTarget.error = { code: fallback === "remux" ? 2 : 4, message: "" }
    player.isSafari = () => fallback === "hls"
    player.remuxDirectEligible = () => fallback === "remux"
    player.startRemuxDirectPlay = () => { remuxStarts += 1 }
    player.startHlsPlayback = () => { hlsStarts += 1 }

    player.onVideoError({})

    assert.equal(player.startSecondsValue, 4200)
    assert.equal(player.element.dataset.videoPlayerStartSecondsValue, "4200")
    assert.equal(remuxStarts, fallback === "remux" ? 1 : 0)
    assert.equal(hlsStarts, fallback === "hls" ? 1 : 0)
    if (fallback === "transcode") {
      assert.equal(transcodeUrls.length, 1)
      assert.match(transcodeUrls[0], /start_seconds=4200(&|$)/)
    } else {
      assert.deepEqual(transcodeUrls, [])
    }
  })
}

test("a resumed native source that cannot be opened falls back at the resume point", () => {
  const { player, transcodeUrls } = nativeDirectPlayer({ currentTime: 0, startSeconds: 1200, readyState: 0 })
  player.videoTarget.error = { code: 4, message: "" }

  player.onVideoError({})

  assert.match(transcodeUrls[0], /start_seconds=1200(&|$)/)
  assert.equal(player.startSecondsValue, 1200)
})

test("a native reconnect listener does not seek a replacement source", () => {
  const { player, emit } = nativeDirectPlayer({ currentTime: 4200, startSeconds: 0 })
  let plays = 0
  player.requestPlayback = async () => { plays += 1; return true }
  player.reconnectDirectPlay()

  // The reload failed and playback moved to the transcode path, whose
  // timeline is session-relative: 4200 would be far past its end.
  player.directPlayActive = false
  emit("loadedmetadata")

  assert.equal(player.videoTarget.currentTime, 0)
  emit("seeked")
  assert.equal(plays, 0)
})

test("a superseded native reconnect listener leaves the seek to the newer reload", () => {
  const { player, emit } = nativeDirectPlayer({ currentTime: 100, startSeconds: 0 })
  let plays = 0
  player.requestPlayback = async () => { plays += 1; return true }
  player.reconnectDirectPlay()
  player.videoTarget.currentTime = 250
  player.videoTarget.readyState = 3
  player.reconnectDirectPlay()

  emit("loadedmetadata")
  emit("seeked")

  assert.equal(player.videoTarget.currentTime, 250)
  assert.equal(plays, 1)
})

test("a native resume listener does not seek a replacement source", () => {
  const { player, emit } = nativeDirectPlayer({ currentTime: 0, startSeconds: 1200, readyState: 0 })
  player.mediaSource = null
  player.fetchController = null
  player.primedDirectPlayUrl = null
  player.requestPlayback = async () => true
  player.startDirectPlay()

  player.directPlayActive = false
  emit("loadedmetadata")

  assert.equal(player.videoTarget.currentTime, 0)
})

test("a native resume listener still seeks its own source to the resume point", () => {
  const { player, emit } = nativeDirectPlayer({ currentTime: 0, startSeconds: 1200, readyState: 0 })
  player.mediaSource = null
  player.fetchController = null
  player.primedDirectPlayUrl = null
  player.requestPlayback = async () => true
  player.startDirectPlay()

  emit("loadedmetadata")

  assert.equal(player.videoTarget.currentTime, 1200)
})
