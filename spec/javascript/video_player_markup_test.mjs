import assert from "node:assert/strict"
import fs from "node:fs"
import test from "node:test"

import { createVideoPlayerHarness } from "./support/video_player_harness.mjs"

// The player view has no browser test, so these pin the contract between the
// markup and the controller: every action and target the view names exists,
// and the accessibility attributes the controller keeps current start out
// present with the value the first paint shows.
const { VideoPlayerController } = createVideoPlayerHarness()
const view = fs.readFileSync(new URL("../../app/views/streaming/show.html.erb", import.meta.url), "utf8")
const layout = fs.readFileSync(new URL("../../app/views/layouts/player.html.erb", import.meta.url), "utf8")

// The opening tag that carries `needle`. ERB tags and the "->" of a Stimulus
// action are blanked first so their ">" does not end the tag early.
function tagWith(needle, source = view) {
  const flat = source.replace(/<%.*?%>/gs, (erb) => "_".repeat(erb.length)).replaceAll("->", "__")
  needle = needle.replaceAll("->", "__")
  const at = flat.indexOf(needle)
  assert.notEqual(at, -1, `markup is missing ${needle}`)
  const start = flat.lastIndexOf("<", at)
  return source.slice(start, flat.indexOf(">", at) + 1)
}

test("every action in the player view names a controller method", () => {
  const methods = [...view.matchAll(/video-player#(\w+)/g)].map((match) => match[1])
  assert.ok(methods.length > 10)
  for (const method of new Set(methods)) {
    assert.equal(typeof VideoPlayerController.prototype[method], "function", method)
  }
})

test("every target in the player view is declared by the controller", () => {
  const targets = [...view.matchAll(/data-video-player-target="(\w+)"/g)].map((match) => match[1])
  assert.ok(targets.length > 20)
  for (const name of new Set(targets)) {
    assert.equal(VideoPlayerController.targets.includes(name), true, name)
  }
})

test("every value attribute in the player view is declared, except the pinned progress URL", () => {
  const dashed = (name) => name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)
  const declared = Object.keys(VideoPlayerController.values).map(dashed)
  const rendered = [...view.matchAll(/data-video-player-([a-z-]+)-value=/g)].map((match) => match[1])
  assert.ok(rendered.length > 15)
  // spec/requests/streaming_spec.rb pins the progress URL attribute.
  assert.deepEqual(rendered.filter((name) => !declared.includes(name)), ["progress-url"])
})

test("the seek bar is a focusable, labelled slider that ends a drag on touchcancel", () => {
  const bar = tagWith('data-video-player-target="seekBar"')
  for (const attribute of ['role="slider"', 'tabindex="0"', 'aria-label="Seek"', 'aria-valuemin="0"', "aria-valuemax=", "aria-valuenow=", "aria-valuetext="]) {
    assert.equal(bar.includes(attribute), true, attribute)
  }
  assert.match(bar, /touchcancel->video-player#cancelSeekDrag/)
  assert.match(bar, /focus-visible:ring/)
})

test("the icon buttons are labelled, 40 px targets", () => {
  const expected = {
    "video-player#togglePlay": "Pause",
    "video-player#toggleMute": "Mute",
    "video-player#togglePictureInPicture": "Picture in picture",
    "video-player#toggleFullscreen": "Fullscreen"
  }
  for (const [action, label] of Object.entries(expected)) {
    const button = tagWith(action)
    assert.equal(button.includes(`aria-label="${label}"`), true, action)
    for (const name of ["h-10", "w-10", "flex", "items-center", "justify-center"]) {
      assert.match(button, new RegExp(`class="[^"]*(?<![\\w:-])${name}(?![\\w/-])`), `${action} ${name}`)
    }
  }
  assert.match(tagWith("video-player#toggleFullscreen"), /type="button"/)
  assert.equal(tagWith("video-player#togglePlay").includes('data-video-player-target="playButton"'), true)
  assert.equal(tagWith("video-player#toggleMute").includes('data-video-player-target="muteButton"'), true)
})

test("menu triggers and the stream info toggle start collapsed", () => {
  for (const [action, target] of [["toggleAudioMenu", "audioButton"], ["toggleSubtitleMenu", "subtitleButton"], ["toggleSpeedMenu", "speedButton"]]) {
    const trigger = tagWith(`video-player#${action}`)
    assert.match(trigger, /aria-haspopup="(true|menu)"/, action)
    assert.equal(trigger.includes('aria-expanded="false"'), true, action)
    assert.equal(trigger.includes(`data-video-player-target="${target}"`), true, action)
  }
  const info = tagWith("video-player#toggleSourceInfo")
  assert.equal(info.includes('aria-expanded="false"'), true)
  assert.equal(info.includes('data-video-player-target="sourceToggle"'), true)
})

test("the seeking overlay is a status region and the quality select keeps a focus ring", () => {
  assert.equal(tagWith('data-video-player-target="seekingOverlay"').includes('role="status"'), true)
  const quality = tagWith('data-video-player-target="quality"')
  assert.match(quality, /focus-visible:ring/)
})

test("the player page sets its own document title", () => {
  assert.match(view, /content_for :title, .*@display_title.*StreamVault/)
  assert.match(layout, /<title><%= content_for\(:title\) \|\| "StreamVault" %><\/title>/)
})

test("the player layout shows a dismissible alert and notice", () => {
  assert.match(layout, /alert\.present\? \|\| notice\.present\?/)
  assert.match(layout, /role="<%= kind == :alert \? "alert" : "status" %>"/)
  assert.match(layout, /class="flash-<%= kind %>"/)
  assert.match(layout, /<form method="dialog">\s*<button type="submit" aria-label="Dismiss <%= kind %>"/)
  // Nothing may hide an alert on a timer.
  assert.doesNotMatch(layout, /data-controller="flash"/)
})

test("the player view and layout carry no em or en dashes in visible text", () => {
  const visible = view.replace(/<%#.*?%>/gs, "")
  assert.doesNotMatch(visible, /[\u2013\u2014]/)
  assert.doesNotMatch(layout.replace(/<%#.*?%>/gs, ""), /[\u2013\u2014]/)
})

test("audio and subtitle options say which track is selected", () => {
  const { context, VideoPlayerController: Controller } = createVideoPlayerHarness()
  context.document = {
    ...context.document,
    createElement: () => ({
      dataset: {}, attributes: {},
      setAttribute(name, value) { this.attributes[name] = value }
    })
  }
  const player = new Controller()
  const build = (selected) => player.trackOptionButton({
    label: "English", selected, datasetName: "audioStream", datasetValue: 1,
    action: "click->video-player#selectAudioTrack"
  })

  assert.equal(build(true).attributes["aria-pressed"], "true")
  assert.equal(build(false).attributes["aria-pressed"], "false")
  assert.equal(build(true).dataset.audioStream, "1")
})
