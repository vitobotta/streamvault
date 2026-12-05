# frozen_string_literal: true

require "rails_helper"

RSpec.describe NavigationHelper, type: :helper do
  let(:origin) { helper.request.base_url }

  def back_link_from(referer)
    helper.request.env["HTTP_REFERER"] = referer
    helper.content_back_link
  end

  def query_of(path)
    Rack::Utils.parse_query(URI.parse(path).query.to_s)
  end

  describe "#content_back_link" do
    it "falls back to home without a referer" do
      expect(back_link_from(nil)).to eq([ root_path, "Back to home" ])
    end

    it "returns to the search with its query, page and page size" do
      path, label = back_link_from("#{origin}/search?q=the+matrix&page=2&per_page=50&utf8=x")

      expect(label).to eq("Back to search")
      expect(URI.parse(path).path).to eq(search_index_path)
      expect(query_of(path)).to eq("q" => "the matrix", "page" => "2", "per_page" => "50")
    end

    it "returns to a bare search page when the referer has no query" do
      expect(back_link_from("#{origin}/search")).to eq([ search_index_path, "Back to search" ])
    end

    it "returns to the library with its type filter and page" do
      path, label = back_link_from("#{origin}/library?type=show&page=3&per_page=100&q=ignored")

      expect(label).to eq("Back to library")
      expect(URI.parse(path).path).to eq(library_index_path)
      expect(query_of(path)).to eq("type" => "show", "page" => "3", "per_page" => "100")
    end

    it "returns to the wishlist with its type filter and page" do
      path, label = back_link_from("#{origin}/wishlist?type=movie&page=2")

      expect(label).to eq("Back to wishlist")
      expect(URI.parse(path).path).to eq(wishlist_index_path)
      expect(query_of(path)).to eq("type" => "movie", "page" => "2")
    end

    it "returns to the watch history with its page and drops other filters" do
      path, label = back_link_from("#{origin}/watch_history?page=4&per_page=50&type=movie")

      expect(label).to eq("Back to history")
      expect(URI.parse(path).path).to eq(watch_history_index_path)
      expect(query_of(path)).to eq("page" => "4", "per_page" => "50")
    end

    it "returns to the playlist the title was opened from" do
      expect(back_link_from("#{origin}/playlists/42")).to eq([ playlist_path(42), "Back to playlist" ])
    end

    it "returns to the playlists index" do
      expect(back_link_from("#{origin}/playlists?page=2")).to eq([ playlists_path, "Back to playlists" ])
    end

    it "falls back to home from another title page or the player" do
      expect(back_link_from("#{origin}/content/show/tt0903747?season=2")).to eq([ root_path, "Back to home" ])
      expect(back_link_from("#{origin}/streaming/play")).to eq([ root_path, "Back to home" ])
    end

    it "ignores a referer from another host, even when its path names a list page" do
      expect(back_link_from("https://evil.example/search?q=matrix")).to eq([ root_path, "Back to home" ])
      expect(back_link_from("http://evil.example/library?type=show")).to eq([ root_path, "Back to home" ])
    end

    it "ignores a referer from another port or scheme of the same host" do
      host = helper.request.host

      expect(back_link_from("http://#{host}:8080/search?q=matrix")).to eq([ root_path, "Back to home" ])
      expect(back_link_from("https://#{host}/search?q=matrix")).to eq([ root_path, "Back to home" ])
    end

    it "does not match a list route that only appears inside the path or query" do
      expect(back_link_from("#{origin}/content/movie/tt1375666?from=/search")).to eq([ root_path, "Back to home" ])
      expect(back_link_from("#{origin}/admin/search")).to eq([ root_path, "Back to home" ])
      expect(back_link_from("#{origin}/playlists/42/extra")).to eq([ root_path, "Back to home" ])
    end

    it "only ever returns a path, never a URL built from the referer" do
      referers = [
        "https://evil.example/search?q=matrix",
        "//evil.example/search",
        "#{origin}//evil.example/search",
        "#{origin}/search?q=https://evil.example/&page=//evil.example",
        "javascript:alert(1)//search",
        "http://[not-a-host/search",
        "#{origin}/search?q=%"
      ]

      referers.each do |referer|
        path, = back_link_from(referer)
        uri = URI.parse(path)

        expect(path).to start_with("/")
        expect(path).not_to start_with("//")
        expect(uri.host).to be_nil
        expect(uri.scheme).to be_nil
      end
    end

    it "drops query values that do not have the expected shape" do
      path, label = back_link_from("#{origin}/library?type=bogus&page=abc&per_page=-5")

      expect(label).to eq("Back to library")
      expect(path).to eq(library_index_path)
    end

    it "drops repeated and bracketed query keys" do
      path, = back_link_from("#{origin}/search?q=a&q=b&page[x]=1&per_page[]=25")

      expect(path).to eq(search_index_path)
    end

    it "drops a query value that is not valid UTF-8" do
      expect(back_link_from("#{origin}/search?q=%FF&page=2")).to eq([ search_index_path(page: 2), "Back to search" ])
    end

    # Whether the URI or the query parser rejects these depends on the library
    # version: either way the link stays internal and carries no query.
    it "never raises on escapes that cannot be decoded" do
      [ "#{origin}/search?q=%", "#{origin}/search?q=%ZZ", "#{origin}/search?q=%E0%A4%A" ].each do |referer|
        expect(back_link_from(referer))
          .to eq([ search_index_path, "Back to search" ]).or eq([ root_path, "Back to home" ])
      end
    end

    it "treats a malformed referer as absent" do
      expect(back_link_from("http://[not-a-host/search")).to eq([ root_path, "Back to home" ])
      expect(back_link_from("not a url")).to eq([ root_path, "Back to home" ])
    end

    it "accepts a trailing slash on the list path" do
      expect(back_link_from("#{origin}/search/?q=dune")).to eq([ search_index_path(q: "dune"), "Back to search" ])
    end
  end
end
