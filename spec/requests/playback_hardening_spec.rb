require "rails_helper"

# Request-level guarantees added by the security review that do not belong
# to one feature spec.
RSpec.describe "Resume entry point", type: :request do
  let(:user) { create(:user, :with_realdebrid_key) }

  before { sign_in user }

  it "refuses an id that is not an IMDb id before any catalogue lookup" do
    get resume_streaming_index_path(type: "show", imdb_id: "tt1/../../catalog/movie/top")

    expect(response).to redirect_to(root_path)
    expect(flash[:alert]).to eq("Invalid content ID.")
    expect(a_request(:get, /cinemeta/)).not_to have_been_made
  end

  it "refuses a content type it does not know" do
    get resume_streaming_index_path(type: "series/../x", imdb_id: "tt0903747")

    expect(response).to redirect_to(root_path)
    expect(flash[:alert]).to eq("Invalid content type.")
  end
end

RSpec.describe "Playback hardening", type: :request do
  let(:user) { create(:user, realdebrid_api_key: "test_key") }
  let(:media_url) { "https://download.real-debrid.com/d/file123/video.mp4" }
  let(:source_token) { signed_source_for(user, url: media_url) }

  before do
    sign_in user
    allow(Addrinfo).to receive(:getaddrinfo).and_call_original
    allow(Addrinfo).to receive(:getaddrinfo)
      .with("download.real-debrid.com", nil, :UNSPEC, :STREAM)
      .and_return([ Addrinfo.ip("199.115.115.1") ])
  end

  describe "GET /direct_stream" do
    it "never relays a non-media content type from upstream" do
      stub_request(:get, media_url).to_return(
        status: 200,
        body: "<script>alert(1)</script>",
        headers: { "Content-Type" => "text/html; charset=utf-8", "Content-Length" => "25" }
      )

      get direct_stream_path, params: { source: source_token }

      expect(response).to have_http_status(:ok)
      expect(response.headers["Content-Type"]).to eq("application/octet-stream")
    end

    it "relays a media content type without its parameters" do
      stub_request(:get, media_url).to_return(
        status: 200, body: "data", headers: { "Content-Type" => "video/x-matroska; codecs=avc1", "Content-Length" => "4" }
      )

      get direct_stream_path, params: { source: source_token }

      expect(response.headers["Content-Type"]).to eq("video/x-matroska")
    end

    it "answers bad gateway, with no body, when upstream refuses or redirects" do
      [ 302, 403, 404, 500 ].each do |status|
        stub_request(:get, media_url).to_return(
          status: status, body: "upstream error page", headers: { "Location" => "https://elsewhere.example/" }
        )

        get direct_stream_path, params: { source: source_token }

        expect(response).to have_http_status(:bad_gateway), "upstream #{status}"
        expect(response.body).to be_empty
      end
    end

    it "answers bad gateway when the connection is refused" do
      stub_request(:get, media_url).to_raise(Errno::ECONNREFUSED)

      get direct_stream_path, params: { source: source_token }

      expect(response).to have_http_status(:bad_gateway)
    end
  end

  describe "POST /hls/start" do
    it "keeps ffmpeg's own output out of the response" do
      allow(Media::Transcoder).to receive(:transcode_to_hls)
        .and_raise(Media::Transcoder::TranscodeError, "FFmpeg failed. stderr: #{media_url}: Server returned 403")

      post "/hls/start", params: { source: source_token }

      expect(response).to have_http_status(:bad_gateway)
      expect(response.parsed_body["error"]).to eq("Unable to start stream")
      expect(response.body).not_to include("real-debrid")
    end

    it "normalises a hostile start offset before it reaches ffmpeg" do
      record = create(:hls_session, user: user, session_id: SecureRandom.hex(16))
      allow(HlsSessionManager).to receive(:create).and_return(record)

      post "/hls/start", params: { source: source_token, start_seconds: "-1e999" }

      expect(HlsSessionManager).to have_received(:create).with(hash_including(start_seconds: 0))
    end
  end

  describe "POST /hls/:id/stop" do
    it "does not stop a session that belongs to another account" do
      other = create(:hls_session, user: create(:user), session_id: SecureRandom.hex(16))
      allow(HlsSessionManager).to receive(:stop)

      post "/hls/#{other.session_id}/stop"

      expect(response).to have_http_status(:ok)
      expect(HlsSessionManager).not_to have_received(:stop)
    end

    it "stops the account's own session" do
      own = create(:hls_session, user: user, session_id: SecureRandom.hex(16))
      allow(HlsSessionManager).to receive(:stop)

      post "/hls/#{own.session_id}/stop"

      expect(HlsSessionManager).to have_received(:stop).with(own.session_id)
    end
  end

  describe "POST /streaming/stall_telemetry" do
    it "accepts array and hash values where numbers are expected" do
      post stall_telemetry_streaming_index_path, params: {
        event: [ "stall" ], bytes_read: [ "1" ], ready_state: { a: 1 }, quality: "720p", position: "12.5"
      }

      expect(response).to have_http_status(:ok)
    end
  end

  describe "POST /streaming" do
    it "asks for an episode instead of looking a series up as a film" do
      post streaming_index_path, params: { imdb_id: "tt0903747", type: "show", title: "Breaking Bad" },
                                 headers: { "HTTP_REFERER" => root_url }

      expect(response).to redirect_to(root_url)
      expect(flash[:alert]).to eq("Choose an episode to play.")
      expect(WebMock).not_to have_requested(:get, /torrentio/)
    end
  end

  describe "PATCH /settings" do
    it "answers a body without the user key instead of failing" do
      patch settings_path, params: { other: "value" }

      expect(response).to redirect_to(settings_path)
      expect(flash[:alert]).to eq("Nothing to save.")
    end
  end
end
