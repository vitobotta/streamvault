# frozen_string_literal: true

module Media
  # Reads community-timed intro/recap/credits segments from IntroDB.
  #
  # Reads are anonymous, so the deployment needs no API key. The lookup is a
  # soft dependency: a timeout, a failure or a malformed body returns nil and
  # playback starts exactly as it would without it. Only a successful response
  # is cached, so an IntroDB outage is retried on the next play instead of
  # being remembered for six hours.
  class IntroSegments
    BASE_URL = "https://api.introdb.app"
    CACHE_TTL = 6.hours
    TIMEOUT_SECONDS = 1
    OPEN_TIMEOUT_SECONDS = 0.5
    MAX_INTRO_SECONDS = 600
    EPISODE_TYPES = %w[show series].freeze
    IMDB_ID_PATTERN = /\Att\d+\z/

    def initialize(imdb_id:, type:, season:, episode:, connection: nil, cache: Rails.cache, logger: Rails.logger)
      @imdb_id = imdb_id.to_s.strip
      @type = type.to_s
      @season = season.to_s.strip
      @episode = episode.to_s.strip
      @connection = connection
      @cache = cache
      @logger = logger
    end

    def call
      return nil unless scoped?
      return nil unless usable_position?

      cached = read_cache
      return cached[:segment] if cached.is_a?(Hash) && cached.key?(:segment)

      response = connection.get("segments", imdb_id: @imdb_id, season: @season.to_i, episode: @episode.to_i)
      return nil unless response.respond_to?(:success?) && response.success?

      # Faraday's json middleware only parses a JSON content type, so a
      # maintenance page or a proxy error served as 200 arrives here as a
      # String. That is not an answer and must not be cached as "no intro".
      body = response.body
      return nil unless body.is_a?(Hash)

      segment = normalize(body)
      write_cache(segment)
      segment
    rescue Faraday::TimeoutError
      log(:warn, "timed out")
      nil
    rescue Faraday::ConnectionFailed
      log(:warn, "connection failed")
      nil
    rescue StandardError => e
      log(:error, "#{e.class}: #{e.message}")
      nil
    end

  private

    def scoped?
      return false unless EPISODE_TYPES.include?(@type)
      return false unless IMDB_ID_PATTERN.match?(@imdb_id)

      @season.match?(/\A\d+\z/) && @episode.match?(/\A\d+\z/)
    end

    # IntroDB is keyed by episode, so it also answers for a film when the app
    # passes a season/episode pair. The caller only asks for episodes, but a
    # bad parameter set must not produce a segment for a movie.
    def usable_position?
      @season.to_i.positive? || @episode.to_i.positive?
    end

    def normalize(body)
      return nil unless body.is_a?(Hash)

      intro = body["intro"]
      return nil unless intro.is_a?(Hash)

      start_seconds = finite_seconds(intro["start_sec"])
      end_seconds = finite_seconds(intro["end_sec"])
      return nil unless start_seconds && end_seconds
      return nil unless start_seconds >= 0 && end_seconds > start_seconds
      return nil if end_seconds - start_seconds > MAX_INTRO_SECONDS

      {
        start_seconds: start_seconds,
        end_seconds: end_seconds,
        source: "introdb",
        confidence: finite_seconds(intro["confidence"]),
        submission_count: integer(intro["submission_count"])
      }
    end

    def finite_seconds(value)
      return nil unless value.is_a?(Numeric)

      number = value.to_f
      number.finite? ? number : nil
    end

    def integer(value)
      Integer(value)
    rescue ArgumentError, TypeError
      nil
    end

    def read_cache
      @cache.read(cache_key)
    rescue StandardError => e
      log(:warn, "cache read failed: #{e.class}: #{e.message}")
      nil
    end

    def write_cache(segment)
      @cache.write(cache_key, { segment: segment }, expires_in: CACHE_TTL)
    rescue StandardError => e
      log(:warn, "cache write failed: #{e.class}: #{e.message}")
    end

    def cache_key
      "media/introdb/#{@imdb_id}/#{@season}/#{@episode}"
    end

    def build_connection
      Faraday.new(url: base_url) do |faraday|
        faraday.response :json
        faraday.response :follow_redirects
        faraday.adapter Faraday.default_adapter
        faraday.options.timeout = TIMEOUT_SECONDS
        faraday.options.open_timeout = OPEN_TIMEOUT_SECONDS
      end
    end

    # Built on first use so an unparseable INTRODB_API_URL raises inside call,
    # where the rescue net turns it into a nil segment instead of a 500 from
    # the tracks endpoint.
    def connection
      @connection ||= build_connection
    end

    def base_url
      ENV["INTRODB_API_URL"].to_s.strip.presence || BASE_URL
    end

    def log(level, message)
      @logger&.public_send(level, "[Media::IntroSegments] #{message}")
    end
  end
end
