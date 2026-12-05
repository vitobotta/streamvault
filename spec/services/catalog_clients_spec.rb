require "rails_helper"

RSpec.describe Catalog::OmdbClient do
  it "ignores malformed optional ratings data" do
    response = double("response", success?: true, body: {
      "Response" => "True",
      "Rated" => "PG-13",
      "Metascore" => "74",
      "Ratings" => { "Source" => "Rotten Tomatoes", "Value" => "87%" }
    })
    connection = double("connection")
    allow(connection).to receive(:get).and_return(response)

    result = described_class.new(api_key: "test-key", connection: connection).ratings("tt1375666")

    expect(result).to eq(rated: "PG-13", rt_rating: nil, metascore: "74")
  end

  it "caches ratings per title" do
    response = double("response", success?: true, body: {
      "Response" => "True",
      "Rated" => "PG-13",
      "Metascore" => "74",
      "Ratings" => [ { "Source" => "Rotten Tomatoes", "Value" => "87%" } ]
    })
    connection = double("connection")
    allow(connection).to receive(:get).and_return(response)

    client = described_class.new(
      api_key: "test-key",
      connection: connection,
      cache: ActiveSupport::Cache::MemoryStore.new
    )

    first = client.ratings("tt1375666")
    second = client.ratings("tt1375666")

    expect(second).to eq(first)
    expect(first[:rt_rating]).to eq("87%")
    expect(connection).to have_received(:get).once
  end
end

RSpec.describe Catalog::CinemetaClient do
  it "keeps primary metadata when optional ratings fail" do
    response = double("response", success?: true, body: {
      "meta" => {
        "id" => "tt1375666",
        "name" => "Inception",
        "runtime" => "148 min"
      }
    })
    connection = double("connection")
    ratings = instance_double(Catalog::OmdbClient)
    logger = double("logger", warn: nil)
    allow(connection).to receive(:get).and_return(response)
    allow(ratings).to receive(:ratings).and_raise(TypeError, "unexpected ratings shape")

    result = described_class.new(
      connection: connection,
      ratings: ratings,
      cache: ActiveSupport::Cache::MemoryStore.new,
      logger: logger
    ).metadata("tt1375666", "movie")

    expect(result).to be_success
    expect(result.data).to include(title: "Inception", runtime_seconds: 8_880)
    expect(logger).to have_received(:warn).with(/optional ratings failed: TypeError/)
  end

  it "skips optional ratings when they are not requested" do
    response = double("response", success?: true, body: {
      "meta" => { "id" => "tt0903747", "name" => "Breaking Bad" }
    })
    connection = double("connection")
    ratings = instance_double(Catalog::OmdbClient)
    allow(connection).to receive(:get).and_return(response)
    allow(ratings).to receive(:ratings)

    result = described_class.new(
      connection: connection,
      ratings: ratings,
      cache: ActiveSupport::Cache::MemoryStore.new,
      logger: double("logger")
    ).metadata("tt0903747", "show", include_ratings: false)

    expect(result).to be_success
    expect(result.data).to include(title: "Breaking Bad")
    expect(ratings).not_to have_received(:ratings)
  end

  it "keeps cached metadata independent from optional ratings" do
    response = double("response", success?: true, body: {
      "meta" => { "id" => "tt1375666", "name" => "Inception" }
    })
    connection = double("connection")
    ratings = instance_double(Catalog::OmdbClient, ratings: { rt_rating: "87%" })
    allow(connection).to receive(:get).and_return(response)

    client = described_class.new(
      connection: connection,
      ratings: ratings,
      cache: ActiveSupport::Cache::MemoryStore.new,
      logger: double("logger")
    )

    first = client.metadata("tt1375666", "movie")
    second = client.metadata("tt1375666", "movie")

    expect(second.data).to eq(first.data)
    expect(second.data[:rt_rating]).to eq("87%")
    expect(connection).to have_received(:get).once
    expect(ratings).to have_received(:ratings).twice
  end

  describe "failures" do
    let(:cache) { ActiveSupport::Cache::MemoryStore.new }
    let(:connection) { double("connection") }
    let(:logger) { double("logger", error: nil, warn: nil) }
    let(:client) do
      described_class.new(connection: connection, ratings: instance_double(Catalog::OmdbClient, ratings: {}),
                          cache: cache, logger: logger)
    end
    let(:failure) { double("response", success?: false, body: "Bad Gateway") }
    let(:popular) do
      double("response", success?: true, body: { "metas" => [ { "id" => "tt1375666", "name" => "Inception" } ] })
    end

    it "retries a failed catalogue soon instead of serving an empty row for an hour" do
      allow(connection).to receive(:get).and_return(failure, popular)

      expect(client.popular("movie").data).to eq([])

      travel_to(2.minutes.from_now) do
        expect(client.popular("movie").data.pluck(:imdb_id)).to eq([ "tt1375666" ])
      end
    end

    it "does not ask a failing catalogue again within the same minute" do
      allow(connection).to receive(:get).and_return(failure)

      2.times { client.popular("movie") }

      expect(connection).to have_received(:get).once
    end

    it "caches a complete search and repeats a half-failed one" do
      allow(connection).to receive(:get).with(%r{catalog/movie/}).and_return(popular)
      allow(connection).to receive(:get).with(%r{catalog/series/}).and_return(failure, popular)

      first = client.search("Inception")
      second = client.search(" inception ")
      third = client.search("INCEPTION")

      expect(first.data.size).to eq(1)
      expect(second.data.size).to eq(2)
      expect(third.data).to eq(second.data)
      expect(connection).to have_received(:get).exactly(4).times
    end
  end
end

RSpec.describe Catalog::OmdbClient do
  let(:cache) { ActiveSupport::Cache::MemoryStore.new }
  let(:connection) { double("connection") }
  let(:client) { described_class.new(api_key: "omdb_test", connection: connection, cache: cache, logger: double("logger", warn: nil)) }

  it "retries after a failed lookup instead of caching it as an unrated title" do
    limited = double("response", success?: false, body: { "Response" => "False", "Error" => "Request limit reached!" })
    rated = double("response", success?: true, body: { "Response" => "True", "Rated" => "PG-13" })
    allow(connection).to receive(:get).and_return(limited, rated)

    expect(client.ratings("tt1375666")).to eq({})

    travel_to(2.minutes.from_now) do
      expect(client.ratings("tt1375666")).to include(rated: "PG-13")
    end
  end

  it "keeps a title the service does not know for the full hour" do
    unknown = double("response", success?: true, body: { "Response" => "False", "Error" => "Incorrect IMDb ID." })
    allow(connection).to receive(:get).and_return(unknown)

    client.ratings("tt0000001")
    travel_to(30.minutes.from_now) { client.ratings("tt0000001") }

    expect(connection).to have_received(:get).once
  end
end
