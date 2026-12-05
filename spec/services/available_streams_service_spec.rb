require "rails_helper"

RSpec.describe AvailableStreamsService do
  let(:user) { create(:user, realdebrid_api_key: "test_key") }
  let(:cache) { ActiveSupport::Cache::MemoryStore.new }
  let(:provider) { double("provider") }
  subject(:service) { described_class.new(user, providers: [ provider ], cache: cache) }

  def stream_result(filename = "movie.mp4", resolve_url: "https://provider.test/resolve/#{filename}")
    ServiceResult.success([ { filename: filename, resolve_url: resolve_url } ])
  end

  it "caches successful listings by content and language priority" do
    allow(provider).to receive(:streams).and_return(stream_result)

    first = service.call(imdb_id: "tt1375666", type: "movie", title: "Inception")
    second = service.call(imdb_id: "tt1375666", type: "movie", title: "Inception")

    expect(first).to be_success
    expect(second.data).to eq(first.data)
    expect(provider).to have_received(:streams).once
  end

  it "seals the cached listing so the key in a resolve URL is not stored in the clear" do
    allow(provider).to receive(:streams).and_return(
      stream_result(resolve_url: "https://provider.test/resolve/test_key/movie.mp4")
    )

    first = service.call(imdb_id: "tt1375666", type: "movie")
    stored = cache.instance_variable_get(:@data).values.map { |entry| Marshal.dump(entry) }.join
    second = service.call(imdb_id: "tt1375666", type: "movie")

    expect(stored).not_to include("test_key")
    expect(stored).not_to include("provider.test")
    expect(second.data.map(&:to_h)).to eq(first.data.map(&:to_h))
    expect(provider).to have_received(:streams).once
  end

  it "refetches when a cached listing cannot be opened" do
    allow(provider).to receive(:streams).and_return(stream_result("movie.mp4"))
    service.call(imdb_id: "tt1375666", type: "movie")
    cache.instance_variable_get(:@data).each_key { |key| cache.write(key, "tampered") }

    result = service.call(imdb_id: "tt1375666", type: "movie")

    expect(result).to be_success
    expect(provider).to have_received(:streams).twice
  end

  it "does not cache failed listings" do
    allow(provider).to receive(:streams).and_return(ServiceResult.failure("provider unavailable"))

    2.times { service.call(imdb_id: "tt1375666", type: "movie") }

    expect(provider).to have_received(:streams).twice
  end

  it "isolates provider exceptions and keeps successful provider results" do
    failing_provider = double("failing provider")
    successful_provider = double("successful provider")
    allow(failing_provider).to receive(:streams).and_raise(Net::ReadTimeout)
    allow(successful_provider).to receive(:streams).and_return(stream_result("working.mp4"))
    service = described_class.new(user, providers: [ failing_provider, successful_provider ], cache: cache)

    result = service.call(imdb_id: "tt1375666", type: "movie")

    expect(result).to be_success
    expect(result.data.pluck(:filename)).to eq([ "working.mp4" ])
  end

  it "merges both debrid services and keeps the preferred copy of a shared torrent" do
    rd_provider = double("rd provider")
    tb_provider = double("tb provider")
    allow(rd_provider).to receive(:streams).and_return(ServiceResult.success([
      { filename: "shared.mp4", info_hash: "aaa", file_idx: 0, resolve_url: "https://rd.test/1", quality: "4K", languages: [ "ENG" ] },
      { filename: "rd_only.mp4", info_hash: "bbb", file_idx: 0, resolve_url: "https://rd.test/2", quality: "720p", languages: [ "ENG" ] }
    ]))
    allow(tb_provider).to receive(:streams).and_return(ServiceResult.success([
      { filename: "shared.mp4", info_hash: "aaa", file_idx: 0, resolve_url: "https://tb.test/1", quality: "4K", languages: [ "ENG" ] },
      { filename: "tb_only.mp4", info_hash: "ccc", file_idx: 0, resolve_url: "https://tb.test/2", quality: "1080p", languages: [ "ENG" ] }
    ]))
    service = described_class.new(user, providers: [ rd_provider, tb_provider ], cache: cache)

    result = service.call(imdb_id: "tt1375666", type: "movie")

    expect(result.data.pluck(:filename)).to eq([ "shared.mp4", "rd_only.mp4", "tb_only.mp4" ])
    expect(result.data.first.resolve_url).to eq("https://rd.test/1")
  end

  it "uses a different cache entry after the language priority changes" do
    allow(provider).to receive(:streams).and_return(stream_result("english.mp4"), stream_result("french.mp4"))

    english = service.call(imdb_id: "tt1375666", type: "movie")
    user.update!(preferred_languages: [ "FRENCH" ], default_language: "FRENCH")
    french = service.call(imdb_id: "tt1375666", type: "movie")

    expect(english.data.pluck(:filename)).to eq([ "english.mp4" ])
    expect(french.data.pluck(:filename)).to eq([ "french.mp4" ])
    expect(provider).to have_received(:streams).twice
  end

  it "never shares credential-bearing stream listings between users" do
    other_user = create(:user, realdebrid_api_key: "other_test_key")
    other_provider = double("other provider")
    allow(provider).to receive(:streams).and_return(
      stream_result(resolve_url: "https://provider.test/resolve/test_key/movie.mp4")
    )
    allow(other_provider).to receive(:streams).and_return(
      stream_result(resolve_url: "https://provider.test/resolve/other_test_key/movie.mp4")
    )

    first = service.call(imdb_id: "tt1375666", type: "movie")
    second = described_class.new(other_user, providers: [ other_provider ], cache: cache)
      .call(imdb_id: "tt1375666", type: "movie")

    expect(first.data.first.resolve_url).to include("/test_key/")
    expect(second.data.first.resolve_url).to include("/other_test_key/")
    expect(provider).to have_received(:streams).once
    expect(other_provider).to have_received(:streams).once
  end
end
