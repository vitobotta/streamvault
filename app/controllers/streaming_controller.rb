# frozen_string_literal: true

class StreamingController < ApplicationController
  include ContentParamValidation

  layout "player"
  before_action :authenticate_user!
  # stall_telemetry is a diagnostic endpoint: it must work for a signed-in
  # account that has no debrid key yet. progress is excluded because it is a
  # fire-and-forget save that does not need the key.
  before_action :verify_debrid_key!, except: [ :progress, :stall_telemetry ]

  # POST /streaming — start stream, redirect to player page
  def create
    imdb_id = params[:imdb_id]
    type = params[:type]
    return if reject_invalid_imdb_id!(imdb_id) || reject_invalid_content_type!(type)

    selection = selected_stream(imdb_id, type)
    result = PlaybackStartService.new(current_user).start(
      imdb_id: imdb_id,
      type: type,
      season: params[:season],
      episode: params[:episode],
      title: params[:title],
      poster_url: params[:poster_url],
      requested_duration: params[:duration].presence || params[:duration_seconds].presence,
      selection: selection.merge(duration: params[:duration])
    )

    if result.success?
      redirect_to streaming_path("play", playback: result.data.to_token(user: current_user))
    else
      redirect_back fallback_location: root_path, alert: result.error_message
    end
  rescue StreamSelection::Invalid
    redirect_back fallback_location: root_path, alert: "That source link has expired. Reload the page and choose it again."
  end

  def show
    descriptor = PlaybackDescriptor.resolve(token: params[:playback], user: current_user)
    content_ref = descriptor.content_ref

    # A playback token may predate the account becoming a child account —
    # re-check the rating limit on every playback-page load.
    unless parental_content_policy.allowed?(content_ref.imdb_id)
      redirect_to root_path, alert: "This content is not available for this account."
      return
    end

    @source_token = descriptor.source_token
    @filename = descriptor.filename
    @imdb_id = content_ref.imdb_id
    @type = content_ref.type
    @season = content_ref.season
    @episode = content_ref.episode
    @title = descriptor.title || "Now Playing"
    presentation = Playback::EpisodeLabel.present(@title)
    @display_title = presentation[:title] || @title
    @display_subtitle = presentation[:subtitle]
    @position = presentation[:position]
    @poster_url = descriptor.poster_url
    @resume_at = descriptor.resume_at
    @duration = descriptor.duration
    @default_language = current_user.default_stream_language
    @preferred_languages = current_user.preferred_stream_languages
    @direct_play_hint = descriptor.direct_play_hint
    @next_episode_prompt_seconds = (Integer(ENV.fetch("NEXT_EPISODE_PROMPT_SECONDS", "90"), exception: false) || 90).clamp(0, 600)

    @direct_stream_url = direct_stream_path(source: @source_token)
    transcode_params = { source: @source_token }
    transcode_params[:start_seconds] = @resume_at if @resume_at.positive?
    @streaming_url = transcode_stream_path(transcode_params)
  rescue ApplicationToken::Invalid
    redirect_to root_path, alert: "Playback link is invalid or expired."
  end

  # GET /streaming/resume — resolve which episode/movie to play and where to
  # start, then redirect to the player page. Single entry point used by home
  # "Continue Watching" cards and the player's auto-advance.
  def resume
    if params[:after].present?
      descriptor = PlaybackDescriptor.resolve(token: params[:after], user: current_user)
      return head :bad_request unless descriptor.content_ref.show?

      next_episode = Playback::EpisodeSequence.new.next_episode_after(descriptor.content_ref)
      unless next_episode.success?
        return head :no_content if [ :series_complete, :not_released ].include?(next_episode.error_code)

        redirect_to streaming_path("play", playback: params[:after]), alert: next_episode.error_message
        return
      end

      target = {
        season: next_episode.data.season, episode: next_episode.data.episode,
        resume_at: 0, duration_seconds: next_episode.data.duration_seconds.to_i,
        title: next_episode.data.label, poster_url: descriptor.poster_url
      }
      start_resume(descriptor.content_ref.imdb_id, "show", target)
      return
    end

    type = params[:type].presence || "show"

    imdb_id = params[:imdb_id]
    if imdb_id.blank?
      redirect_back fallback_location: root_path, alert: (type == "show" ? "Show not found" : "Content not found")
      return
    end
    # Both values end up in a catalogue URL path, like the ones `create` checks.
    return if reject_invalid_imdb_id!(imdb_id) || reject_invalid_content_type!(type)

    target_result = PlaybackResumeService.new(current_user).call(imdb_id: imdb_id, type: type)
    unless target_result.success?
      redirect_back fallback_location: root_path, alert: target_result.error_message
      return
    end
    target = target_result.data
    if target[:series_complete] && ActiveModel::Type::Boolean.new.cast(params[:autoplay])
      head :no_content
      return
    end

    start_resume(imdb_id, type, target)
  rescue ApplicationToken::Invalid
    redirect_to root_path, alert: "Playback link is invalid or expired."
  end

  # Background lookup: never resolve a stream or delay the current player's startup.
  def next_episode
    descriptor = PlaybackDescriptor.resolve(token: params[:playback], user: current_user)
    return render json: { available: false } unless descriptor.content_ref.show?

    result = Playback::EpisodeSequence.new.next_episode_after(descriptor.content_ref)
    if result.success?
      render json: {
        available: true, season: result.data.season, episode: result.data.episode,
        position: Playback::EpisodeLabel.position(result.data.season, result.data.episode),
        title: result.data.label,
        url: resume_streaming_index_path(after: params[:playback], autoplay: "1")
      }
    elsif [ :series_complete, :not_released ].include?(result.error_code)
      render json: { available: false }
    else
      render json: { available: false }, status: :service_unavailable
    end
  rescue ApplicationToken::Invalid
    render json: { available: false }, status: :bad_request
  end

  # PATCH /streaming/:id/progress — save watch progress
  def progress
    content_ref = ContentRef.new(
      imdb_id: params[:imdb_id],
      type: params[:type] || "movie",
      season: params[:season],
      episode: params[:episode]
    )
    result = Playback::ProgressWriter.new(current_user).call(
      content_ref: content_ref,
      progress_seconds: params[:progress_seconds],
      duration_seconds: params[:duration_seconds],
      title: params[:title],
      poster_url: params[:poster_url]
    )
    if result.success?
      render json: { success: true }
    else
      render json: { error: result.error_message }, status: :unprocessable_content
    end
  rescue ArgumentError => e
    render json: { error: e.message }, status: :unprocessable_content
  end

  # POST /streaming/stall_telemetry — structured, credential-free
  # diagnostics correlated by a client-generated playback ID.
  def stall_telemetry
    PlaybackTelemetryService.new.record(user_id: current_user.id, attributes: params)
    render json: { recorded: true }
  end

  private

  # A chosen release arrives as a sealed token (see StreamSelection), never as
  # a URL: the client cannot name what the server fetches. With no token the
  # server picks the best listed release itself.
  def selected_stream(imdb_id, type)
    return {} if params[:selection].blank?

    StreamSelection.resolve(
      token: params[:selection],
      user: current_user,
      imdb_id: imdb_id,
      type: type,
      season: params[:season],
      episode: params[:episode]
    )
  end

  def start_resume(imdb_id, type, target)
    result = PlaybackStartService.new(current_user).resume(imdb_id: imdb_id, type: type, target: target)
    if result.success?
      redirect_to streaming_path("play", playback: result.data.to_token(user: current_user))
    else
      redirect_back fallback_location: root_path, alert: result.error_message
    end
  end

  def verify_debrid_key!
    return if debrid_access_configured?

    redirect_to settings_path, alert: "Debrid API key not configured. Add your own in Settings, or ask an administrator to set a team key."
  end
end
