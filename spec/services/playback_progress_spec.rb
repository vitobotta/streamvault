require 'rails_helper'

RSpec.describe Playback::ProgressWriter do
  let(:user) { create(:user) }
  let(:catalog) { instance_double(Catalog::CinemetaClient) }
  let(:movie) { ContentRef.new(imdb_id: "tt1375666", type: "movie") }
  let(:episode) { ContentRef.new(imdb_id: "tt0903747", type: "show", season: 1, episode: 1) }
  subject(:writer) { described_class.new(user, catalog: catalog) }

  before do
    allow(catalog).to receive(:metadata).and_return(
      ServiceResult.success(title: "Catalog title", poster_url: "https://img.example/catalog.jpg")
    )
    allow(RefreshRecommendationsJob).to receive(:enqueue_debounced)
  end

  it "creates and updates one movie progress row" do
    writer.call(content_ref: movie, progress_seconds: 1_800, duration_seconds: 7_200, title: "Inception")
    result = writer.call(content_ref: movie, progress_seconds: 3_600, duration_seconds: 7_200, title: "Inception")

    expect(result).to be_success
    expect(user.playback_progresses.count).to eq(1)
    expect(result.data.progress_percentage).to eq(50)
    expect(RefreshRecommendationsJob).to have_received(:enqueue_debounced).once
  end

  it "keeps a known runtime when a later save arrives without one" do
    writer.call(content_ref: movie, progress_seconds: 1_800, duration_seconds: 7_200, title: "Inception")

    result = writer.call(content_ref: movie, progress_seconds: 1_805, duration_seconds: 0, title: "Inception")

    expect(result).to be_success
    expect(result.data.duration_seconds).to eq(7_200)
    expect(result.data.progress_seconds).to eq(1_805)
  end

  it "updates the row when two first saves race for the same title" do
    create(:playback_progress, user: user, imdb_id: movie.imdb_id, content_type: :movie,
                               progress_seconds: 10, duration_seconds: 7_200)
    relation = user.playback_progresses
    calls = 0
    allow(user).to receive(:playback_progresses).and_return(relation)
    allow(relation).to receive(:find_or_initialize_by).and_wrap_original do |original, *args|
      calls += 1
      raise ActiveRecord::RecordNotUnique, "duplicate key" if calls == 1

      original.call(*args)
    end

    result = writer.call(content_ref: movie, progress_seconds: 20, duration_seconds: 7_200, title: "Inception")

    expect(result).to be_success
    expect(user.playback_progresses.count).to eq(1)
    expect(result.data.progress_seconds).to eq(20)
  end

  it "keeps separate episode rows in the same show" do
    writer.call(content_ref: episode, progress_seconds: 600, duration_seconds: 2_400, title: "Breaking Bad")
    second = ContentRef.new(imdb_id: episode.imdb_id, type: "show", season: 1, episode: 2)
    writer.call(content_ref: second, progress_seconds: 300, duration_seconds: 2_400, title: "Breaking Bad")

    expect(user.playback_progresses.episodes_only.count).to eq(2)
  end

  it "uses collection metadata before catalog metadata" do
    create(:collection_entry, :wishlist, user: user, imdb_id: movie.imdb_id, title: "Stored title",
      poster_url: "https://img.example/stored.jpg")

    result = writer.call(content_ref: movie, progress_seconds: 60, duration_seconds: 120)

    expect(result.data.title).to eq("Stored title")
    expect(result.data.poster_url).to eq("https://img.example/stored.jpg")
    expect(catalog).not_to have_received(:metadata)
  end

  it "trusts a canonical episode label instead of relabelling it" do
    create(:collection_entry, :wishlist, user: user, imdb_id: "tt0903747", title: "Breaking Bad",
      poster_url: "https://img.example/poster.jpg")

    result = writer.call(content_ref: episode, progress_seconds: 600, duration_seconds: 2_400,
      title: "Breaking Bad · S01E01 · Pilot")

    expect(result.data.title).to eq("Breaking Bad · S01E01 · Pilot")
    expect(catalog).not_to have_received(:metadata)
  end

  it "resolves the episode label when the client sends no title" do
    allow(catalog).to receive(:metadata).and_return(ServiceResult.success(
      title: "Breaking Bad",
      poster_url: "https://img.example/catalog.jpg",
      episodes: [ { season: 1, episode: 1, title: "Pilot", runtime_seconds: 2_400 } ]
    ))

    result = writer.call(content_ref: episode, progress_seconds: 600, duration_seconds: 2_400)

    expect(result.data.title).to eq("Breaking Bad · S01E01 · Pilot")
    expect(catalog).to have_received(:metadata).with("tt0903747", "show", include_ratings: false).at_least(:once)
  end

  it "degrades to show and position when the catalogue cannot name the episode" do
    create(:collection_entry, :wishlist, user: user, imdb_id: "tt0903747", title: "Breaking Bad")
    allow(catalog).to receive(:metadata).and_return(ServiceResult.failure("Unavailable"))

    result = writer.call(content_ref: episode, progress_seconds: 600, duration_seconds: 2_400)

    expect(result.data.title).to eq("Breaking Bad · S01E01")
  end

  it "falls back to Unknown when a movie has no supplied or stored title" do
    allow(catalog).to receive(:metadata).and_return(ServiceResult.failure("Unavailable"))

    result = writer.call(content_ref: movie, progress_seconds: 60, duration_seconds: 120)

    expect(result.data.title).to eq("Unknown")
  end

  it "rejects progress that has not started" do
    expect(writer.call(content_ref: movie, progress_seconds: 0, duration_seconds: 120)).to be_failure
  end

  it "clears a manual completion when real playback progress is saved" do
    entry = create(:playback_progress, :movie, user: user, imdb_id: movie.imdb_id,
      progress_seconds: 7_200, duration_seconds: 7_200, completed: true)

    writer.call(content_ref: movie, progress_seconds: 600, duration_seconds: 7_200, title: "Inception")

    expect(entry.reload).not_to be_completed
    expect(entry.progress_percentage).to eq(8)
  end
