import assert from "node:assert/strict"
import test from "node:test"
import { element, loadController, settle } from "./support/stimulus_harness.mjs"

function episodeRow(season, episode) {
  const button = element("button", { data: { season, episode, title: `Episode ${episode}` }, attrs: { "aria-expanded": "false" } })
  const chevron = element("span")
  button.append(chevron)
  const content = element("div")
  const drawer = element("div", { className: "episode__drawer hidden", children: [content] })
  const row = element("div", { className: "episode", children: [button, drawer] })
  return { row, button, chevron, drawer, content }
}

function setup() {
  const loaded = loadController("episode_picker_controller.js", { exportName: "EpisodePickerController" })
  const rows = [episodeRow(1, 1), episodeRow(1, 2)]
  const list = element("div", { children: rows.map((row) => row.row) })
  loaded.document.body.append(list)
  const controller = new loaded.Controller(list)
  controller.urlValue = "/content/show/tt0903747/episode_streams"
  controller.episodeTargets = rows.map((row) => row.row)
  controller.drawerTargets = rows.map((row) => row.drawer)
  controller.drawerContentTargets = rows.map((row) => row.content)
  controller.chevronTargets = rows.map((row) => row.chevron)
  controller.connect()

  // Hold the request open until the test answers it.
  let answer
  loaded.harness.respond = () => new Promise((resolve, reject) => { answer = { resolve, reject } })
  const open = (row) => controller.toggle({ currentTarget: row.button })
  const reply = (response) => answer.resolve({ ok: true, status: 200, redirected: false, text: async () => "", ...response })
  const fail = (error) => answer.reject(error)
  return { ...loaded, controller, rows, open, reply, fail }
}

test("an opened episode shows the same placeholder the page renders, then its releases", async () => {
  const { harness, rows, open, reply } = setup()

  const pending = open(rows[1])
  assert.equal(rows[1].drawer.classList.contains("hidden"), false)
  assert.equal(rows[1].button.getAttribute("aria-expanded"), "true")
  assert.match(rows[1].content.innerHTML, /Loading sources/)
  assert.match(rows[1].content.innerHTML, /border-t-iris-500/)
  assert.doesNotMatch(rows[1].content.innerHTML, /sv-accent|sv-text-muted|Loading streams/)

  reply({ text: async () => "<div>RELEASES</div>" })
  await pending

  assert.equal(harness.requests[0].url, "/content/show/tt0903747/episode_streams?season=1&episode=2")
  assert.equal(rows[1].content.innerHTML, "<div>RELEASES</div>")
})

// fetch follows redirects: an expired session answers the drawer request with
// the whole sign-in page and status 200.
test("a redirected response is never injected into the drawer", async () => {
  const { rows, open, reply } = setup()

  const pending = open(rows[0])
  reply({ redirected: true, url: "/users/sign_in", text: async () => "<html><body>SIGN IN PAGE</body></html>" })
  await pending

  assert.doesNotMatch(rows[0].content.innerHTML, /SIGN IN PAGE/)
  assert.match(rows[0].content.innerHTML, /Could not load sources/)
  assert.match(rows[0].content.innerHTML, /Reload the page/)
})

test("a title blocked for the account says so", async () => {
  const { rows, open, reply } = setup()

  const pending = open(rows[0])
  reply({ ok: false, status: 403 })
  await pending

  assert.match(rows[0].content.innerHTML, /This title is not available for this account\./)
})

test("a server error and a network failure both leave a message that can be retried", async () => {
  const first = setup()
  const failing = first.open(first.rows[0])
  first.reply({ ok: false, status: 500, text: async () => "<html>ERROR PAGE</html>" })
  await failing
  assert.match(first.rows[0].content.innerHTML, /Could not load sources\. Close this episode and open it again to retry\./)
  assert.doesNotMatch(first.rows[0].content.innerHTML, /ERROR PAGE/)

  const second = setup()
  const offline = second.open(second.rows[0])
  second.fail(new TypeError("Failed to fetch"))
  await offline
  await settle()
  assert.match(second.rows[0].content.innerHTML, /Could not load sources\. Close this episode and open it again to retry\./)
})

test("opening another episode closes the previous one", async () => {
  const { rows, open, reply } = setup()

  const first = open(rows[0])
  reply({})
  await first
  const second = open(rows[1])
  reply({})
  await second

  assert.ok(rows[0].drawer.classList.contains("hidden"))
  assert.equal(rows[0].button.getAttribute("aria-expanded"), "false")
  assert.equal(rows[1].drawer.classList.contains("hidden"), false)
})
