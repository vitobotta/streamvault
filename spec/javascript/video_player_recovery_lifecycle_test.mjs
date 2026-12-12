import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import vm from "node:vm"
import { createVideoPlayerHarness } from "./support/video_player_harness.mjs"

function fixture(t, path = "hls") {
  const { context, VideoPlayerController, timeRanges } = createVideoPlayerHarness()
  const timers = new Map()
  const listeners = new Map()
  const events = []
  let now = 100_000
  let timerId = 0
  context.Date = class extends Date { static now() { return now } }
  context.setTimeout = (callback, delay) => {
    const id = ++timerId
    timers.set(id, { callback, due: now + delay })
    return id
  }
  context.clearTimeout = (id) => timers.delete(id)
  context.console = { warn() {}, info() {}, error() {}, log() {} }
  // Imported services normally use the host clock. Load these real services
  // into the controller VM so every watchdog/seek timer uses this fixture clock.
  const loadService = (filename, name) => {
    const source = readFileSync(new URL(`../../app/javascript/player/${filename}`, import.meta.url), "utf8")
      .replace(`export class ${name}`, `class ${name}`)
    return vm.runInContext(`(() => { ${source}\nreturn ${name} })()`, context)
  }
  const HlsSessionClient = loadService("hls_session_client.js", "HlsSessionClient")
  const MseBufferManager = loadService("mse_buffer_manager.js", "MseBufferManager")
  const PlaybackRecoveryMonitor = loadService("playback_recovery_monitor.js", "PlaybackRecoveryMonitor")
  const player = new VideoPlayerController()
  const overlayClasses = new Set(["hidden"])
  const overlayClicks = new Set()
  const overlay = {
    classes: overlayClasses, clicks: overlayClicks,
    classList: {
      add: (...names) => names.forEach((name) => overlayClasses.add(name)),
      remove: (...names) => names.forEach((name) => overlayClasses.delete(name)),
      contains: (name) => overlayClasses.has(name)
    },
    addEventListener(name, callback) { if (name === "click") overlayClicks.add(callback) },
    removeEventListener(name, callback) { if (name === "click") overlayClicks.delete(callback) },
    tap() { [...overlayClicks].forEach((callback) => callback()) }
  }
  const overlayMessage = { textContent: "" }
  const video = {
    src: "/hls/old/playlist", get currentSrc() { return this.src },
    currentTime: 10, paused: false, ended: false, seeking: false, readyState: 3,
    autoplay: false, muted: false, buffered: timeRanges([[0, 10.25]]),
    pause() { this.paused = true },
    play() { events.push("raw-play"); this.paused = false; return Promise.resolve() },
    load() { events.push("load"); this.currentTime = 0 },
    addEventListener(name, callback, options = {}) {
      if (!listeners.has(name)) listeners.set(name, new Map())
      listeners.get(name).set(callback, options)
    },
    removeEventListener(name, callback) { listeners.get(name)?.delete(callback) }
  }
  Object.assign(player, {
    videoTarget: video, hasVideoTarget: true,
    element: { dataset: { videoPlayerStartSecondsValue: "300" } },
    startSecondsValue: 300, playbackStarted: true,
    playbackObservation: { source: video.src, position: video.currentTime },
    hlsSessionId: path === "hls" ? "old" : null,
    directPlayActive: false, remuxDirectPlay: false,
    isSeeking: false, userPaused: false, navigatingAway: false,
    isStalled: false, systemRebufferPaused: false, subtitlePlaybackHoldToken: null,
    streamRecoveryActive: false, streamRecoveryAttempts: 0,
    pendingSeekSeconds: null, playPromptCleanup: null,
    hasStartupOverlayTarget: false,
    seekingOverlayTarget: overlay,
    hasSeekingOverlayMessageTarget: true, seekingOverlayMessageTarget: overlayMessage,
    cancelRemuxLoad() {}, clearSubtitleCues() {}, reloadTextSubtitlesAt() {},
    sourceToken: () => "test-owned-source",
    stopHlsSession: async () => { player.hlsSessionId = null },
    waitForPlaylist: async () => true,
    requestPlayback: async () => {
      events.push("request-playback")
      video.paused = false
      return true
    }
  })
  const client = new HlsSessionClient(player, {
    fetcher: async () => { throw new Error("Unexpected network request") },
    documentRoot: null
  })
  const manager = new MseBufferManager(player)
  const monitor = new PlaybackRecoveryMonitor(player)
  player.hlsSessionClient = () => client
  player.mseBufferManager = () => manager
  player.recoveryMonitor = () => monitor
  client.startSession = async () => ({ session_id: "new", playlist_url: "/hls/new/playlist" })
  t.after(() => {
    // No fake callback or listener survives into another test.
    player.clearStallWatchdog()
    player.stopProgressWatchdog()
    timers.clear()
    listeners.clear()
  })
  return {
    player, video, client, events, timers, listeners, timeRanges, overlay, overlayMessage,
    now: () => now,
    advance(ms) {
      const end = now + ms
      while (true) {
        const next = [...timers].filter(([, timer]) => timer.due <= end)
          .sort((a, b) => a[1].due - b[1].due || a[0] - b[0])[0]
        if (!next) break
        const [id, timer] = next
        now = timer.due
        timers.delete(id)
        timer.callback()
      }
      now = end
    },
    emit(name) {
      for (const [callback, options] of [...(listeners.get(name) || [])]) {
        if (options.once) listeners.get(name).delete(callback)
        callback()
      }
    }
  }
}

function deferred() {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}

function flushMicrotasks() {
  return new Promise((resolve) => setImmediate(resolve))
}

test("HLS initial startup requests playback through the common policy", async (t) => {
  const { player, video, client, events } = fixture(t)
  await client.start()
  assert.equal(player.hlsSessionId, "new")
  assert.equal(video.src, "/hls/new/playlist")
  assert.deepEqual(events, ["load", "request-playback"])
})

