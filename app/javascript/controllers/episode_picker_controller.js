import { Controller } from "@hotwired/stimulus"

// Every open fetches again, so reopening the drawer is the retry.
const LOAD_FAILED = "Could not load sources. Close this episode and open it again to retry."

// Static copy only, never response data.
const message = (html) => `<p class="text-sm text-gold-400">${html}</p>`

export default class extends Controller {
  static targets = ["episode", "drawer", "drawerContent", "chevron"]
  static values = { url: String }

  connect() {
    this.openEpisode = null
  }

  async toggle(event) {
    const button = event.currentTarget
    const season = button.dataset.season
    const episode = button.dataset.episode
    const index = this.episodeTargets.findIndex(el => el.contains(button))
    const episodeEl = this.episodeTargets[index]
    const drawer = this.drawerTargets[index]
    const drawerContent = this.drawerContentTargets[index]
    const chevron = this.chevronTargets[index]
    const setExpanded = (value) => button.setAttribute("aria-expanded", String(value))

    // If this episode is already open, close it
    if (this.openEpisode === index) {
      drawer.classList.add("hidden")
      chevron.style.transform = ""
      setExpanded(false)
      this.openEpisode = null
      return
    }

    // Close any previously open episode
    if (this.openEpisode !== null) {
      const prevDrawer = this.drawerTargets[this.openEpisode]
      const prevChevron = this.chevronTargets[this.openEpisode]
      const prevTrigger = prevDrawer.parentElement?.querySelector("button")
      prevDrawer.classList.add("hidden")
      prevChevron.style.transform = ""
      prevTrigger?.setAttribute("aria-expanded", "false")
    }

    // Open this episode
    drawer.classList.remove("hidden")
    chevron.style.transform = "rotate(180deg)"
    setExpanded(true)
    this.openEpisode = index

    // Fetch streams
    // SECURITY INVARIANT: the response injected below comes from the
    // content#episode_streams ERB partial, which must use ERB
    // auto-escaping (<%= %>) for all stream metadata.  Never introduce
    // raw/html_safe on stream[:title]/[:name]/[:filename] in that
    // partial - this innerHTML sink would turn it into an XSS vector.
    // Same markup as the placeholder content/show.html.erb renders in a
    // closed drawer, so the copy does not flip on the first click.
    drawerContent.innerHTML = `
      <div class="flex items-center gap-2.5 text-sm text-ink-300">
        <span class="h-4 w-4 rounded-full border-2 border-white/15 border-t-iris-500 animate-spin"></span>
        Loading sources
      </div>
    `

    try {
      const params = new URLSearchParams({
        season: season,
        episode: episode,
      })
      const response = await fetch(`${this.urlValue}?${params}`, {
        headers: { "Accept": "text/html" }
      })

      // A redirect (expired session, invalid id) would hand us a whole page.
      // An empty href reloads this page, which then goes through sign-in and
      // comes back here rather than to the fragment URL.
      if (response.redirected) {
        drawerContent.innerHTML = message('Could not load sources. Your session may have ended. <a href="" class="underline underline-offset-2">Reload the page</a>')
      } else if (response.status === 403) {
        drawerContent.innerHTML = message("This title is not available for this account.")
      } else if (response.ok) {
        drawerContent.innerHTML = await response.text()
      } else {
        drawerContent.innerHTML = message(LOAD_FAILED)
      }
    } catch (e) {
      drawerContent.innerHTML = message(LOAD_FAILED)
    }
  }
}
