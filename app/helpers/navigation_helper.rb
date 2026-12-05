# frozen_string_literal: true

# Where the "Back to ..." link on a title page points.
module NavigationHelper
  NUMBER_PARAM = /\A\d{1,6}\z/
  # Query values carried from the referring list page, each with the shape it
  # must have. Anything else in the referer's query is dropped.
  BACK_PARAM_FORMATS = {
    "q" => /\A.{1,200}\z/m,
    "type" => /\A(?:movie|show)\z/,
    "page" => NUMBER_PARAM,
    "per_page" => NUMBER_PARAM
  }.freeze

  # Returns [path, label].
  #
  # The Referer is attacker-controlled. It only selects one of the app's own
  # list routes and supplies whitelisted query values, so the result is always
  # a path built by a route helper and never carries the referer's scheme or
  # host.
  def content_back_link
    referer = same_origin_referer
    query = referer ? back_query(referer) : {}

    case referer&.path.to_s.chomp("/")
    when search_index_path
      [ search_index_path(query.slice("q", "page", "per_page")), "Back to search" ]
    when library_index_path
      [ library_index_path(query.slice("type", "page", "per_page")), "Back to library" ]
    when wishlist_index_path
      [ wishlist_index_path(query.slice("type", "page", "per_page")), "Back to wishlist" ]
    when watch_history_index_path
      [ watch_history_index_path(query.slice("page", "per_page")), "Back to history" ]
    when playlists_path
      [ playlists_path, "Back to playlists" ]
    when %r{\A/playlists/(\d+)\z}
      [ playlist_path(Regexp.last_match(1)), "Back to playlist" ]
    else
      [ root_path, "Back to home" ]
    end
  end

  private

  def same_origin_referer
    uri = URI.parse(request.referer.to_s)
    return unless uri.is_a?(URI::HTTP)
    return unless uri.scheme == request.scheme && uri.host == request.host && uri.port == request.port

    uri
  rescue URI::InvalidURIError
    nil
  end

  def back_query(referer)
    Rack::Utils.parse_query(referer.query.to_s).select do |key, value|
      format = BACK_PARAM_FORMATS[key]
      format && value.is_a?(String) && value.valid_encoding? && value.match?(format)
    end
  rescue ArgumentError, RangeError
    # A query Rack cannot parse (bad escapes, too many pairs) carries nothing.
    {}
  end
end