test("HLS disables implicit autoplay before installing its initial source", async (t) => {
  const { video, client } = fixture(t)
  let src = video.src
  const autoplayAtInstall = []
  video.autoplay = true
  Object.defineProperty(video, "src", {
    get: () => src,
    set: (value) => { autoplayAtInstall.push(video.autoplay); src = value }
  })
  await client.start()
  assert.deepEqual(autoplayAtInstall, [false])
})

test("HLS restart requests playback through the common policy", async (t) => {
  const { player, video, client, events } = fixture(t)
  player.isSeeking = true
  await client.restart(310)
  assert.equal(video.src, "/hls/new/playlist")
  assert.deepEqual(events, ["load", "request-playback"])
})

test("repeated HLS recovery preserves absolute progress and subtitle positions", async (t) => {
  const { player, video, client, emit, listeners } = fixture(t)
  const starts = []
  const subtitlePositions = []
  const installs = []
  let src = video.src
  Object.defineProperty(video, "src", {
    get: () => src,
    set: (value) => {
      installs.push([player.startSecondsValue, player.element.dataset.videoPlayerStartSecondsValue, player.playbackObservation])
      src = value
    }
  })
  player.reloadTextSubtitlesAt = (position) => subtitlePositions.push(position)
  client.startSession = async (source, startSeconds) => {
    assert.equal(source, "test-owned-source")
    starts.push(startSeconds)
    return { session_id: `session-${starts.length}`, playlist_url: `/hls/session-${starts.length}/playlist` }
  }
  player.isSeeking = true
  await client.restart(player.currentPlaybackPosition())
  assert.equal(player.startSecondsValue, 310)
  assert.equal(player.currentPlaybackPosition(), 310)
  assert.equal(player.element.dataset.videoPlayerStartSecondsValue, "310")
  assert.equal(player.playbackObservation, null)
  emit("playing")
  assert.equal(player.isSeeking, false)
  assert.equal(listeners.get("playing").size, 0)

  video.currentTime = 20
  player.playbackObservation = { source: video.src, position: video.currentTime }
  player.isSeeking = true
  await client.restart(player.currentPlaybackPosition())
  assert.equal(player.currentPlaybackPosition(), 330)
  emit("playing")
  assert.deepEqual(starts, [310, 330])
  assert.deepEqual(subtitlePositions, [310, 330])
  assert.deepEqual(installs, [[310, "310", null], [330, "330", null]])
})

test("an HLS seek that copies from an earlier keyframe uses that keyframe as the timeline start", async (t) => {
  const { player, video, client } = fixture(t)
  client.startSession = async () => ({ session_id: "copied", playlist_url: "/hls/copied/playlist", start_seconds: 596.5 })
  player.isSeeking = true

  await client.restart(600)

  assert.equal(player.startSecondsValue, 596.5)
  assert.equal(player.element.dataset.videoPlayerStartSecondsValue, "596.5")
  assert.equal(video.currentTime, 0)
  assert.equal(player.currentPlaybackPosition(), 596.5)
})

test("an HLS resume that copies from an earlier keyframe starts the timeline there", async (t) => {
  const { player, client } = fixture(t)
  client.startSession = async () => ({ session_id: "copied", playlist_url: "/hls/copied/playlist", start_seconds: 297.25 })

  await client.start()

  assert.equal(player.startSecondsValue, 297.25)
  assert.equal(player.element.dataset.videoPlayerStartSecondsValue, "297.25")
})

test("an HLS start ignores a reported start it cannot trust", async (t) => {
  for (const reported of [ undefined, null, "soon", -1, 900 ]) {
    const { player, client } = fixture(t)
    client.startSession = async () => ({ session_id: "s", playlist_url: "/hls/s/playlist", start_seconds: reported })
    player.isSeeking = true

    await client.restart(600)

    assert.equal(player.startSecondsValue, 600, String(reported))
    assert.equal(player.element.dataset.videoPlayerStartSecondsValue, "600", String(reported))
  }
})

for (const ready of [true, false]) {
  test(`HLS pending playlist retains the installed timeline; ready=${ready}`, async (t) => {
    const { player, video, client, events } = fixture(t)
    const playlist = deferred()
    const polling = deferred()
    const oldObservation = player.playbackObservation
    player.isSeeking = true
    player.waitForPlaylist = () => { polling.resolve(); return playlist.promise }
    const restart = client.restart(900)
    await polling.promise
    assert.equal(player.startSecondsValue, 300)
    assert.equal(player.element.dataset.videoPlayerStartSecondsValue, "300")
    assert.equal(player.currentPlaybackPosition(), 310)
    assert.equal(player.playbackObservation, oldObservation)
    assert.equal(video.src, "/hls/old/playlist")
    assert.deepEqual(events, [])
    playlist.resolve(ready)
    await restart
    assert.equal(player.startSecondsValue, ready ? 900 : 300)
    assert.equal(player.currentPlaybackPosition(), ready ? 900 : 310)
    assert.equal(player.element.dataset.videoPlayerStartSecondsValue, ready ? "900" : "300")
    assert.equal(player.playbackObservation, ready ? null : oldObservation)
    assert.equal(video.src, ready ? "/hls/new/playlist" : "/hls/old/playlist")
    if (!ready) {
      assert.equal(player.isSeeking, false)
      assert.deepEqual(events, [])
    }
  })
}

for (const failure of ["no source", "start rejected", "start threw"]) {
  test(`HLS restart leaves the old timeline intact when ${failure}`, async (t) => {
    const { player, video, client, events, timers } = fixture(t)
    const observation = player.playbackObservation
    player.isSeeking = true
    if (failure === "no source") player.sourceToken = () => null
    if (failure === "start rejected") client.startSession = async () => null
    if (failure === "start threw") client.startSession = async () => { throw new Error("Fixture failure") }
    await client.restart(900)
    assert.equal(player.startSecondsValue, 300)
    assert.equal(player.element.dataset.videoPlayerStartSecondsValue, "300")
    assert.equal(player.playbackObservation, observation)
    assert.equal(player.currentPlaybackPosition(), 310)
    assert.equal(video.src, "/hls/old/playlist")
    assert.equal(player.isSeeking, false)
    assert.deepEqual(events, [])
    assert.equal(timers.size, 0)
  })
}