end

RSpec.describe Playback::EpisodeSequence do
  let(:catalog) { instance_double(Catalog::CinemetaClient) }
  subject(:sequence) { described_class.new(catalog: catalog) }

  before do
    allow(catalog).to receive(:metadata).and_return(ServiceResult.success(
      episodes: [
        { season: 1, episode: 1 },
        { season: 1, episode: 2 },
        { season: 2, episode: 1 }
      ]
    ))
  end

  it "crosses season boundaries in catalog order" do
    current = ContentRef.new(imdb_id: "tt0903747", type: "show", season: 1, episode: 2)

    expect(sequence.next_episode_after(current).data.content_ref.to_h).to include(season: 2, episode: 1)
    expect(catalog).to have_received(:metadata).with("tt0903747", "show", include_ratings: false)
  end

  it "reports series completion at the finale" do
    finale = ContentRef.new(imdb_id: "tt0903747", type: "show", season: 2, episode: 1)

    expect(sequence.next_episode_after(finale).error_code).to eq(:series_complete)
  end
end

RSpec.describe Playback::ContinueWatchingQuery do
  let(:user) { create(:user) }
  let(:episode_sequence) { instance_double(Playback::EpisodeSequence) }
  subject(:query) { described_class.new(user, episode_sequence: episode_sequence) }

  it "keeps movie items free of episode coordinates" do
    create(:playback_progress, :movie, user: user, imdb_id: "tt1375666",
      progress_seconds: 3_000, duration_seconds: 7_200)

    item = query.call.data.first

    expect(item.slice(:content_type, :season, :episode)).to eq(
      content_type: "movie",
      season: nil,
      episode: nil
    )
  end

  it "drops a manually watched movie" do
    create(:playback_progress, :movie, user: user, imdb_id: "tt1375666",
      progress_seconds: 0, duration_seconds: 0, completed: true)

    expect(query.call.data).to be_empty
  end

  it "advances a manually watched episode" do
    create(:playback_progress, :episode, user: user, imdb_id: "tt0903747",
      progress_seconds: 0, duration_seconds: 0, completed: true)
    next_ref = ContentRef.new(imdb_id: "tt0903747", type: "show", season: 1, episode: 2)
    following = Playback::EpisodeSequence::Next.new(
      content_ref: next_ref, show_title: "Breaking Bad", title: "Cat's in the Bag...",
      label: "Breaking Bad S01E02"
    )
    allow(episode_sequence).to receive(:next_episode_after).and_return(ServiceResult.success(following))

    item = query.call.data.first

    expect(item.slice(:season, :episode, :progress_seconds)).to eq(season: 1, episode: 2, progress_seconds: 0)
  end

  it "drops a completed episode whose next episode has not aired" do
    create(:playback_progress, :episode, user: user, imdb_id: "tt0903747",
      progress_seconds: 2_400, duration_seconds: 2_400, completed: true)
    allow(episode_sequence).to receive(:next_episode_after)
      .and_return(ServiceResult.failure("Next episode has not aired yet", :not_released))

    expect(query.call.data).to be_empty
  end

  it "keeps the current episode below the exact completion threshold" do
    create(:playback_progress, :episode, user: user, imdb_id: "tt0903747",
      progress_seconds: 2_340, duration_seconds: 2_400)

    item = query.call.data.first

    expect(item.slice(:season, :episode, :progress_seconds)).to eq(season: 1, episode: 1, progress_seconds: 2_340)
  end

  it "advances a completed episode and labels the successor" do
    create(:playback_progress, :episode, user: user, imdb_id: "tt0903747",
      progress_seconds: 2_352, duration_seconds: 2_400)
    next_episode = Playback::EpisodeSequence::Next.new(
      content_ref: ContentRef.new(imdb_id: "tt0903747", type: "show", season: 1, episode: 2),
      show_title: "Breaking Bad",
      title: "Cat's in the Bag...",
      label: "Breaking Bad · S01E02 · Cat's in the Bag...",
      duration_seconds: 2_400
    )
    allow(episode_sequence).to receive(:next_episode_after).and_return(ServiceResult.success(next_episode))

    item = query.call.data.first

    expect(item.slice(:season, :episode, :progress_seconds)).to eq(season: 1, episode: 2, progress_seconds: 0)
    expect(item.slice(:title, :episode_title))
      .to eq(title: "Breaking Bad", episode_title: "Cat's in the Bag...")
  end

  it "removes only a completed series finale" do
    create(:playback_progress, :episode, user: user, imdb_id: "tt0903747",
      progress_seconds: 2_400, duration_seconds: 2_400)
    allow(episode_sequence).to receive(:next_episode_after)
      .and_return(ServiceResult.failure("No more episodes", :series_complete))

    expect(query.call.data).to be_empty
  end

  it "bounds next-episode resolution to the visible row" do
    30.times do |index|
      create(:playback_progress, :episode, user: user,
        progress_seconds: 2_400, duration_seconds: 2_400,
        watched_at: (index + 1).minutes.ago)
    end
    next_episode = Playback::EpisodeSequence::Next.new(
      content_ref: ContentRef.new(imdb_id: "tt0903747", type: "show", season: 1, episode: 2),
      show_title: "Breaking Bad",
      title: "Cat's in the Bag...",
      label: "Breaking Bad · S01E02 · Cat's in the Bag...",
      duration_seconds: 2_400
    )
    allow(episode_sequence).to receive(:next_episode_after).and_return(ServiceResult.success(next_episode))

    items = query.call.data

    expect(items.length).to eq(described_class::LIMIT)
    expect(episode_sequence).to have_received(:next_episode_after)
      .at_most(described_class::LIMIT + described_class::RESOLUTION_BATCH - 1).times
    expect(items.map { |item| item[:last_watched] }).to eq(items.map { |item| item[:last_watched] }.sort.reverse)
  end
end
