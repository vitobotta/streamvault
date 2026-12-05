# frozen_string_literal: true

module Catalog
  class OmdbClient
    CACHE_TTL = 1.hour
    FAILURE_CACHE_TTL = 1.minute
    NOT_FOUND = /not found|incorrect imdb/i

    def initialize(api_key: ENV.fetch("OMDB_API_KEY", ""), connection: nil, cache: Rails.cache, logger: Rails.logger)
      @api_key = api_key
      @connection = connection || Faraday.new(url: "https://www.omdbapi.com") do |faraday|
        faraday.response :json
        faraday.adapter Faraday.default_adapter
        faraday.options.timeout = 5
        faraday.options.open_timeout = 3
      end
      @cache = cache
      @logger = logger
    end

    def configured?
      @api_key.present? && @api_key != "your_omdb_api_key_here"
    end

    def ratings(imdb_id)
      return {} unless configured?

      cache_key = "catalog/omdb/ratings/#{imdb_id}"
      cached = @cache.read(cache_key)
      return cached if cached

      ratings = fetch_ratings(imdb_id)
      # An unknown title is a real answer and is kept for the hour. A failed
      # request (rate limit, bad key, outage) is retried soon: storing it as
      # "no ratings" also made the parental filter treat the title as unrated
      # for a day.
      @cache.write(cache_key, ratings || {}, expires_in: ratings ? CACHE_TTL : FAILURE_CACHE_TTL)
      ratings || {}
    rescue StandardError => e
      @logger.warn("[Catalog::OmdbClient] ratings failed: #{e.class}: #{e.message}")
      {}
    end

    private

    # nil means the request failed.
    def fetch_ratings(imdb_id)
      response = @connection.get("", { i: imdb_id, tomatoes: "true", apikey: @api_key })
      data = response.body
      return nil unless response.success? && data.is_a?(Hash)
      return (data["Error"].to_s.match?(NOT_FOUND) ? {} : nil) unless data["Response"] == "True"

      ratings = data["Ratings"].is_a?(Array) ? data["Ratings"].select { |rating| rating.is_a?(Hash) } : []
      rotten_tomatoes = ratings.find { |rating| rating["Source"] == "Rotten Tomatoes" }
      {
        rated: data["Rated"] != "N/A" ? data["Rated"] : nil,
        rt_rating: rotten_tomatoes&.fetch("Value", nil),
        metascore: data["Metascore"] != "N/A" ? data["Metascore"] : nil
      }
    end
  end
end