test("HLS restart seek timeout uses the fixture clock", async (t) => {
  const { player, client, timers, advance } = fixture(t)
  player.isSeeking = true
  await client.restart(310)
  assert.equal(player.isSeeking, true)
  assert.equal(timers.size, 1)
  advance(29_999)
  assert.equal(player.isSeeking, true)
  advance(1)
  assert.equal(player.isSeeking, false)
  assert.equal(timers.size, 0)
})

test("a later HLS seek is not released by the previous seek's fallback timer", async (t) => {
  const { player, client, timers, advance, emit } = fixture(t)
  player.isSeeking = true
  await client.restart(310)
  emit("playing")
  assert.equal(player.isSeeking, false)
  assert.equal(timers.size, 0)

  advance(25_000)
  player.isSeeking = true
  await client.restart(320)
  advance(6_000)
  assert.equal(player.isSeeking, true)
  advance(24_000)
  assert.equal(player.isSeeking, false)
})

test("restarting or stopping the HLS session clears the pending seek timer", async (t) => {
  const { player, client, timers } = fixture(t)
  player.isSeeking = true
  await client.restart(310)
  await client.restart(320)
  assert.equal(timers.size, 1)
  await client.stop()
  assert.equal(timers.size, 0)
})

test("playlist polling stops as soon as the session answers 404", async (t) => {
  const { player, client } = fixture(t)
  let requests = 0
  let answer = "pending"
  client.fetcher = async () => { requests += 1; return { status: 404 } }
  player.hlsSessionId = "gone"
  client.waitForPlaylist("/hls/gone/playlist").then((ready) => { answer = ready })
  await flushMicrotasks()
  assert.equal(answer, false)
  assert.equal(requests, 1)
})

test("playlist polling stops when the session is no longer current", async (t) => {
  const { player, client, advance } = fixture(t)
  let requests = 0
  let answer = "pending"
  client.fetcher = async () => { requests += 1; return { status: 200, text: async () => "#EXTM3U" } }
  player.hlsSessionId = "first"
  client.waitForPlaylist("/hls/first/playlist").then((ready) => { answer = ready })
  await flushMicrotasks()
  player.hlsSessionId = "second"
  advance(200)
  await flushMicrotasks()
  assert.equal(answer, false)
  assert.equal(requests, 1)
})

test("playlist polling still waits for a current session to produce segments", async (t) => {
  const { player, client, advance } = fixture(t)
  const bodies = [ "#EXTM3U", "#EXTM3U\n#EXTINF:6,\na.ts\n#EXTINF:6,\nb.ts" ]
  client.fetcher = async () => ({ status: 200, text: async () => bodies.shift() })
  player.hlsSessionId = "first"
  const ready = client.waitForPlaylist("/hls/first/playlist")
  await flushMicrotasks()
  advance(200)
  assert.equal(await ready, true)
})

for (const failure of ["start rejected", "start threw"]) {
  test(`a first HLS load reports the failure when ${failure}`, async (t) => {
    const { player, video, client, events } = fixture(t)
    const label = { textContent: "Starting playback" }
    const detail = { textContent: "Preparing stream..." }
    player.hlsSessionId = null
    player.hasStartupOverlayTarget = true
    player.startupOverlayTarget = { querySelector: (selector) => selector === "span.text-white" ? label : detail }
    client.startSession = failure === "start rejected"
      ? async () => null
      : async () => { throw new Error("Fixture failure") }
    await client.start()
    assert.equal(label.textContent, "Stream failed to start")
    assert.equal(detail.textContent, "Try going back and selecting another stream")
    assert.equal(video.src, "/hls/old/playlist")
    assert.deepEqual(events, [])
  })
}

test("an HLS load superseded while polling reports no failure", async (t) => {
  const { player, client } = fixture(t)
  const label = { textContent: "Starting playback" }
  player.hasStartupOverlayTarget = true
  player.startupOverlayTarget = { querySelector: () => label }
  player.waitForPlaylist = async () => { player.hlsSessionId = "newer"; return false }
  await client.start()
  assert.equal(label.textContent, "Starting playback")
})

for (const failure of ["no source", "start rejected", "start threw", "playlist failed"]) {
  test(`a failed HLS restart offers a retry when ${failure}`, async (t) => {
    const { player, video, client, overlay, overlayMessage } = fixture(t)
    const starts = []
    const workingToken = player.sourceToken
    player.isSeeking = true
    overlay.classes.add("pointer-events-none")
    if (failure === "no source") player.sourceToken = () => null
    if (failure === "start rejected") client.startSession = async () => null
    if (failure === "start threw") client.startSession = async () => { throw new Error("Fixture failure") }
    if (failure === "playlist failed") player.waitForPlaylist = async () => false
    await client.restart(900)

    assert.equal(player.isSeeking, false)
    assert.equal(overlayMessage.textContent, "Stream error. Tap to retry.")
    assert.equal(overlay.classes.has("hidden"), false)
    assert.equal(overlay.classes.has("pointer-events-none"), false)
    assert.equal(overlay.clicks.size, 1)

    player.sourceToken = workingToken
    player.waitForPlaylist = async () => true
    client.startSession = async (_source, seconds) => {
      starts.push(seconds)
      return { session_id: "retry", playlist_url: "/hls/retry/playlist" }
    }
    overlay.tap()
    await flushMicrotasks()

    assert.deepEqual(starts, [900])
    assert.equal(overlay.clicks.size, 0)
    assert.equal(player.isSeeking, true)
    assert.equal(overlayMessage.textContent, "Seeking...")
    assert.equal(player.hlsSessionId, "retry")
    assert.equal(video.src, "/hls/retry/playlist")
    assert.equal(player.startSecondsValue, 900)
  })
}

test("a failed HLS restart retries at the seek queued behind it", async (t) => {
  const { player, client, overlay } = fixture(t)
  const starts = []
  player.isSeeking = true
  player.pendingSeekSeconds = 950
  client.startSession = async () => null
  await client.restart(900)
  assert.equal(player.pendingSeekSeconds, null)

  client.startSession = async (_source, seconds) => {
    starts.push(seconds)
    return { session_id: "retry", playlist_url: "/hls/retry/playlist" }
  }
  overlay.tap()
  await flushMicrotasks()
  assert.deepEqual(starts, [950])
})

