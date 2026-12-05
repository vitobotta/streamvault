require 'rails_helper'

RSpec.describe "Library", type: :request do
  let(:user) { create(:user) }

  describe "GET /library" do
    it "requires authentication" do
      get library_index_path

      expect(response).to redirect_to(new_user_session_path)
    end

    it "shows only the current user's library entries" do
      other_user = create(:user)
      visible = create(:collection_entry, user: user, title: "VISIBLE_LIBRARY_TITLE")
      create(:collection_entry, :wishlist, user: user, title: "HIDDEN_WISHLIST_TITLE")
      create(:collection_entry, user: other_user, title: "OTHER_USER_TITLE")
      sign_in user

      get library_index_path

      expect(response).to have_http_status(:ok)
      expect(response.body).to include(visible.title)
      expect(response.body).not_to include("HIDDEN_WISHLIST_TITLE", "OTHER_USER_TITLE")
    end

    it "offers the details preview on library cards" do
      entry = create(:collection_entry, user: user, content_type: :show, title: "SHOW_TITLE")
      sign_in user

      get library_index_path

      card = Nokogiri::HTML(response.body).at_css("article.poster-card")
      expect(card["data-content-preview-url-value"]).to eq(content_preview_path(type: "show", imdb_id: entry.imdb_id))
      expect(card.at_css("button.card-action--info")).to be_present
    end

    it "filters by content type" do
      create(:collection_entry, user: user, content_type: :movie, title: "MOVIE_TITLE")
      create(:collection_entry, user: user, content_type: :show, title: "SHOW_TITLE")
      sign_in user

      get library_index_path, params: { type: "movie" }

      expect(response.body).to include("MOVIE_TITLE")
      expect(response.body).not_to include("SHOW_TITLE")
    end

    it "renders the watched toggle on movie cards" do
      entry = create(:collection_entry, user: user, content_type: :movie, title: "MOVIE_TITLE")
      create(:playback_progress, :movie, user: user, imdb_id: entry.imdb_id, completed: true)
      sign_in user

      get library_index_path

      expect(response.body).to include("Mark MOVIE_TITLE unwatched")
    end

    it "leaves series cards without a single watched toggle" do
      create(:collection_entry, :show, user: user, title: "SHOW_TITLE")
      sign_in user

      get library_index_path

      expect(response.body).not_to include("Mark SHOW_TITLE")
      expect(response.body).not_to include("data-series-card-progress")
    end

    it "shows persisted episode progress on series cards without a catalogue lookup" do
      entry = create(:collection_entry, :show, user: user, imdb_id: "tt0903747", title: "SHOW_TITLE",
        series_total_episodes: 3)
      create(:playback_progress, :episode, user: user, imdb_id: entry.imdb_id, season_number: 1, episode_number: 1, completed: true)
      create(:playback_progress, :episode, user: user, imdb_id: entry.imdb_id, season_number: 1, episode_number: 2, completed: true)
      sign_in user

      get library_index_path

      expect(response.body).to include("data-series-card-progress")
      expect(Nokogiri::HTML(response.body).text.squish).to include("2 of 3 episodes watched")
      expect(response.body).to include('style="width: 67%"')
      expect(WebMock).not_to have_requested(:get, %r{v3-cinemeta\.strem\.io/meta/})
    end

    it "does not fetch episode totals when a series card has no persisted count" do
      entry = create(:collection_entry, :show, user: user, imdb_id: "tt0903747", title: "SHOW_TITLE")
      create(:playback_progress, :episode, user: user, imdb_id: entry.imdb_id, season_number: 1, episode_number: 1, completed: true)
      sign_in user

      get library_index_path

      expect(response).to have_http_status(:ok)
      expect(response.body).to include("SHOW_TITLE")
      expect(response.body).not_to include("data-series-card-progress")
      expect(WebMock).not_to have_requested(:get, %r{v3-cinemeta\.strem\.io/meta/})
    end
  end

  describe "PATCH /collection" do
    before { sign_in user }

    it "creates library membership and returns its state" do
      expect {
        patch collection_path,
          params: {
            state: "library",
            collection_entry: { content_type: "movie", imdb_id: "tt1375666", title: "Inception", year: 2010 }
          },
          headers: { "Accept" => "application/json" }
      }.to change(CollectionEntry, :count).by(1)

      expect(response).to have_http_status(:ok)
      expect(response.parsed_body).to include("state" => "library")
    end

    def toggle(list, active, imdb_id, **details)
      patch collection_path,
        params: { list: list, active: active, collection_entry: { imdb_id: imdb_id, **details } },
        headers: { "Accept" => "application/json" }
    end

    it "adds to the library without taking the title off the wishlist" do
      entry = create(:collection_entry, :wishlist, user: user, imdb_id: "tt1375666")

      expect { toggle("library", true, entry.imdb_id) }.not_to change(CollectionEntry, :count)

      expect(response.parsed_body).to include("library" => true, "wishlist" => true)
      expect(entry.reload).to be_library
      expect(entry).to be_wishlist
    end

    it "adds to the wishlist without taking the title out of the library" do
      entry = create(:collection_entry, :library, user: user, imdb_id: "tt1375666")

      toggle("wishlist", "true", entry.imdb_id)

      expect(response.parsed_body).to include("library" => true, "wishlist" => true)
      expect(entry.reload).to be_library
      expect(entry).to be_wishlist
    end

    it "creates the entry when a title is first added to one list" do
      expect {
        toggle("wishlist", true, "tt1375666", content_type: "movie", title: "Inception", year: 2010)
      }.to change(CollectionEntry, :count).by(1)

      entry = user.collection_entries.find_by!(imdb_id: "tt1375666")
      expect(entry).to have_attributes(in_wishlist: true, in_library: false, title: "Inception")
      expect(response.parsed_body).to include("library" => false, "wishlist" => true)
    end

    it "removes one list and keeps the other" do
      entry = create(:collection_entry, :both_lists, user: user, imdb_id: "tt1375666")

      expect { toggle("library", false, entry.imdb_id) }.not_to change(CollectionEntry, :count)

      expect(response.parsed_body).to include("library" => false, "wishlist" => true)
      expect(entry.reload).not_to be_library
      expect(entry).to be_wishlist
    end

    it "deletes the entry when its last list is removed" do
      entry = create(:collection_entry, :wishlist, user: user, imdb_id: "tt1375666")

      expect { toggle("wishlist", false, entry.imdb_id) }.to change(CollectionEntry, :count).by(-1)

      expect(response.parsed_body).to include("library" => false, "wishlist" => false, "state" => "none")
    end

    it "answers removal of a title on no list without creating one" do
      expect { toggle("library", false, "tt1375666") }.not_to change(CollectionEntry, :count)
      expect(response).to have_http_status(:ok)
      expect(response.parsed_body).to include("library" => false, "wishlist" => false)
    end

    it "rejects an unknown list or a missing flag" do
      toggle("archive", true, "tt1375666")
      expect(response).to have_http_status(:unprocessable_content)

      toggle("library", "", "tt1375666")
      expect(response).to have_http_status(:unprocessable_content)
      expect(CollectionEntry.count).to eq(0)
    end

    it "removes a card from its own list only" do
      entry = create(:collection_entry, :both_lists, user: user, imdb_id: "tt1375666")

      patch collection_path,
        params: { list: "wishlist", active: false, collection_entry: { imdb_id: entry.imdb_id } },
        headers: { "HTTP_REFERER" => wishlist_index_path }

      expect(response).to redirect_to(wishlist_index_path)
      expect(entry.reload).to be_library
      expect(entry).not_to be_wishlist
    end

    it "moves a wishlist entry without creating a duplicate" do
      entry = create(:collection_entry, :wishlist, user: user, imdb_id: "tt1375666")

      expect {
        patch collection_path,
          params: { state: "library", collection_entry: { imdb_id: entry.imdb_id } },
          headers: { "Accept" => "application/json" }
      }.not_to change(CollectionEntry, :count)

      expect(entry.reload).to be_library
      # The legacy state form is an exclusive move.
      expect(entry).not_to be_wishlist
    end

    it "removes membership" do
      entry = create(:collection_entry, user: user)

      expect {
        patch collection_path,
          params: { state: "none", collection_entry: { imdb_id: entry.imdb_id } },
          headers: { "Accept" => "application/json" }
      }.to change(CollectionEntry, :count).by(-1)
    end

    it "never mutates another user's entry" do
      other_entry = create(:collection_entry, user: create(:user), imdb_id: "tt1375666")

      patch collection_path,
        params: {
          state: "wishlist",
          collection_entry: { content_type: "movie", imdb_id: other_entry.imdb_id, title: "Own copy" }
        },
        headers: { "Accept" => "application/json" }

      expect(other_entry.reload).to be_library
      expect(user.collection_entries.find_by!(imdb_id: other_entry.imdb_id)).to be_wishlist
    end

    it "rejects unknown states" do
      patch collection_path,
        params: { state: "archived", collection_entry: { imdb_id: "tt1375666" } },
        headers: { "Accept" => "application/json" }

      expect(response).to have_http_status(:unprocessable_content)
    end
  end
end
