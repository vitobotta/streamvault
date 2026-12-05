# frozen_string_literal: true

class SearchController < ApplicationController
  MAX_QUERY_LENGTH = 120

  before_action :authenticate_user!

  def index
    # A title is never this long; the cap keeps a pasted page out of the
    # upstream URL and the cache key.
    @query = params[:q].to_s.strip.first(MAX_QUERY_LENGTH).presence

    if @query.present?
      catalog = Catalog::CinemetaClient.new
      result = catalog.search(@query)
      all_results = result.success? ? result.data : []
      @error = result.failure? ? result.error_message : nil

      # Child accounts only ever see titles within their rating limit.
      all_results = parental_content_policy.filter(all_results)

      @pagination = PageSlice.from_array(
        all_results,
        page: params.fetch(:page, 1),
        per_page: params.fetch(:per_page, 25),
        max_per_page: 200
      )
      @results = @pagination.items
    else
      @pagination = PageSlice.from_array([], page: 1, per_page: 25, max_per_page: 200)
      @results = @pagination.items
    end
  end
end
