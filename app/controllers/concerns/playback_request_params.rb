# frozen_string_literal: true

# Normalises the request values every playback endpoint accepts, so the
# transcode, direct-play and HLS paths cannot drift apart again.
module PlaybackRequestParams
  extend ActiveSupport::Concern

  MAX_START_SECONDS = 24 * 60 * 60

  private

  # Client-generated correlation id. It is written to the log, so keep it to
  # a short token.
  def normalized_playback_id(value)
    value.to_s.gsub(/[^a-zA-Z0-9_-]/, "").first(80).presence || "unknown"
  end

  # Infinity, NaN and negative offsets become 0; nothing plays past a day.
  def normalized_start_seconds(value)
    seconds = value.to_f
    return 0 unless seconds.finite? && seconds.positive?

    [ seconds, MAX_START_SECONDS ].min
  end
end
