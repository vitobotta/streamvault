import assert from "node:assert/strict"
import test from "node:test"
import { introSkipRange, introSkipVisible } from "../../app/javascript/player/intro_skip.js"
import { createVideoPlayerHarness } from "./support/video_player_harness.mjs"

const intro = (start, end) => ({ start_seconds: start, end_seconds: end, source: "introdb" })
const chapter = (start, end, title = "Intro") => ({ title, start_time: start, end_time: end })

test("an IntroDB segment wins over chapter markers", () => {
  const range = introSkipRange({
    intro: intro(12, 75),
    chapters: [chapter(0, 90)],
    duration: 2400
  })
  assert.deepEqual(range, { start: 12, end: 75, source: "introdb" })
})

test("a missing segment falls back to a named first-half chapter", () => {
  const range = introSkipRange({
    intro: null,
    chapters: [chapter(500, 560, "Opening Credits"), chapter(2100, 2300, "End Credits")],
    duration: 2400
  })
  assert.deepEqual(range, { start: 500, end: 560, source: "chapter" })
})

test("unnamed, late, malformed and end-title chapters are not intros", () => {
  const chapters = [
    null,
    chapter(0, 60, "Chapter 1"),
    chapter(1500, 1560, "Opening"),
    chapter(20, 80, "End Credits"),
    chapter(20, 80, "Ending"),
    chapter(20, 20, "Intro"),
    chapter(NaN, 80, "Intro"),
    chapter(20, Infinity, "Intro"),
    chapter("20", 80, "Intro")
  ]
  assert.equal(introSkipRange({ chapters, duration: 2400 }), null)
  assert.equal(introSkipRange({ chapters: {}, duration: 2400 }), null)
  assert.equal(introSkipRange({ chapters, duration: 0 }), null)
})

test("the earliest matching chapter is the intro, not the first in array order", () => {
  const range = introSkipRange({ chapters: [chapter(400, 460, "Main Title"), chapter(8, 60, "Intro")], duration: 2400 })
  assert.equal(range.start, 8)
})

for (const segment of [
  { start_seconds: -1, end_seconds: 60 },
  { start_seconds: 60, end_seconds: 60 },
  { start_seconds: 60, end_seconds: 20 },
  { start_seconds: 10, end_seconds: 2500 },
  { start_seconds: "10", end_seconds: 60 },
  { start_seconds: 10, end_seconds: NaN }
]) {
  test(`malformed segment is ignored: ${JSON.stringify(segment)}`, () => {
    assert.equal(introSkipRange({ intro: segment, duration: 2400 }), null)
  })
}

test("a named chapter longer than any intro is not offered as one", () => {
  const chapters = [chapter(0, 1500, "Opening"), chapter(1500, 2700, "Act Two")]
  assert.equal(introSkipRange({ chapters, duration: 2700 }), null)
  assert.deepEqual(introSkipRange({ chapters: [chapter(0, 600, "Opening")], duration: 2700 }),
    { start: 0, end: 600, source: "chapter" })
  assert.equal(introSkipRange({ chapters: [chapter(0, 601, "Opening")], duration: 2700 }), null)
})

test("a timeupdate shows the prompt inside the intro and hides it past the end", () => {
  const { player, classes } = fixture({
    maybeJumpContinuationGap() {}, currentTimeTarget: {}, updateSubtitleOverlay() {}, updateSeekVisuals() {},
    updateBufferBar() {}, observePlaybackProgress() {}, updateNextEpisodePrompt() {}
  })
  player.onTimeUpdate()
  assert.equal(classes.has("hidden"), false)
  player.videoTarget.currentTime = 200
  player.onTimeUpdate()
  assert.equal(classes.has("hidden"), true)
})

test("visibility window starts a couple of seconds early and ends before the last frame", () => {
  const range = { start: 100, end: 160 }
  assert.equal(introSkipVisible({ range, position: 98 }), true)
  assert.equal(introSkipVisible({ range, position: 97 }), false)
  assert.equal(introSkipVisible({ range, position: 156.9 }), true)
  assert.equal(introSkipVisible({ range, position: 157 }), false)
  assert.equal(introSkipVisible({ range, position: 200 }), false)
  assert.equal(introSkipVisible({ range: null, position: 120 }), false)
  assert.equal(introSkipVisible({ range, position: NaN }), false)
  assert.equal(introSkipVisible({ range, position: 120, dismissed: true }), false)
})