test("an HLS restart superseded while polling shows no error", async (t) => {
  const { player, client, overlay, overlayMessage } = fixture(t)
  player.isSeeking = true
  player.waitForPlaylist = async () => { player.hlsSessionId = "newer"; return false }
  await client.restart(900)
  assert.equal(overlay.clicks.size, 0)
  assert.notEqual(overlayMessage.textContent, "Stream error. Tap to retry.")
  assert.equal(player.isSeeking, true)
})

for (const before of ["hidden", "buffering"]) {
  test(`the HLS recovery limit shows a tappable retry over a ${before} overlay`, (t) => {
    const { player, overlay, overlayMessage } = fixture(t)
    const restarts = []
    player.reportStall = () => {}
    player.restartHlsSession = (seconds) => { restarts.push(seconds) }
    player.streamRecoveryAttempts = 3
    if (before === "buffering") player.showBufferingOverlay()

    player.handleHlsStall("silent_freeze")

    assert.equal(overlayMessage.textContent, "Stream stalled. Tap to retry.")
    assert.equal(overlay.classes.has("hidden"), false)
    assert.equal(overlay.classes.has("pointer-events-none"), false)
    assert.equal(overlay.clicks.size, 1)
    assert.deepEqual(restarts, [])

    overlay.tap()

    assert.equal(overlay.clicks.size, 0)
    assert.equal(player.streamRecoveryAttempts, 1)
    assert.equal(player.isSeeking, true)
    assert.equal(overlayMessage.textContent, "Reconnecting...")
    assert.deepEqual(restarts, [310])
  })
}

test("repeated HLS errors and limit hits leave a single retry handler", (t) => {
  const { player, video, overlay } = fixture(t)
  let retries = 0
  player.reportStall = () => {}
  player.restartHlsSession = () => { retries += 1 }
  player.streamRecoveryAttempts = 3
  video.error = { code: 3, message: "decode failed" }

  player.onVideoError({})
  player.onVideoError({})
  player.handleHlsStall("silent_freeze")
  player.handleHlsStall("silent_freeze")

  assert.equal(overlay.clicks.size, 1)
  overlay.tap()
  assert.equal(retries, 1)
  assert.equal(overlay.clicks.size, 0)
})

test("an HLS media error during playback shows a tappable retry that reloads the session", async (t) => {
  const { player, video, events, overlay, overlayMessage } = fixture(t)
  video.error = { code: 3, message: "decode failed" }

  player.onVideoError({})

  assert.equal(overlayMessage.textContent, "Stream error. Tap to retry.")
  assert.equal(overlay.classes.has("hidden"), false)
  assert.equal(overlay.classes.has("pointer-events-none"), false)
  assert.equal(overlay.clicks.size, 1)

  overlay.tap()
  await flushMicrotasks()

  assert.equal(overlay.classes.has("hidden"), true)
  assert.equal(overlay.clicks.size, 0)
  assert.deepEqual(events, ["load", "request-playback"])
})

for (const reset of ["hide", "seek", "buffering"]) {
  test(`a stale retry handler is dropped when the overlay moves on: ${reset}`, (t) => {
    const { player, overlay } = fixture(t)
    let retries = 0
    player.showSeekingOverlay("Stream error. Tap to retry.", { force: true })
    player.setOverlayRetry(() => { retries += 1 })
    assert.equal(overlay.clicks.size, 1)

    if (reset === "hide") player.hideSeekingOverlay()
    if (reset === "seek") { player.isSeeking = true; player.showSeekingOverlay("Seeking...") }
    if (reset === "buffering") player.showBufferingOverlay()
    overlay.tap()

    assert.equal(overlay.clicks.size, 0)
    assert.equal(retries, 0)
  })
}

test("a reconnect that throws does not surface as an unhandled rejection", async (t) => {
  const { player } = fixture(t, "mse")
  const unhandled = []
  const record = (reason) => { unhandled.push(reason) }
  process.on("unhandledRejection", record)
  t.after(() => process.off("unhandledRejection", record))
  let reconnects = 0
  player.reportStall = () => {}
  player.reconnectFromCurrentPosition = async () => { reconnects += 1; throw new Error("Fixture failure") }

  player.handleStreamStall("stall")
  await flushMicrotasks()

  assert.equal(reconnects, 1)
  assert.deepEqual(unhandled, [])
})

test("setting a retry handler replaces the one before it", (t) => {
  const { player, overlay } = fixture(t)
  const retries = []
  player.setOverlayRetry(() => { retries.push("first") })
  player.setOverlayRetry(() => { retries.push("second") })
  assert.equal(overlay.clicks.size, 1)
  overlay.tap()
  assert.deepEqual(retries, ["second"])
})

test("the MSE recovery limit after a seek shows its advice and releases the seek bar", (t) => {
  const { player, overlay, overlayMessage } = fixture(t, "mse")
  const restarts = []
  player.knownDuration = 5000
  player.currentTimeTarget = { textContent: "" }
  player.updateSeekVisuals = () => {}
  player.restartPlaybackAt = (seconds) => { restarts.push(seconds) }
  // Three reconnects of a user seek failed: no playing event cleared the seek.
  player.isSeeking = true
  player.pendingSeekSeconds = 450
  player.streamRecoveryAttempts = 3

  player.handleStreamStall("premature_end")

  assert.equal(overlayMessage.textContent, "Stream stalled. Try seeking to resume.")
  assert.equal(overlay.classes.has("hidden"), false)
  // The advice is to seek, so the seek bar under the overlay must stay usable.
  assert.equal(overlay.classes.has("pointer-events-none"), true)
  assert.equal(overlay.clicks.size, 0)
  assert.equal(player.isSeeking, false)
  assert.equal(player.pendingSeekSeconds, null)

  player.seekToSeconds(700)

  assert.deepEqual(restarts, [700])
  assert.equal(player.pendingSeekSeconds, null)
})

