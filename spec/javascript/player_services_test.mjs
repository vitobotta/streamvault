import test from "node:test"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { WebVttParser } from "../../app/javascript/player/web_vtt_parser.js"
import { ProgressReporter } from "../../app/javascript/player/progress_reporter.js"

const parser = new WebVttParser()

test("browser player modules use pinned importmap specifiers", async () => {
  for (const filename of [ "playback_coordinator.js", "playback_engine.js" ]) {
    const source = await readFile(new URL(`../../app/javascript/player/${filename}`, import.meta.url), "utf8")
    assert.doesNotMatch(source, /from\s+["']\.\//)
  }
})

test("WebVTT parser accepts identifiers, cue settings, and HTML entities", () => {
  const cues = parser.parse(`WEBVTT\n\n42\n00:01.250 --> 00:03.500 align:center\n<i>Hello &amp; goodbye</i>\n`)

  assert.deepEqual(cues, [
    { start: 1.25, end: 3.5, text: "Hello & goodbye" }
  ])
})

test("WebVTT parser offsets relative subtitle windows onto the playback timeline", () => {
  const cues = parser.parse(`WEBVTT\n\n00:00.500 --> 00:02.000\nWindow cue\n`, 120)

  assert.deepEqual(cues, [
    { start: 120.5, end: 122, text: "Window cue" }
  ])
})

test("WebVTT parser rejects malformed and non-positive cues", () => {
  const cues = parser.parse(`WEBVTT\n\n00:03.000 --> 00:02.000\nBackwards\n\nnot timing\nText\n`)

  assert.deepEqual(cues, [])
})

test("a failed unload save is sent with keepalive and is not an unhandled rejection", async (t) => {
  const unhandled = []
  const record = (reason) => { unhandled.push(reason) }
  process.on("unhandledRejection", record)
  t.after(() => process.off("unhandledRejection", record))
  const requests = []
  const player = {
    videoTarget: {},
    currentPlaybackPosition: () => 120.6,
    effectiveDuration: () => 600,
    imdbIdValue: "tt0000001",
    typeValue: "movie"
  }
  const reporter = new ProgressReporter(player, {
    fetcher: (url, options) => {
      requests.push({ url, options })
      return Promise.reject(new TypeError("Failed to fetch"))
    },
    documentRoot: null
  })

  reporter.saveSync()
  await new Promise((resolve) => setImmediate(resolve))

  assert.equal(requests.length, 1)
  assert.equal(requests[0].options.keepalive, true)
  assert.equal(JSON.parse(requests[0].options.body).progress_seconds, 120)
  assert.deepEqual(unhandled, [])
})
