require "rails_helper"

RSpec.describe StreamSelection do
  let(:user) { create(:user) }
  let(:stream) do
    {
      resolve_url: "https://torrentio.strem.fun/resolve/realdebrid/shared_key/abc/null/0/Movie.mkv",
      filename: "Movie.mkv",
      raw_size: 4_200_000_000,
      video_codec: "h264",
      compatibility_score: 90,
      provider: "torrentio",
      title: "Movie 1080p",
      languages: [ "ENG" ]
    }
  end

  def issue(**overrides)
    described_class.issue(**{ user: user, stream: stream, imdb_id: "tt1375666", type: "movie" }.merge(overrides))
  end

  def resolve(token, **overrides)
    described_class.resolve(**{ token: token, user: user, imdb_id: "tt1375666", type: "movie" }.merge(overrides))
  end

  it "round-trips the fields playback needs and nothing else" do
    expect(resolve(issue)).to eq(
      resolve_url: stream[:resolve_url],
      filename: "Movie.mkv",
      raw_size: 4_200_000_000,
      video_codec: "h264",
      compatibility_score: 90,
      provider: "torrentio"
    )
  end

  it "is encrypted, so the key inside the resolve URL cannot be read back" do
    token = issue
    readable = token.split("--").map { |part| Base64.decode64(part).scrub("") }.join(" ")

    expect(token).not_to include("shared_key")
    expect(readable).not_to include("shared_key")
    expect(readable).not_to include("torrentio")
  end

  it "binds the selection to the account" do
    expect { resolve(issue, user: create(:user)) }.to raise_error(described_class::Invalid)
  end

  it "binds the selection to the title, type and episode" do
    expect { resolve(issue, imdb_id: "tt0000001") }.to raise_error(described_class::Invalid)
    expect { resolve(issue, type: "show") }.to raise_error(described_class::Invalid)

    episode = issue(type: "show", season: 2, episode: 0)
    expect(resolve(episode, type: "show", season: "2", episode: "0")).to include(filename: "Movie.mkv")
    expect { resolve(episode, type: "show", season: "2", episode: "1") }.to raise_error(described_class::Invalid)
    expect { resolve(episode, type: "show") }.to raise_error(described_class::Invalid)
  end

  it "rejects a forged, truncated or expired token" do
    expect { resolve("not-a-token") }.to raise_error(described_class::Invalid)
    expect { resolve("") }.to raise_error(described_class::Invalid)
    expect { resolve(issue[0..-6]) }.to raise_error(described_class::Invalid)

    token = issue
    travel_to(described_class::TOKEN_TTL.from_now + 1.minute) do
      expect { resolve(token) }.to raise_error(described_class::Invalid)
    end
  end

  it "rejects a token issued for another purpose" do
    source = ResolvedSource.issue(user: user, url: "https://download.real-debrid.com/d/file/video.mp4")

    expect { resolve(source) }.to raise_error(described_class::Invalid)
  end
end