test("confirmed HLS playback arms the real silent-freeze watchdog", (t) => {
  const { player, timers, advance } = fixture(t)
  const recoveryEvents = []
  player.playbackStarted = false
  player.handleHlsStall = (event) => recoveryEvents.push(event)
  player.onVideoReady()
  assert.equal(player.playbackStarted, true)
  assert.equal(player.progressWatchdogArmed, true)
  assert.equal(timers.size, 1)
  advance(21_000)
  assert.deepEqual(recoveryEvents, ["silent_freeze"])
  assert.equal(player.progressWatchdogArmed, false)
  assert.equal(timers.size, 0)
})

test("MSE updateend activity cannot reset the silent-freeze clock", (t) => {
  const { player, video, advance, now } = fixture(t, "mse")
  const recoveryEvents = []
  player.handleStreamStall = (event) => recoveryEvents.push(event)
  player.startProgressWatchdog()
  const lastProgressTime = now()
  for (let update = 0; update < 3; update++) {
    advance(6_000)
    player.onBufferUpdateEnd()
  }
  assert.equal(video.currentTime, 10)
  assert.equal(player.lastProgressTime, lastProgressTime)
  advance(3_000)
  assert.deepEqual(recoveryEvents, ["silent_freeze"])
  assert.equal(player.progressWatchdogArmed, false)
})

test("advancing MSE media time still refreshes the watchdog baseline", (t) => {
  const { player, video, advance, now } = fixture(t, "mse")
  const recoveryEvents = []
  player.handleStreamStall = (event) => recoveryEvents.push(event)
  player.startProgressWatchdog()
  for (let sample = 0; sample < 8; sample++) {
    video.currentTime += 0.25
    player.onBufferUpdateEnd()
    advance(3_000)
    assert.equal(player.lastProgressPosition, video.currentTime)
    assert.equal(player.lastProgressTime, now())
  }
  assert.deepEqual(recoveryEvents, [])
  assert.equal(player.progressWatchdogArmed, true)
})

test("explicit progress-baseline reset still protects a seek", (t) => {
  const { player, video, advance, now } = fixture(t, "mse")
  const recoveryEvents = []
  player.handleStreamStall = (event) => recoveryEvents.push(event)
  player.startProgressWatchdog()
  advance(18_000)
  video.currentTime = 1
  player.resetProgressBaseline()
  assert.equal(player.lastProgressTime, now())
  assert.equal(player.lastProgressPosition, 1)
  advance(3_000)
  assert.deepEqual(recoveryEvents, [])
})

test("a reconnected MSE session rebaselines the silent-freeze clock", (t) => {
  const { player, video, advance } = fixture(t, "mse")
  const recoveryEvents = []
  player.handleStreamStall = (event) => recoveryEvents.push(event)
  video.currentTime = 40
  player.startProgressWatchdog()
  advance(5_000)

  // A seek or recovery installs a new MSE session: the element timeline
  // restarts near zero, well below the previous session's baseline.
  video.currentTime = 0
  player.startProgressWatchdog()
  for (let second = 1; second <= 7; second++) {
    video.currentTime = second
    advance(3_000)
  }

  assert.deepEqual(recoveryEvents, [])
  assert.equal(player.progressWatchdogArmed, true)
})

test("a backwards timeline jump is not mistaken for a silent freeze", (t) => {
  const { player, video, advance } = fixture(t, "mse")
  const recoveryEvents = []
  player.handleStreamStall = (event) => recoveryEvents.push(event)
  video.currentTime = 40
  player.startProgressWatchdog()
  advance(5_000)

  // Recovery can install the new timeline without an explicit re-arm.
  video.currentTime = 0
  for (let second = 1; second <= 7; second++) {
    video.currentTime = second
    advance(3_000)
  }

  assert.deepEqual(recoveryEvents, [])
  assert.equal(player.lastProgressPosition, video.currentTime)
})

test("MSE source setup disarms the previous session's freeze clock", (t) => {
  const { player } = fixture(t, "mse")
  const calls = []
  player.startProgressWatchdog()
  player.playbackEngine = () => ({ setupMseSource: () => calls.push("engine") })

  player.setupMseSource("/transcode?start_seconds=10")

  assert.deepEqual(calls, [ "engine" ])
  assert.equal(player.progressWatchdogArmed, false)
})

// ── Seamless continuation ────────────────────────────────────────────
//
// A continuation appends the replacement response into the live
// SourceBuffer instead of rebuilding the MediaSource (the black frame).
// These fixtures drive the real controller methods with the real
// MseBufferManager, so the join offset, the fallback paths and the gap
// guard are exercised rather than described.

