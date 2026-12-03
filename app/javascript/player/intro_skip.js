// Intro range for the skip button. Segment timestamps come from IntroDB and
// chapter markers from the release file itself; both are on the original
// source timeline, the same one seekToSeconds() and effectiveDuration() use.
const INTRO_TITLE = /\b(intro|opening|opening credits|main title|title sequence)\b/i
const END_TITLES = /\b(end credits|closing credits|end titles|ending)\b/i
// Same ceiling the server applies to IntroDB segments
// (Media::IntroSegments::MAX_INTRO_SECONDS). A chapter named Opening that
// spans a whole act is not an intro, and skipping it would jump the episode.
const MAX_INTRO_SECONDS = 600

export function introSkipRange({ intro, chapters = [], duration } = {}) {
  if (!Number.isFinite(duration) || duration <= 0) return null

  return segmentRange(intro, duration) || chapterRange(chapters, duration)
}

// A missing segment is not evidence of anything: IntroDB returns null both for
// an episode with no intro and for one nobody has timed yet, so fall through to
// the chapters rather than deciding on its behalf.
function segmentRange(intro, duration) {
  if (!intro || typeof intro !== "object") return null

  const start = intro.start_seconds
  const end = intro.end_seconds
  if (typeof start !== "number" || typeof end !== "number") return null
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null
  if (start < 0 || end <= start || end > duration) return null

  return { start, end, source: "introdb" }
}

// Only named chapters that start in the first 60% of the file can be an intro.
// Unnamed "Chapter 01" markers are segments of the episode, and anything near
// the end is credits.
function chapterRange(chapters, duration) {
  const matches = (Array.isArray(chapters) ? chapters : []).filter((chapter) => {
    const title = chapter?.title
    const start = chapter?.start_time
    const end = chapter?.end_time
    return typeof title === "string" && INTRO_TITLE.test(title) && !END_TITLES.test(title) &&
      Number.isFinite(start) && Number.isFinite(end) &&
      start >= 0 && start < duration * 0.6 && end > start && end <= duration &&
      end - start <= MAX_INTRO_SECONDS
  })
  if (!matches.length) return null

  const first = matches.reduce((earliest, chapter) => chapter.start_time < earliest.start_time ? chapter : earliest)
  return { start: first.start_time, end: first.end_time, source: "chapter" }
}

// The last three seconds of an intro are not worth a button: a seek that lands
// inside them looks like the click did nothing.
export function introSkipVisible({ range, position, dismissed = false } = {}) {
  if (!range || dismissed) return false
  if (!Number.isFinite(position)) return false

  return position >= range.start - 2 && position < range.end - 3
}
