# frozen_string_literal: true

require "rails_helper"

RSpec.describe Media::IntroSegments do
  let(:cache) { ActiveSupport::Cache::MemoryStore.new }
  let(:logger) { instance_double(ActiveSupport::Logger, warn: nil, error: nil) }
  let(:connection) { instance_double(Faraday::Connection) }
  let(:response) { instance_double(Faraday::Response, success?: true, body: body) }
  let(:body) do
    {
      "imdb_id" => "tt5875444",
      "intro" => { "start_sec" => 514.0, "end_sec" => 557.5, "confidence" => 1, "submission_count" => 3 },
      "outro" => { "start_sec" => 3100, "end_sec" => 3180 }
    }
  end
  let(:calls) { [] }

  def service(imdb_id: "tt5875444", type: "show", season: "1", episode: "1", conn: connection)
    described_class.new(
      imdb_id: imdb_id, type: type, season: season, episode: episode,
      connection: conn, cache: cache, logger: logger
    )
  end

  def stub_response(double)
    allow(connection).to receive(:get) do |path, params|
      calls << [ path, params ]
      double
    end
  end

  describe "#call" do
    it "normalizes the intro segment and asks for the episode" do
      stub_response(response)

      expect(service.call).to eq(
        start_seconds: 514.0, end_seconds: 557.5, source: "introdb", confidence: 1.0, submission_count: 3
      )
      expect(calls).to eq([ [ "segments", { imdb_id: "tt5875444", season: 1, episode: 1 } ] ])
    end

    it "returns nil for an episode with no introduction and remembers that" do
      allow(response).to receive(:body).and_return({ "intro" => nil, "no_intro" => true })
      stub_response(response)

      expect(service.call).to be_nil
      expect(service.call).to be_nil
      expect(calls.size).to eq(1)
    end

    it "does not cache a failed response, so the next play retries" do
      failed = instance_double(Faraday::Response, success?: false, body: nil)
      stub_response(failed)

      expect(service.call).to be_nil
      expect(service.call).to be_nil
      expect(calls.size).to eq(2)
    end

    it "caches a usable segment" do
      stub_response(response)

      2.times { service.call }
      expect(calls.size).to eq(1)
    end

    it "does not remember a body that is not a JSON object, so the next play retries" do
      allow(response).to receive(:body).and_return("<html>maintenance</html>")
      stub_response(response)

      expect(service.call).to be_nil
      expect(service.call).to be_nil
      expect(calls.size).to eq(2)
    end

    it "rejects a segment that runs backwards, past the file or for an hour" do
      [
        { "start_sec" => 60, "end_sec" => 20 },
        { "start_sec" => -1, "end_sec" => 20 },
        { "start_sec" => 10, "end_sec" => "20" },
        { "start_sec" => 10, "end_sec" => 1200 }
      ].each do |intro|
        allow(response).to receive(:body).and_return({ "intro" => intro })
        stub_response(response)
        cache.clear

        expect(service.call).to be_nil
      end
    end

    it "skips the request for anything that is not a numbered episode" do
      expect(connection).not_to receive(:get)

      expect(service(type: "movie").call).to be_nil
      expect(service(imdb_id: "not-an-id").call).to be_nil
      expect(service(season: "").call).to be_nil
      expect(service(episode: "3x01").call).to be_nil
      expect(service(season: "0", episode: "0").call).to be_nil
    end

    it "answers nil when the network fails or times out" do
      allow(connection).to receive(:get).and_raise(Faraday::TimeoutError.new("too slow"))
      expect(service.call).to be_nil

      allow(connection).to receive(:get).and_raise(Faraday::ConnectionFailed.new("refused"))
      expect(service.call).to be_nil
    end

    it "answers nil instead of raising when INTRODB_API_URL cannot be parsed" do
      allow(ENV).to receive(:[]).and_call_original
      allow(ENV).to receive(:[]).with("INTRODB_API_URL").and_return("not a url")

      unconnected = described_class.new(
        imdb_id: "tt5875444", type: "show", season: "1", episode: "1", cache: cache, logger: logger
      )

      expect(unconnected.call).to be_nil
      expect(logger).to have_received(:error).with(/URI::InvalidURIError/)
    end

    it "survives an unexpected error and logs it" do
      allow(connection).to receive(:get).and_raise(NoMethodError.new("boom"))

      expect(service.call).to be_nil
      expect(logger).to have_received(:error).with(/NoMethodError/)
    end

    describe "INTRODB_API_URL" do
      it "defaults to the public API and honours a proxy override" do
        allow(ENV).to receive(:[]).and_call_original
        allow(ENV).to receive(:[]).with("INTRODB_API_URL").and_return("")

        expect(service.send(:base_url)).to eq("https://api.introdb.app")

        allow(ENV).to receive(:[]).with("INTRODB_API_URL").and_return("https://introdb.example")
        expect(service.send(:base_url)).to eq("https://introdb.example")
      end
    end
  end
end