function continuationFixture(t, { ranges = [ [ 0, 104 ] ], currentTime = 60, duration = 1000 } = {}) {
  const { context, VideoPlayerController, harness } = createVideoPlayerHarness()
  const timers = new Map()
  let now = 100_000
  let timerId = 0
  context.Date = class extends Date { static now() { return now } }
  context.setTimeout = (callback, delay) => {
    const id = ++timerId
    timers.set(id, { callback, due: now + delay })
    return id
  }
  context.clearTimeout = (id) => timers.delete(id)
  context.console = { warn() {}, info() {} }

  const loadService = (filename, name) => {
    const source = readFileSync(new URL(`../../app/javascript/player/${filename}`, import.meta.url), "utf8")
      .replace(`export class ${name}`, `class ${name}`)
    return vm.runInContext(`(() => { ${source}\nreturn ${name} })()`, context)
  }
  const MseBufferManager = loadService("mse_buffer_manager.js", "MseBufferManager")
  const PlaybackRecoveryMonitor = loadService("playback_recovery_monitor.js", "PlaybackRecoveryMonitor")

  let bufferedRanges = ranges.map(([ start, end ]) => [ start, end ])
  const buffered = {
    get length() { return bufferedRanges.length },
    start: (index) => bufferedRanges[index][0],
    end: (index) => bufferedRanges[index][1]
  }

  const player = new VideoPlayerController()
  const video = {
    src: "/blob:session",
    get currentSrc() { return this.src },
    currentTime,
    paused: false,
    ended: false,
    seeking: false,
    readyState: 4,
    autoplay: false,
    buffered,
    pause() { this.paused = true },
    play() { this.paused = false; return Promise.resolve() },
    addEventListener() {},
    removeEventListener() {}
  }
  const order = []
  const sourceBuffer = {
    updating: false,
    _offset: 0,
    buffered,
    get timestampOffset() { return this._offset },
    set timestampOffset(value) { this._offset = value; order.push(`offset:${value}`) },
    abort() { order.push("abort"); this.updating = false },
    appendBuffer() { this.updating = true },
    remove() {}
  }
  const reports = []
  const fetches = []
  const swaps = []
  const reconnects = []

  const manager = new MseBufferManager(player)
  const monitor = new PlaybackRecoveryMonitor(player, {
    fetcher: (_url, init) => { reports.push(JSON.parse(init.body)); return Promise.resolve({}) },
    documentRoot: null
  })

  Object.assign(player, {
    videoTarget: video,
    hasVideoTarget: true,
    sourceBuffer,
    mediaSource: { readyState: "open", endOfStream() { this.readyState = "ended" } },
    element: { dataset: {} },
    playbackId: "continuation",
    startSecondsValue: 300,
    streamingUrlValue: "/transcode?source=test-owned-source",
    playbackStarted: true,
    userPaused: false,
    navigatingAway: false,
    playbackDisconnected: false,
    subtitlePlaybackHoldToken: null,
    isSeeking: false,
    streamRecoveryAttempts: 0,
    streamRecoveryActive: false,
    bufferAppending: false,
    pendingAppendBuffer: null,
    fmp4Buffer: null,
    fmp4BufferSize: 0,
    mseReadPaused: false,
    knownDuration: duration,
    selectedAudioStream: null,
    selectedSubtitleStream: null,
    isHls: () => false,
    isDirectPlay: () => false,
    isRemuxDirectPlay: () => false,
    isNativeDirectPlay: () => false,
    burnedSubtitleSelected() { return false },
    mseBufferManager: () => manager,
    recoveryMonitor: () => monitor,
    startStallWatchdog() {},
    clearStallWatchdog() {},
    stopProgressWatchdog() {},
    showSeekingOverlay() {},
    hideSeekingOverlay() {},
    showBufferingOverlay() {},
    maybeHideBufferingOverlay() {},
    clearPlayPrompt() {},
    hideStartupOverlay() {},
    clearSystemRebufferGate() {},
    clearSubtitleCues() {},
    reloadTextSubtitlesAt() {},
    // The real setupMseSource runs (it is what cancels a continuation on a
    // swap); only the engine behind it is stubbed, and its teardown aborts
    // the old session's fetch the way the real one does.
    playbackEngine: () => ({
      // Mirrors PlaybackEngine#timelineOffset for the MSE path.
      timelineOffset: () => player.startSecondsValue,
      setupMseSource: (url) => {
        swaps.push(url)
        if (player.fetchController) { player.fetchController.abort(); player.fetchController = null }
      }
    }),
    reconnectFromCurrentPosition() {
      reconnects.push("reconnect")
      this.streamRecoveryActive = false
      this.streamRecoveryAttempts = 0
    },
    continuationGapJump: null,
    startStreamingFetch(url, options = {}) {
      fetches.push([ url, options ])
      return Promise.resolve()
    }
  })

  t.after(() => {
    player.clearStallWatchdog()
    player.stopProgressWatchdog()
    timers.clear()
  })

  return {
    player,
    video,
    sourceBuffer,
    manager,
    monitor,
    harness,
    reports,
    fetches,
    swaps,
    reconnects,
    order,
    VideoPlayerController,
    useRealFetch() {
      player.startStreamingFetch = (url, options = {}) => {
        fetches.push([ url, options ])
        return VideoPlayerController.prototype.startStreamingFetch.call(player, url, options)
      }
    },
    setRanges(next) { bufferedRanges = next.map(([ start, end ]) => [ start, end ]) },
    setAppends(count) { manager.appendCount = count },
    advance(ms) {
      const end = now + ms
      while (true) {
        const next = [ ...timers ].filter(([, timer]) => timer.due <= end)
          .sort((a, b) => a[1].due - b[1].due || a[0] - b[0])[0]
        if (!next) break
        const [ id, timer ] = next
        now = timer.due
        timers.delete(id)
        timer.callback()
      }
      now = end
    }
  }
}

test("a dead body with a healthy cushion continues in the same source buffer", async (t) => {
  const f = continuationFixture(t)
  f.player.fmp4Buffer = new Uint8Array(32)
  f.player.fmp4BufferSize = 32
  f.player.pendingAppendBuffer = new ArrayBuffer(16)
  const sourceBefore = f.video.src

  await f.player.continueMseStream("stream_error")
  await flushMicrotasks()

  assert.deepEqual(f.swaps, [])
  assert.deepEqual(f.reconnects, [])
  assert.equal(f.video.src, sourceBefore)
  assert.equal(f.player.startSecondsValue, 300)
  assert.deepEqual(f.order, [ "abort", "offset:103" ])
  assert.equal(f.player.fmp4Buffer, null)
  assert.equal(f.player.fmp4BufferSize, 0)
  assert.equal(f.player.pendingAppendBuffer, null)
  assert.equal(f.fetches.length, 1)
  assert.match(f.fetches[0][0], /start_seconds=403(&|$)/)
  assert.equal(f.fetches[0][1].continuation, true)
  assert.equal(f.fetches[0][1].loadId, 1)
  assert.equal(f.reports[0].event, "stream_continue")
  assert.equal(f.reports[0].resume_offset_seconds, 103)
  assert.equal(f.reports[0].cushion_seconds, 44)
})

test("a continuation rejected with 502 falls back to exactly one session swap", async (t) => {
  const f = continuationFixture(t)
  const { player } = f
  f.harness.fetchHandler = async () => ({ ok: false, status: 502 })
  f.useRealFetch()

  player.handlePrematureStreamEnd("stream_error")
  await flushMicrotasks()
  await flushMicrotasks()

  assert.deepEqual(f.reconnects, [ "reconnect" ])
  assert.equal(player.continuationFailures, 1)
  assert.equal(player.continuationInFlight, false)
  assert.equal(f.sourceBuffer.timestampOffset, 0)
  assert.ok(f.reports.some((report) => report.event === "continuation_failed"))
})

