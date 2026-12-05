# frozen_string_literal: true

# One listed release, sealed for the account and title it was listed for.
#
# A provider's resolve URL carries the debrid key (Torrentio puts it in the
# path, Comet in its base64 config), and that key is often the shared team key.
# The "Watch" button therefore posts this encrypted token and never the URL, so
# the key stays out of the page source and out of the request log. Binding the
# token to the title also means a client cannot pair an allowed title with a
# stream that belongs to another one.
class StreamSelection
  PURPOSE = "stream-selection"
  # Long enough to leave a title page open for an evening; provider links for
  # a cached release stay valid far longer than this.
  TOKEN_TTL = 6.hours
  STREAM_FIELDS = %w[resolve_url filename raw_size video_codec compatibility_score provider].freeze

  class Invalid < StandardError; end

  class << self
    def issue(user:, stream:, imdb_id:, type:, season: nil, episode: nil)
      ApplicationToken.issue(
        {
          "user_id" => user.id,
          "content" => content_key(imdb_id, type, season, episode),
          "stream" => stream_fields(stream)
        },
        purpose: PURPOSE,
        expires_in: TOKEN_TTL
      )
    end

    # Returns the sealed stream fields as a symbol-keyed hash. Raises Invalid
    # for a forged or expired token, another account's token, or a token that
    # was issued for a different title or episode.
    def resolve(token:, user:, imdb_id:, type:, season: nil, episode: nil)
      payload = ApplicationToken.verify(token, purpose: PURPOSE)
      raise Invalid, "selection belongs to another user" unless payload.fetch("user_id").to_i == user.id
      raise Invalid, "selection belongs to another title" unless payload.fetch("content") == content_key(imdb_id, type, season, episode)

      stream = payload.fetch("stream")
      raise Invalid, "selection has no stream" unless stream.is_a?(Hash) && stream["resolve_url"].present?

      stream.slice(*STREAM_FIELDS).symbolize_keys
    rescue ApplicationToken::Invalid, KeyError
      raise Invalid, "invalid or expired selection"
    end

    private

    def stream_fields(stream)
      STREAM_FIELDS.index_with { |field| stream[field.to_sym] }.compact
    end

    def content_key(imdb_id, type, season, episode)
      [ imdb_id.to_s, type.to_s, episode_number(season), episode_number(episode) ].join("|")
    end

    def episode_number(value)
      value.blank? ? "" : Integer(value.to_s, exception: false).to_s
    end
  end
end