function fixture(overrides = {}) {
  const { VideoPlayerController, harness } = createVideoPlayerHarness()
  const player = new VideoPlayerController()
  const classes = new Set(["hidden"])
  Object.assign(player, {
    typeValue: "show",
    playbackStarted: true,
    knownDuration: 2400,
    startSecondsValue: 0,
    introRange: null,
    introRangeResolved: false,
    introDismissed: false,
    playbackDisconnected: false,
    navigatingAway: false,
    isSeeking: false,
    videoTarget: { currentTime: 20, seeking: false, ended: false, duration: 2400 },
    playbackTimelineOffset: () => 0,
    hasIntroPromptTarget: true,
    introPromptTarget: { classList: {
      toggle(name, force) { if (force) classes.add(name); else classes.delete(name) }
    } },
    tracksData: { intro: intro(12, 75) },
    seekToSeconds(seconds) { this.seekedTo = seconds }
  }, overrides)
  return { player, harness, classes }
}

test("prompt shows inside the intro and hides once the playhead is past it", () => {
  const { player, classes } = fixture()
  player.updateIntroPrompt()
  assert.equal(classes.has("hidden"), false)
  player.videoTarget.currentTime = 200
  player.updateIntroPrompt()
  assert.equal(classes.has("hidden"), true)
})

test("a skip seeks just past the intro and does not come back", () => {
  const { player, classes } = fixture()
  player.skipIntro()
  assert.equal(player.seekedTo, 76)
  assert.equal(player.introDismissed, true)
  assert.equal(classes.has("hidden"), true)
  player.videoTarget.currentTime = 10
  player.updateIntroPrompt()
  assert.equal(classes.has("hidden"), true)
  player.skipIntro()
  assert.equal(player.seekedTo, 76)
})

test("a fractional intro end still lands after the intro, never inside it", () => {
  const { player } = fixture()
  player.tracksData = { intro: intro(500, 557.5) }
  player.videoTarget.currentTime = 540
  player.skipIntro()
  // seekToSeconds() floors its argument, so the assertion is on the value it
  // receives: it must be past 557.5, not 557.75 floored back to 557.
  assert.equal(player.seekedTo, 558)
  assert.ok(player.seekedTo > 557.5)
})

test("no range means no button and no seek", () => {
  const { player, classes } = fixture({ tracksData: { intro: null, chapters: [] } })
  player.updateIntroPrompt()
  assert.equal(classes.has("hidden"), true)
  player.skipIntro()
  assert.equal(player.seekedTo, undefined)
})

test("a movie never shows the button even with intro data", () => {
  const { player, classes } = fixture({ typeValue: "movie" })
  player.updateIntroPrompt()
  assert.equal(classes.has("hidden"), true)
})

test("the intro range is resolved once the duration becomes known", () => {
  const { player, classes } = fixture({
    knownDuration: 0,
    videoTarget: { currentTime: 20, seeking: false, duration: Infinity }
  })
  player.knownDuration = 0
  player.updateIntroPrompt()
  assert.equal(classes.has("hidden"), true)
  assert.equal(player.introRangeResolved, false)

  player.knownDuration = 2400
  player.videoTarget.currentTime = 20
  player.updateIntroPrompt()
  assert.equal(classes.has("hidden"), false)
  assert.equal(player.introRangeResolved, true)
})

test("absolute timeline after a seek still lands inside the intro", () => {
  const { player, classes } = fixture()
  player.tracksData = { intro: intro(2250, 2320) }
  player.playbackTimelineOffset = () => 2200
  player.videoTarget.currentTime = 60
  player.updateIntroPrompt()
  assert.equal(classes.has("hidden"), false)
  player.videoTarget.currentTime = 200
  player.updateIntroPrompt()
  assert.equal(classes.has("hidden"), true)
})

for (const override of [
  { playbackStarted: false }, { playbackDisconnected: true }, { navigatingAway: true },
  { isSeeking: true }, { videoTarget: { currentTime: 20, seeking: true, duration: 2400 } }
]) {
  test(`prompt stays hidden while ineligible: ${Object.keys(override).join()}`, () => {
    const { player, classes } = fixture(override)
    player.updateIntroPrompt()
    assert.equal(classes.has("hidden"), true)
  })
}