test("a continuation that never delivers a first chunk falls back before the cushion runs dry", async (t) => {
  const f = continuationFixture(t, { ranges: [ [ 0, 69 ] ], currentTime: 60 })
  const { player } = f
  f.harness.fetchHandler = async () => ({
    ok: true,
    body: { getReader: () => ({ read: () => new Promise(() => {}) }) }
  })
  f.useRealFetch()

  player.handlePrematureStreamEnd("stream_error")
  await flushMicrotasks()
  assert.equal(player.continuationFirstChunkAt, null)
  assert.deepEqual(f.reconnects, [])

  f.advance(4000)
  await flushMicrotasks()

  assert.deepEqual(f.reconnects, [ "reconnect" ])
  assert.ok(f.reports.some((report) => report.event === "continuation_failed"))
})

test("a body that ends near the duration still finalizes instead of continuing", async (t) => {
  const f = continuationFixture(t, { ranges: [ [ 0, 1000 ] ], currentTime: 990 })
  f.player.startSecondsValue = 0

  f.player.handlePrematureStreamEnd("stream_end")
  await flushMicrotasks()

  assert.equal(f.player.mediaSource.readyState, "ended")
  assert.equal(f.player.mseFetchEnded, false)
  assert.deepEqual(f.fetches, [])
})

test("a dead body while the user is paused waits for playback before continuing", async (t) => {
  const f = continuationFixture(t)
  f.player.userPaused = true

  f.player.handlePrematureStreamEnd("stream_error")
  await flushMicrotasks()
  f.advance(250)
  await flushMicrotasks()
  assert.deepEqual(f.fetches, [])

  f.player.userPaused = false
  f.advance(1000)
  await flushMicrotasks()

  assert.equal(f.fetches.length, 1)
  assert.equal(f.fetches[0][1].continuation, true)
})

test("a seek during a continuation leaves the continuation's only fetch aborted", async (t) => {
  const f = continuationFixture(t)
  const { player } = f
  f.harness.fetchHandler = async (_url, init) => ({
    ok: true,
    body: {
      getReader: () => ({
        read: () => new Promise((_resolve, reject) => {
          init.signal.addEventListener("abort", () => {
            const error = new Error("aborted")
            error.name = "AbortError"
            reject(error)
          })
        })
      })
    }
  })
  f.useRealFetch()

  player.handlePrematureStreamEnd("stream_error")
  await flushMicrotasks()
  assert.equal(f.fetches.length, 1)
  assert.equal(player.fetchController !== null, true)
  assert.notEqual(player.continuationDeadlineTimer, null)

  player.restartPlaybackAt(500)
  await flushMicrotasks()
  await flushMicrotasks()

  assert.equal(f.fetches.length, 1)
  assert.equal(player.fetchController, null)
  assert.equal(f.swaps.length, 1)
  assert.equal(player.startSecondsValue, 500)
  // The real setupMseSource cancelled it, not the fixture.
  assert.equal(player.continuationDeadlineTimer, null)
  assert.equal(player.continuationInFlight, false)
})

test("the continuation URL keeps the selected audio and burned subtitle streams", async (t) => {
  const f = continuationFixture(t)
  f.player.selectedAudioStream = "3"
  f.player.selectedSubtitleStream = "7"
  f.player.burnedSubtitleSelected = () => true

  f.player.handlePrematureStreamEnd("stream_end")
  await flushMicrotasks()

  assert.equal(f.fetches.length, 1)
  assert.match(f.fetches[0][0], /audio_stream=3/)
  assert.match(f.fetches[0][0], /subtitle_stream=7/)
})

test("a sub-second hole at the join is jumped once when the playhead reaches it", async (t) => {
  const f = continuationFixture(t, { ranges: [ [ 0, 100 ] ], currentTime: 60 })
  f.player.currentTimeTarget = { textContent: "" }
  f.player.updateSubtitleOverlay = () => {}
  f.player.updateSeekVisuals = () => {}
  f.player.updateBufferBar = () => {}
  f.player.observePlaybackProgress = () => {}
  f.player.updateNextEpisodePrompt = () => {}
  f.player.effectiveDuration = () => 1000

  f.player.handlePrematureStreamEnd("stream_end")
  await flushMicrotasks()

  f.setRanges([ [ 0, 100 ], [ 100.4, 160 ] ])
  f.setAppends(1)
  f.player.finishMseContinuation()

  assert.ok(f.reports.some((report) => report.event === "stream_continue_ok"))
  assert.ok(f.reports.some((report) => report.event === "continuation_gap" && report.continuation_gap_seconds === 0.4))
  assert.deepEqual(f.reconnects, [])

  f.video.currentTime = 99.9
  f.player.onTimeUpdate()
  assert.equal(f.video.currentTime, 100.45)

  const afterJump = f.video.currentTime
  f.player.onTimeUpdate()
  assert.equal(f.video.currentTime, afterJump)
})

test("an init-segment append alone does not count as the continuation's first fragment", async (t) => {
  const f = continuationFixture(t, { ranges: [ [ 0, 100 ] ], currentTime: 60 })

  f.player.handlePrematureStreamEnd("stream_end")
  await flushMicrotasks()

  // The init segment appends, but the timeline does not move yet.
  f.setAppends(1)
  f.player.finishMseContinuation()

  assert.equal(f.reports.some((report) => report.event === "stream_continue_ok"), false)
  assert.equal(f.player.continuationAwaitingFirstAppend, true)

  // The first media fragment extends the buffer and completes the join.
  f.setRanges([ [ 0, 100 ], [ 99, 101 ] ])
  f.player.finishMseContinuation()
  assert.ok(f.reports.some((report) => report.event === "stream_continue_ok"))
})

