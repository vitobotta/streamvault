# frozen_string_literal: true

module Catalog
  class CinemetaClient
    BASE_URL = "https://v3-cinemeta.strem.io"
    CACHE_TTL = 1.hour
    SEARCH_CACHE_TTL = 15.minutes
    # How long a failed catalogue request is remembered. Long enough that an
    # outage does not add a timeout to every page, short enough that the rows
    # come back by themselves.
    FAILURE_CACHE_TTL = 1.minute

    def initialize(connection: nil, cache: Rails.cache, ratings: Catalog::OmdbClient.new, logger: Rails.logger)
      @connection = connection || Faraday.new(url: BASE_URL) do |faraday|
        faraday.response :json
        faraday.response :follow_redirects
        faraday.adapter Faraday.default_adapter
        faraday.options.timeout = 10
        faraday.options.open_timeout = 5
        faraday.proxy = ENV["CINEMETA_PROXY"] if ENV["CINEMETA_PROXY"].present?
      end
      @cache = cache
      @ratings = ratings
      @logger = logger
    end

    def search(query)
      return ServiceResult.failure("Query cannot be blank") if query.blank?

      cache_key = "catalog/cinemeta/search/#{Digest::SHA256.hexdigest(query.to_s.strip.downcase)}"
      cached = @cache.read(cache_key)
      return ServiceResult.success(cached) if cached

      # Films and series are separate catalogues: ask both at once so a search
      # costs one round trip of waiting, not two.
      encoded = URI.encode_www_form_component(query)
      lookups = %w[movie series].map { |type| Thread.new { search_catalog(type, encoded) } }.map(&:value)
      results = lookups.flat_map { |lookup| lookup || [] }
      # Cache only a complete answer; a half-failed search must be retried.
      @cache.write(cache_key, results, expires_in: SEARCH_CACHE_TTL) if lookups.none?(&:nil?)
      ServiceResult.success(results)
    rescue StandardError => e
      @logger.error("[Catalog::CinemetaClient] search failed: #{e.class}: #{e.message}")
      ServiceResult.failure("Search failed")
    end

    def metadata(imdb_id, type, include_ratings: true)
      return ServiceResult.failure("IMDB ID is required") if imdb_id.blank?

      cache_key = "catalog/cinemeta/meta/#{type}/#{imdb_id}"
      meta = @cache.read(cache_key)
      unless meta
        response = @connection.get("meta/#{cinemeta_type(type)}/#{imdb_id}.json")
        return ServiceResult.failure("Metadata not found") unless response.success? && response.body.is_a?(Hash) && response.body["meta"]

        meta = normalize_metadata(response.body["meta"], type)
        @cache.write(cache_key, meta, expires_in: CACHE_TTL)
      end

      ServiceResult.success(include_ratings ? meta.merge(optional_ratings(imdb_id)) : meta)
    rescue Faraday::TimeoutError
      ServiceResult.failure("Metadata request timed out")
    rescue Faraday::ConnectionFailed
      ServiceResult.failure("Could not connect to metadata service")
    rescue StandardError => e
      @logger.error("[Catalog::CinemetaClient] metadata failed: #{e.class}: #{e.message}")
      ServiceResult.failure("Failed to fetch metadata")
    end

    def popular(type, limit: 20)
      catalog(type, "top", limit: limit)
    end

    def trending(type, limit: 20)
      catalog(type, "year", genre: Date.current.year.to_s, limit: limit)
    end

    def catalog(type, catalog_id, genre: nil, limit: 20)
      path = "catalog/#{cinemeta_type(type)}/#{catalog_id}.json"
      path += "?genre=#{CGI.escape(genre)}" if genre.present?
      cache_key = "catalog/cinemeta/#{type}/#{catalog_id}/#{genre}/#{limit}"
      items = @cache.read(cache_key)
      if items.nil?
        items = fetch_catalog(path, type, limit)
        # A failure used to be stored as an empty list for the full hour, so
        # one bad response emptied a home row long after Cinemeta recovered.
        @cache.write(cache_key, items || [], expires_in: items ? CACHE_TTL : FAILURE_CACHE_TTL)
      end
      ServiceResult.success(items || [])
    rescue StandardError => e
      @logger.error("[Catalog::CinemetaClient] catalog failed: #{e.class}: #{e.message}")
      ServiceResult.success([])
    end

  private

    # nil means the request failed; an empty array is a real empty answer.
    def fetch_catalog(path, type, limit)
      response = @connection.get(path)
      return nil unless response.success? && response.body.is_a?(Hash)

      Array(response.body["metas"]).first(limit).map { |meta| normalize_summary(meta, type.to_s) }
    rescue Faraday::Error => e
      @logger.warn("[Catalog::CinemetaClient] catalog request failed: #{e.class}")
      nil
    end

    def search_catalog(type, encoded_query)
      response = @connection.get("catalog/#{type}/top/search=#{encoded_query}.json")
      return nil unless response.success? && response.body.is_a?(Hash)

      Array(response.body["metas"]).map { |meta| normalize_summary(meta, type) }
    rescue Faraday::Error => e
      @logger.warn("[Catalog::CinemetaClient] search request failed: #{e.class}")
      nil
    end

    # Cinemeta sends ISO timestamps, but one malformed value must not take the
    # whole title page down with it.
    def release_date(value)
      value.presence&.to_date&.to_s
    rescue Date::Error, ArgumentError, NoMethodError
      nil
    end

    def optional_ratings(imdb_id)
      @ratings.ratings(imdb_id)
    rescue StandardError => e
      @logger.warn("[Catalog::CinemetaClient] optional ratings failed: #{e.class}: #{e.message}")
      {}
    end

    def cinemeta_type(type)
      type.to_s == "show" ? "series" : type.to_s
    end

    def normalize_summary(meta, type)
      {
        imdb_id: meta["imdb_id"] || meta["id"],
        title: meta["name"],
        year: meta["releaseInfo"] || meta["year"],
        type: type.to_s == "series" ? "show" : type.to_s,
        poster_url: meta["poster"],
        imdb_rating: meta["imdbRating"]
      }
    end

    def normalize_metadata(meta, type)
      {
        imdb_id: meta["imdb_id"] || meta["id"],
        title: meta["name"],
        year: meta["year"] || meta["releaseInfo"],
        type: type,
        poster_url: meta["poster"],
        background_url: meta["background"],
        plot: meta["description"],
        genre: Array(meta["genres"]).join(", ").presence,
        director: Array(meta["director"]).join(", ").presence,
        actors: Array(meta["cast"]).join(", ").presence,
        rated: meta["certification"],
        imdb_rating: meta["imdbRating"],
        runtime: meta["runtime"],
        runtime_seconds: parse_runtime_seconds(meta["runtime"]),
        total_seasons: Array(meta["videos"]).filter_map { |video| video["season"] }.max,
        episodes: normalize_episodes(meta["videos"])
      }
    end

    def normalize_episodes(videos)
      Array(videos).select { |video| video["episode"] }.map do |video|
        {
          season: video["season"], episode: video["episode"],
          # Keep a genuinely missing name nil: Playback::EpisodeLabel decides
          # how to render it, instead of baking in a placeholder that then
          # leaks into the player and watch history.
          title: video["name"].presence,
          released: release_date(video["released"]),
          imdb_id: video["id"], overview: video["overview"], runtime: video["runtime"],
          runtime_seconds: parse_runtime_seconds(video["runtime"])
        }
      end
    end

    def parse_runtime_seconds(runtime)
      value = runtime.to_s.strip
      return if value.blank?

      if (iso = value.match(/\APT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?\z/i))
        total = (iso[1].to_i * 3600) + (iso[2].to_i * 60) + iso[3].to_i
        return total if total.positive?
      end

      hours = value[/(\d+(?:\.\d+)?)\s*(?:h|hr|hrs|hour|hours)\b/i, 1].to_f
      minutes = value[/(\d+(?:\.\d+)?)\s*(?:m|min|mins|minute|minutes)\b/i, 1].to_f
      return ((hours * 3600) + (minutes * 60)).round if hours.positive? || minutes.positive?

      numeric_minutes = value[/\A(\d+(?:\.\d+)?)\z/, 1]&.to_f
      (numeric_minutes * 60).round if numeric_minutes&.positive?
    end
  end
end
