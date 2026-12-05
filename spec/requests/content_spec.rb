require 'rails_helper'

RSpec.describe "Content", type: :request do
  let(:user) { create(:user) }

  def stub_show_metadata(videos: nil)
    videos ||= [
      { "id" => "tt0903747:1:1", "season" => 1, "episode" => 1, "name" => "Pilot", "released" => "2008-01-20" },
      { "id" => "tt0903747:1:2", "season" => 1, "episode" => 2, "name" => "Cat's in the Bag...", "released" => "2008-01-27" }
    ]
    stub_request(:get, "https://v3-cinemeta.strem.io/meta/series/tt0903747.json")
      .to_return(
        status: 200,
        body: {
          "meta" => {
            "id" => "tt0903747",
            "name" => "Breaking Bad",
            "year" => "2008",
            "videos" => videos
          }
        }.to_json,
        headers: { "Content-Type" => "application/json" }
      )
  end

  around do |ex|
    ENV["STREAM_PROVIDER"] = "torrentio"
    ex.run
    ENV.delete("STREAM_PROVIDER")
  end
  describe "GET /content/:type/:imdb_id" do
    context "when not authenticated" do
      it "redirects to login" do
        get content_path(type: "movie", imdb_id: "tt1375666")
        expect(response).to redirect_to(new_user_session_path)
      end
    end

    context "when authenticated" do
      before { sign_in user }

      it "returns success" do
        stub_request(:get, "https://v3-cinemeta.strem.io/meta/movie/tt1375666.json")
          .to_return(
            status: 200,
            body: { "meta" => { "id" => "tt1375666", "name" => "Inception", "year" => "2010" } }.to_json,
            headers: { 'Content-Type' => 'application/json' }
          )

        stub_request(:get, %r{torrentio\.strem\.fun/([^/]+/)?stream/movie/tt1375666\.json})
          .to_return(status: 200, body: { "streams" => [] }.to_json, headers: { 'Content-Type' => 'application/json' })

        get content_path(type: "movie", imdb_id: "tt1375666")
        expect(response).to have_http_status(:ok)
        expect(response.body).to include('data-controller="page-loader"')
        expect(response.body).not_to include('data-controller="stream-loading"')
      end

      it "shows series watched when every released episode is complete" do
        create(:playback_progress, :episode, user: user, imdb_id: "tt0903747", season_number: 1, episode_number: 1, completed: true)
        create(:playback_progress, :episode, user: user, imdb_id: "tt0903747", season_number: 1, episode_number: 2, completed: true)
        stub_show_metadata

        get content_path(type: "show", imdb_id: "tt0903747")

        expect(response.body).to include("Series watched")
        expect(response.body).to include("Season watched")
        expect(response.body).to include("Season 1, watched")
        expect(response.body).to include("data-series-progress")
        expect(Nokogiri::HTML(response.body).text.squish).to include("2 of 2 episodes watched")
        expect(response.body).not_to include("Continue S01E01")
      end

      it "offers to mark a partially watched series watched" do
        create(:playback_progress, :episode, user: user, imdb_id: "tt0903747", season_number: 1, episode_number: 1, completed: true)
        stub_show_metadata

        get content_path(type: "show", imdb_id: "tt0903747")

        expect(response.body).to include("Mark series watched")
        expect(response.body).to include("Mark season watched")
        expect(response.body).not_to include("Season 1, watched")
        expect(response.body).to include("Season 1, 1 of 2 episodes watched")
        expect(response.body).to include("1/2")
        expect(response.body).to include("data-series-progress")
        expect(response.body).to include("aria-valuenow=\"1\"")
        expect(response.body).to include("aria-valuemax=\"2\"")
      end

      it "marks a completed season on its tab while the series is still partial" do
        entry = create(:collection_entry, :show, user: user, imdb_id: "tt0903747")
        create(:playback_progress, :episode, user: user, imdb_id: "tt0903747", season_number: 1, episode_number: 1, completed: true)
        create(:playback_progress, :episode, user: user, imdb_id: "tt0903747", season_number: 1, episode_number: 2, completed: true)
        stub_show_metadata(videos: [
          { "id" => "tt0903747:1:1", "season" => 1, "episode" => 1, "name" => "Pilot", "released" => "2008-01-20" },
          { "id" => "tt0903747:1:2", "season" => 1, "episode" => 2, "name" => "Cat's in the Bag...", "released" => "2008-01-27" },
          { "id" => "tt0903747:2:1", "season" => 2, "episode" => 1, "name" => "Seven Thirty-Seven", "released" => "2009-03-08" },
          { "id" => "tt0903747:2:2", "season" => 2, "episode" => 2, "name" => "Grilled", "released" => Date.tomorrow.iso8601 }
        ])

        get content_path(type: "show", imdb_id: "tt0903747")

        expect(response.body).to include("Mark series watched")
        expect(response.body).to include("Season 1, watched")
        expect(response.body).not_to include("Season 2, watched")
        expect(response.body).not_to include("0/1")
        expect(response.body).to include("aria-valuenow=\"2\"")
        expect(response.body).to include("aria-valuemax=\"3\"")
        expect(Nokogiri::HTML(response.body).text.squish).to include("2 of 3 episodes watched")
        expect(entry.reload.series_total_episodes).to eq(3)
        expect(entry.series_total_episodes_synced_at).to be_present
      end

      it "does not count an episode with no air date" do
        entry = create(:collection_entry, :show, user: user, imdb_id: "tt0903747")
        stub_show_metadata(videos: [
          { "id" => "tt0903747:1:1", "season" => 1, "episode" => 1, "name" => "Pilot", "released" => "2008-01-20" },
          { "id" => "tt0903747:2:1", "season" => 2, "episode" => 1, "name" => "TBA", "released" => nil }
        ])

        get content_path(type: "show", imdb_id: "tt0903747")

        expect(Nokogiri::HTML(response.body).text.squish).to include("0 of 1 episodes watched")
        expect(entry.reload.series_total_episodes).to eq(1)
        # The drawer stores the same label the player and the series actions use.
        expect(response.body).to include("Breaking Bad S01E01")
      end

      it "keeps a stored series total when the catalogue fails" do
        entry = create(:collection_entry, :show, user: user, imdb_id: "tt0903747", series_total_episodes: 62)
        stub_request(:get, "https://v3-cinemeta.strem.io/meta/series/tt0903747.json").to_return(status: 500)

        get content_path(type: "show", imdb_id: "tt0903747")

        expect(entry.reload.series_total_episodes).to eq(62)
      end

      it "keeps a stored series total when a successful catalogue response has no episodes" do
        entry = create(:collection_entry, :show, user: user, imdb_id: "tt0903747", series_total_episodes: 62)
        stub_show_metadata(videos: [])

        get content_path(type: "show", imdb_id: "tt0903747")

        expect(entry.reload.series_total_episodes).to eq(62)
      end

      it "shows the watched state for a completed movie" do
        create(:playback_progress, :movie, user: user, imdb_id: "tt1375666", completed: true)
        stub_request(:get, "https://v3-cinemeta.strem.io/meta/movie/tt1375666.json")
          .to_return(
            status: 200,
            body: { "meta" => { "id" => "tt1375666", "name" => "Inception", "year" => "2010" } }.to_json,
            headers: { 'Content-Type' => 'application/json' }
          )
        stub_request(:get, %r{torrentio\.strem\.fun/([^/]+/)?stream/movie/tt1375666\.json})
          .to_return(status: 200, body: { "streams" => [] }.to_json, headers: { 'Content-Type' => 'application/json' })

        get content_path(type: "movie", imdb_id: "tt1375666")

        expect(response.body).to include("Mark this film unwatched")
      end

      it "rejects an invalid imdb_id format (SEC-09)" do
        get content_path(type: "movie", imdb_id: "not_an_imdb_id")
        expect(response).to redirect_to(root_path)
        expect(flash[:alert]).to eq("Invalid content ID.")
      end

      it "rejects an invalid type format (SEC-09)" do
        get content_path(type: "invalid", imdb_id: "tt1375666")
        expect(response).to redirect_to(root_path)
        expect(flash[:alert]).to eq("Invalid content type.")
      end
    end
  end

  describe "GET /content/show/:imdb_id continue button" do
    before { sign_in user }

    let(:show_id) { "tt0903747" }

    before do
      stub_request(:get, "https://v3-cinemeta.strem.io/meta/series/#{show_id}.json")
        .to_return(
          status: 200,
          body: {
            "meta" => {
              "id" => show_id,
              "name" => "Breaking Bad",
              "videos" => [
                { "season" => 1, "episode" => 1, "name" => "Pilot", "released" => "2008-01-20" },
                { "season" => 1, "episode" => 2, "name" => "Cat's in the Bag...", "released" => "2008-01-27" }
              ]
            }
          }.to_json,
          headers: { "Content-Type" => "application/json" }
        )
    end

    it "starts playback at the episode the player would resume" do
      create(:playback_progress, :episode, user: user, imdb_id: show_id, season_number: 1, episode_number: 1,
        title: "Breaking Bad S01E01", progress_seconds: 2_000, duration_seconds: 2_900, watched_at: 3.days.ago)
      create(:playback_progress, :episode, user: user, imdb_id: show_id, season_number: 1, episode_number: 2,
        title: "Breaking Bad S01E02", progress_seconds: 600, duration_seconds: 2_900, watched_at: 1.hour.ago)

      get content_path(type: "show", imdb_id: show_id)

      expect(response).to have_http_status(:ok)
      href = ERB::Util.html_escape(resume_streaming_index_path(type: "show", imdb_id: show_id))
      expect(response.body).to include(%(href="#{href}"))
      expect(response.body).to include("Continue S01E02")
      expect(response.body).not_to include("Continue S01E01")
    end

    it "has no continue button before any episode has been watched" do
      get content_path(type: "show", imdb_id: show_id)

      expect(response).to have_http_status(:ok)
      expect(response.body).not_to include("Continue S")
    end
  end

  describe "GET /content/:type/:imdb_id/preview" do
    def stub_movie_metadata
      stub_request(:get, "https://v3-cinemeta.strem.io/meta/movie/tt1375666.json")
        .to_return(
          status: 200,
          body: {
            "meta" => {
              "id" => "tt1375666",
              "name" => "Inception",
              "year" => "2010",
              "poster" => "https://images.metahub.space/poster/medium/tt1375666/img",
              "description" => "A thief who steals corporate secrets through dream-sharing technology.",
              "genres" => %w[Action Sci-Fi],
              "cast" => [ "Leonardo DiCaprio", "Joseph Gordon-Levitt" ],
              "runtime" => "148 min",
              "imdbRating" => "8.8"
            }
          }.to_json,
          headers: { "Content-Type" => "application/json" }
        )
    end

    it "redirects to login when not authenticated" do
      get content_preview_path(type: "movie", imdb_id: "tt1375666")
      expect(response).to redirect_to(new_user_session_path)
    end

    context "when authenticated" do
      before { sign_in user }

      it "renders the film details without the layout or any stream lookup" do
        stub_movie_metadata

        get content_preview_path(type: "movie", imdb_id: "tt1375666")

        expect(response).to have_http_status(:ok)
        body = response.body
        text = Nokogiri::HTML(body).text.squish
        expect(body).not_to include("<html")
        expect(body).to include("data-content-preview-body")
        expect(body).to include("poster/medium/tt1375666")
        expect(text).to include("Inception", "Film", "2010", "148 min", "Action, Sci-Fi", "IMDb 8.8")
        expect(text).to include("A thief who steals corporate secrets")
        expect(text).to include("Cast Leonardo DiCaprio, Joseph Gordon-Levitt")
        expect(body).to include(%(href="#{content_path(type: "movie", imdb_id: "tt1375666")}"))
        expect(text).to include("More details")
        # Streams stay on the full page: WebMock would raise on any provider call.
        expect(WebMock).not_to have_requested(:get, /torrentio|comet|aiostreams/)
        expect(body).not_to include("Play", "sources")
      end

      it "renders series details with the season count and no episode list" do
        stub_show_metadata

        get content_preview_path(type: "show", imdb_id: "tt0903747")

        expect(response).to have_http_status(:ok)
        text = Nokogiri::HTML(response.body).text.squish
        expect(text).to include("Breaking Bad", "Series", "1 season")
        expect(text).not_to include("Pilot")
        expect(response.body).not_to include("S01E01", "data-episode-picker-target")
      end

      it "shows the current collection state on the library and wishlist toggles" do
        create(:collection_entry, :library, user: user, imdb_id: "tt1375666")
        stub_movie_metadata

        get content_preview_path(type: "movie", imdb_id: "tt1375666")

        doc = Nokogiri::HTML(response.body)
        actions = doc.at_css("[data-collection-actions]")
        library = actions.at_css("[data-toggle-button-state-value='library']")
        wishlist = actions.at_css("[data-toggle-button-state-value='wishlist']")
        expect(library["data-toggle-button-active-value"]).to eq("true")
        expect(library["aria-pressed"]).to eq("true")
        expect(library.text.squish).to eq("In library")
        expect(wishlist["data-toggle-button-active-value"]).to eq("false")
        expect(library["data-toggle-button-url-value"]).to eq(collection_path)
        expect(Rack::Utils.parse_nested_query(library["data-toggle-button-params-value"])["collection_entry"])
          .to include("imdb_id" => "tt1375666", "content_type" => "movie", "title" => "Inception", "year" => "2010")
      end

      it "shows both toggles active for a title on both lists" do
        create(:collection_entry, :both_lists, user: user, imdb_id: "tt1375666")
        stub_movie_metadata

        get content_preview_path(type: "movie", imdb_id: "tt1375666")

        doc = Nokogiri::HTML(response.body)
        %w[library wishlist].each do |list|
          expect(doc.at_css("[data-toggle-button-state-value='#{list}']")["aria-pressed"]).to eq("true")
        end
      end

      it "does not reflect another user's collection" do
        create(:collection_entry, :wishlist, user: create(:user), imdb_id: "tt1375666")
        stub_movie_metadata

        get content_preview_path(type: "movie", imdb_id: "tt1375666")

        wishlist = Nokogiri::HTML(response.body).at_css("[data-toggle-button-state-value='wishlist']")
        expect(wishlist["data-toggle-button-active-value"]).to eq("false")
      end

      it "answers a bad gateway with a link to the full page when metadata fails" do
        stub_request(:get, "https://v3-cinemeta.strem.io/meta/movie/tt1375666.json").to_return(status: 500)

        get content_preview_path(type: "movie", imdb_id: "tt1375666")

        expect(response).to have_http_status(:bad_gateway)
        expect(response.body).to include("data-content-preview-body", "Details are unavailable right now.")
        expect(response.body).to include(%(href="#{content_path(type: "movie", imdb_id: "tt1375666")}"))
        expect(response.body).not_to include("data-collection-actions")
      end

      it "rejects an invalid content type" do
        get content_preview_path(type: "episode", imdb_id: "tt1375666")
        expect(response).to redirect_to(root_path)
      end
    end
  end

  describe "GET /content/:type/:imdb_id/status" do
    let(:other_user) { create(:user) }

    before { sign_in user }

    it "returns the current user's unified collection state" do
      create(:collection_entry, :wishlist, user: user, imdb_id: "tt1375666")

      get content_status_path(type: "movie", imdb_id: "tt1375666")

      expect(response).to have_http_status(:ok)
      expect(response.media_type).to eq("application/json")
      expect(response.parsed_body).to eq("library" => false, "wishlist" => true, "state" => "wishlist")
    end

    it "reports a title on both lists" do
      create(:collection_entry, :both_lists, user: user, imdb_id: "tt1375666")

      get content_status_path(type: "movie", imdb_id: "tt1375666")

      expect(response.parsed_body).to include("library" => true, "wishlist" => true)
    end

    it "does not expose another user's membership" do
      create(:collection_entry, user: other_user, imdb_id: "tt1375666")

      get content_status_path(type: "movie", imdb_id: "tt1375666")

      expect(response).to have_http_status(:ok)
      expect(response.parsed_body).to eq("library" => false, "wishlist" => false, "state" => "none")
    end

    it "rejects an invalid imdb_id" do
      get content_status_path(type: "movie", imdb_id: "not_an_imdb_id")
      expect(response).to redirect_to(root_path)
    end

    it "rejects an invalid imdb_id with JSON 400" do
      get content_status_path(type: "movie", imdb_id: "not_an_imdb_id"),
          headers: { "Accept" => "application/json" }
      expect(response).to have_http_status(:bad_request)
    end
  end

  describe "an account with no way to play" do
    before do
      sign_in user
      stub_request(:get, "https://v3-cinemeta.strem.io/meta/movie/tt1375666.json")
        .to_return(status: 200, body: { "meta" => { "id" => "tt1375666", "name" => "Inception", "year" => "2010" } }.to_json,
                   headers: { "Content-Type" => "application/json" })
      stub_show_metadata
    end

    let!(:provider_lookup) do
      stub_request(:get, %r{torrentio\.strem\.fun})
        .to_return(status: 200, body: { "streams" => [ { "title" => "Inception.2010.1080p.mkv", "infoHash" => "abc" } ] }.to_json,
                   headers: { "Content-Type" => "application/json" })
    end

    it "says a key is missing on a film page instead of listing releases that cannot be played" do
      get content_path(type: "movie", imdb_id: "tt1375666")

      expect(response.body).to include("Streaming needs a debrid API key")
      expect(response.body).not_to include('name="selection"')
      expect(provider_lookup).not_to have_been_requested
    end

    it "says the same in an episode's source list" do
      get episode_streams_path(type: "show", imdb_id: "tt0903747", season: 1, episode: 1)

      expect(response.body).to include("Streaming needs a debrid API key")
      expect(provider_lookup).not_to have_been_requested
    end

    it "lists releases once the account has a key" do
      user.update!(realdebrid_api_key: "rd_key_for_listing")
      listing = stub_request(:get, %r{torrentio\.strem\.fun/realdebrid=rd_key_for_listing/stream/movie/tt1375666\.json})
        .to_return(status: 200, headers: { "Content-Type" => "application/json" }, body: { "streams" => [
          { "title" => "Inception.2010.1080p.mkv", "url" => "https://torrentio.strem.fun/resolve/realdebrid/rd_key_for_listing/abc/null/0/Inception.mkv" }
        ] }.to_json)

      get content_path(type: "movie", imdb_id: "tt1375666")

      expect(listing).to have_been_requested
      expect(response.body).not_to include("Streaming needs a debrid API key")
      expect(response.body).to include('name="selection"')
      expect(response.body).not_to include("rd_key_for_listing")
    end
  end

  describe "GET /content/:type/:imdb_id/episode_streams" do
    before { sign_in user }

    it "rejects an invalid imdb_id (SEC-09)" do
      get episode_streams_path(type: "show", imdb_id: "not_an_imdb_id", season: 1, episode: 1)
      expect(response).to redirect_to(root_path)
    end
  end
end