test("a hole larger than one second at the join takes the swap fallback", async (t) => {
  const f = continuationFixture(t, { ranges: [ [ 0, 100 ] ], currentTime: 60 })

  f.player.handlePrematureStreamEnd("stream_end")
  await flushMicrotasks()

  f.setRanges([ [ 0, 100 ], [ 102, 160 ] ])
  f.setAppends(1)
  f.player.finishMseContinuation()

  assert.deepEqual(f.reconnects, [ "reconnect" ])
  assert.equal(f.player.continuationGapJump, null)
  assert.equal(f.player.continuationFailures, 1)
})

test("a network error on a joined continuation starts another continuation", async (t) => {
  const f = continuationFixture(t, { ranges: [ [ 0, 100 ] ], currentTime: 60 })
  const { player } = f
  let rejectRead = null
  f.harness.fetchHandler = async () => ({
    ok: true,
    body: {
      getReader: () => ({
        read: () => new Promise((_resolve, reject) => { rejectRead = reject })
      })
    }
  })
  f.useRealFetch()

  player.handlePrematureStreamEnd("stream_error")
  await flushMicrotasks()
  assert.equal(f.fetches.length, 1)

  // The first fragment extended the same range, as a real join does.
  f.setRanges([ [ 0, 101 ] ])
  f.setAppends(1)
  player.finishMseContinuation()
  assert.ok(f.reports.some((report) => report.event === "stream_continue_ok"))

  // The same response dies minutes later, after its join.
  rejectRead(new TypeError("network error"))
  await flushMicrotasks()
  await flushMicrotasks()

  assert.equal(f.fetches.length, 2)
  assert.equal(f.fetches[1][1].continuation, true)
  assert.match(f.fetches[1][0], /start_seconds=400(&|$)/)
  assert.deepEqual(f.reconnects, [])
})

test("a continuation response that sends nothing falls back to one swap", async (t) => {
  const f = continuationFixture(t)
  f.harness.fetchHandler = async () => ({
    ok: true,
    body: { getReader: () => ({ read: async () => ({ done: true, value: undefined }) }) }
  })
  f.useRealFetch()

  f.player.handlePrematureStreamEnd("stream_error")
  await flushMicrotasks()
  await flushMicrotasks()

  assert.deepEqual(f.reconnects, [ "reconnect" ])
  assert.ok(
    f.reports.some((report) => report.event === "continuation_failed" &&
      report.continuation_reason === "empty_body")
  )
})

test("a continuation body that ends before its first fragment swaps", async (t) => {
  const f = continuationFixture(t)
  const chunk = new Uint8Array([ 0, 0, 0, 8, 0x66, 0x74, 0x79, 0x70 ])
  let reads = 0
  f.harness.fetchHandler = async () => ({
    ok: true,
    body: {
      getReader: () => ({
        read: async () => (reads++ === 0 ? { done: false, value: chunk } : { done: true, value: undefined })
      })
    }
  })
  f.useRealFetch()

  f.player.handlePrematureStreamEnd("stream_error")
  await flushMicrotasks()
  await flushMicrotasks()

  assert.deepEqual(f.reconnects, [ "reconnect" ])
  assert.ok(
    f.reports.some((report) => report.event === "continuation_failed" &&
      report.continuation_reason === "ended_before_join")
  )
})

test("two hole failures make the third death swap without a continuation", async (t) => {
  const f = continuationFixture(t, { ranges: [ [ 0, 100 ] ], currentTime: 60 })
  const { player } = f

  const holeDeath = async (appends) => {
    player.handlePrematureStreamEnd("stream_end")
    await flushMicrotasks()
    f.setRanges([ [ 0, 100 ], [ 102, 160 ] ])
    f.setAppends(appends)
    player.finishMseContinuation()
    await flushMicrotasks()
    // The swap rebuilt the session: start from a fresh buffer again.
    f.setRanges([ [ 0, 100 ] ])
  }

  await holeDeath(1)
  assert.equal(player.continuationFailures, 1)

  await holeDeath(2)
  assert.equal(player.continuationFailures, 2)
  assert.equal(player.mseContinuationBlockReason(), "failed")

  player.handlePrematureStreamEnd("stream_end")
  await flushMicrotasks()

  assert.equal(f.fetches.length, 2)
  assert.equal(f.reports.filter((report) => report.event === "stream_continue").length, 2)
  assert.deepEqual(f.reconnects, [ "reconnect", "reconnect", "reconnect" ])
})

test("a death with six seconds of cushion swaps without continuing", async (t) => {
  const f = continuationFixture(t, { ranges: [ [ 0, 66 ] ], currentTime: 60 })

  f.player.handlePrematureStreamEnd("stream_end")
  await flushMicrotasks()

  assert.deepEqual(f.fetches, [])
  assert.equal(f.reports.some((report) => report.event === "stream_continue"), false)
  assert.deepEqual(f.reconnects, [ "reconnect" ])
})

test("a fractional buffered end keeps millisecond precision in start_seconds", async (t) => {
  const f = continuationFixture(t, { ranges: [ [ 0, 104.5 ] ], currentTime: 60 })

  f.player.handlePrematureStreamEnd("stream_end")
  await flushMicrotasks()

  assert.equal(f.fetches.length, 1)
  assert.match(f.fetches[0][0], /start_seconds=403\.5(&|$)/)
  assert.equal(f.reports[0].resume_offset_seconds, 103.5)
})

test("a clean join clears an earlier hole failure", async (t) => {
  const f = continuationFixture(t, { ranges: [ [ 0, 100 ] ], currentTime: 60 })
  const { player } = f

  player.handlePrematureStreamEnd("stream_end")
  await flushMicrotasks()
  f.setRanges([ [ 0, 100 ], [ 102, 160 ] ])
  f.setAppends(1)
  player.finishMseContinuation()
  await flushMicrotasks()
  assert.equal(player.continuationFailures, 1)

  // The swap rebuilt the session; this time the join is clean.
  f.setRanges([ [ 0, 100 ] ])
  player.handlePrematureStreamEnd("stream_end")
  await flushMicrotasks()
  f.setRanges([ [ 0, 104 ] ])
  f.setAppends(2)
  player.finishMseContinuation()
  await flushMicrotasks()

  assert.equal(player.continuationFailures, 0)
  assert.equal(player.mseContinuationBlockReason(), null)
})
