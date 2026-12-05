# frozen_string_literal: true

class PlaybackStartService
  MIN_KNOWN_DURATION_SECONDS = 60
  MAX_KNOWN_DURATION_SECONDS = 24 * 60 * 60

  def initialize(user, streaming_service: Streams::Resolver.new(user), catalog: Catalog::CinemetaClient.new, parental: nil, logger: Rails.logger)
    @user = user
    @streaming_service = streaming_service
    @catalog = catalog
    @parental = parental || ParentalControls::ContentPolicy.new(user)
    @logger = logger
  end

  def start(imdb_id:, type:, season: nil, episode: nil, title: nil, poster_url: nil, requested_duration: nil, selection: {})
    content_ref = ContentRef.new(imdb_id: imdb_id, type: type, season: season, episode: episode)
    # Providers list streams per episode. A series id on its own would be
    # sent to them as a film lookup and answer with nothing, or the wrong file.
    return ServiceResult.failure("Choose an episode to play.") if content_ref.show? && !content_ref.episode?

    restricted = reject_restricted_content(content_ref)
    return restricted if restricted

    stream_result = resolve_stream(content_ref, selection)
    return stream_result if stream_result.failure?

    progress_entry = find_progress_entry(imdb_id, type, season, episode)
    duration = duration_for(
      imdb_id: imdb_id,
      type: type,
      season: season,
      episode: episode,
      progress_entry: progress_entry,
      requested_duration: requested_duration
    )

    ServiceResult.success(
      playback_descriptor(
        stream: stream_result.data,
        content_ref: content_ref,
        title: canonical_title(content_ref, title),
        poster_url: poster_url,
        resume_at: resume_position(progress_entry),
        duration: duration
      )
    )
  rescue ArgumentError => e
    ServiceResult.failure(e.message)
  end

  def resume(imdb_id:, type:, target:)
    content_ref = ContentRef.new(
      imdb_id: imdb_id,
      type: type,
      season: target[:season],
      episode: target[:episode]
    )
    restricted = reject_restricted_content(content_ref)
    return restricted if restricted

    stream_result = @streaming_service.start(content_ref)
    return stream_result if stream_result.failure?

    ServiceResult.success(
      playback_descriptor(
        stream: stream_result.data,
        content_ref: content_ref,
        title: canonical_title(content_ref, target[:title]),
        poster_url: target[:poster_url],
        resume_at: target[:resume_at],
        duration: target[:duration_seconds]
      )
    )
  rescue ArgumentError => e
    ServiceResult.failure(e.message)
  end

  private

  # The player label is server-owned.  Any entry point that forgets to send a
  # title, or that still carries the previous episode's title (auto-advance),
  # gets the catalogue label for the episode actually being played.
  def canonical_title(content_ref, requested_title)
    requested = requested_title.to_s.presence
    return requested unless content_ref.show?

    # A label that already carries this episode's position is the one a
    # previous lookup produced — trust it so auto-advance stays off the
    # metadata path entirely.  Only blank or bare show titles are resolved,
    # which is how episode rows written before this change reach the player.
    position = Playback::EpisodeLabel.position(content_ref.season, content_ref.episode)
    return requested if position && requested&.include?(position)

    context = episode_context(content_ref)
    return requested unless context.success?

    context.data[:label].presence || requested
  end

  # One catalogue lookup per episode, shared by the label and the fallback
  # duration.  A start used to resolve metadata twice, so a cold cache or a
  # metadata outage could block for two full timeouts instead of one.
  def episode_context(content_ref)
    @episode_contexts ||= {}
    key = [ content_ref.imdb_id, content_ref.season, content_ref.episode ]
    return @episode_contexts[key] if @episode_contexts.key?(key)

    @episode_contexts[key] = Playback::EpisodeContext.new(catalog: @catalog).call(
      imdb_id: content_ref.imdb_id,
      season: content_ref.season,
      episode: content_ref.episode
    )
  end

  # Child accounts may never start playback of titles above their rating
  # limit, whatever entry point (start/resume) requested it.  Returns a
  # failure result when restricted, nil when playback may proceed.
  def reject_restricted_content(content_ref)
    return nil if @parental.allowed?(content_ref.imdb_id)

    ServiceResult.failure("This content is not available for this account.")
  end

  def resolve_stream(content_ref, selection)
    if selection[:resolve_url].present?
      candidate = StreamCandidate.new(
        resolve_url: selection[:resolve_url],
        filename: selection[:filename],
        raw_size: selection[:raw_size],
        video_codec: selection[:video_codec],
        compatibility_score: selection[:compatibility_score],
        provider: selection[:provider]
      )
      @streaming_service.resolve(candidate, content_ref: content_ref, duration: selection[:duration])
    else
      @streaming_service.start(content_ref)
    end
  end

  def playback_descriptor(stream:, content_ref:, title:, poster_url:, resume_at:, duration:)
    source = stream[:source]
    source ||= ResolvedSource.new(url: stream.fetch(:streaming_url), filename: stream[:filename])

    PlaybackDescriptor.new(
      source_token: ResolvedSource.issue(user: @user, url: source.url, filename: source.filename, service: source.respond_to?(:service) ? source.service : nil),
      filename: source.filename,
      content_ref: content_ref,
      title: title,
      poster_url: poster_url,
      resume_at: resume_at,
      duration: normalized_duration_seconds(duration),
      direct_play_hint: stream[:direct_play_hint]
    )
  end

  # A finished title plays from the start. Its saved position is the end of
  # the file (exactly the end after "mark watched"), so resuming there opened
  # the player on the last frame.
  def resume_position(progress_entry)
    return nil unless progress_entry

    progress_entry.watched? ? 0 : progress_entry.progress_seconds
  end

  def find_progress_entry(imdb_id, type, season, episode)
    @user.playback_progresses.find_by(
      imdb_id: imdb_id,
      content_type: type == "show" ? :episode : :movie,
      season_number: type == "show" ? season.to_i : 0,
      episode_number: type == "show" ? episode.to_i : 0
    )
  end

  def duration_for(imdb_id:, type:, season:, episode:, progress_entry:, requested_duration:)
    saved_duration = normalized_duration_seconds(progress_entry&.duration_seconds)
    return saved_duration if saved_duration.positive?

    requested = normalized_duration_seconds(requested_duration)
    return requested if requested.positive?

    # A show resolves its episode list once.  When that lookup failed the
    # duration is unknown, and asking again would only repeat the same timeout.
    if type == "show" && season.present? && episode.present?
      context = episode_context(ContentRef.new(imdb_id: imdb_id, type: type, season: season, episode: episode))
      return context.success? ? normalized_duration_seconds(context.data[:duration_seconds]) : 0
    end

    metadata_duration_seconds(imdb_id, type, season, episode)
  end

  def metadata_duration_seconds(imdb_id, type, season, episode)
    result = @catalog.metadata(imdb_id, type, include_ratings: false)
    return 0 if result.failure?

    if type == "show" && season.present? && episode.present?
      selected_episode = result.data[:episodes]&.find do |candidate|
        candidate[:season].to_i == season.to_i && candidate[:episode].to_i == episode.to_i
      end
      return normalized_duration_seconds(selected_episode&.dig(:runtime_seconds))
    end

    normalized_duration_seconds(result.data[:runtime_seconds])
  rescue StandardError => e
    @logger.warn("[PlaybackStartService] duration metadata lookup failed: #{e.message}")
    0
  end

  def normalized_duration_seconds(value)
    seconds = value.to_i
    return seconds if seconds.between?(MIN_KNOWN_DURATION_SECONDS, MAX_KNOWN_DURATION_SECONDS)

    0
  end
end
