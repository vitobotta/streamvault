# frozen_string_literal: true

class PlaybackCompletionPolicy
  MOVIE_PERCENTAGE = 95
  EPISODE_RATIO = 0.98

  # Compares whole seconds, exactly as Playback::ContinueWatchingQuery does in
  # SQL. The rounded display percentage called 94.5% finished while the row
  # was still listed under Continue watching.
  def self.movie_finished?(entry)
    return false unless entry
    return true if entry.completed?

    duration = entry.duration_seconds.to_i
    duration.positive? && entry.progress_seconds.to_i * 100 >= duration * MOVIE_PERCENTAGE
  end

  def self.episode_finished?(entry)
    return false unless entry
    return true if entry.completed?

    duration = entry.duration_seconds.to_i
    duration.positive? && entry.progress_seconds.to_f.fdiv(duration) >= EPISODE_RATIO
  end
end
