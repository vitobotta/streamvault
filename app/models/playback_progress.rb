# frozen_string_literal: true

class PlaybackProgress < ApplicationRecord
  # Enums
  enum :content_type, { movie: 0, episode: 1 }, validate: true

  # Associations
  belongs_to :user

  TITLE_MAX_LENGTH = 500
  POSTER_URL_MAX_LENGTH = 2_048

  validates :imdb_id, :title, :watched_at, presence: true
  # Checked when the row is made: the id never changes afterwards, and a
  # legacy row must stay editable.
  validates :imdb_id, format: { with: ContentRef::IMDB_ID_PATTERN }, on: :create
  validates :title, length: { maximum: TITLE_MAX_LENGTH }
  validates :poster_url, length: { maximum: POSTER_URL_MAX_LENGTH }
  validates :progress_seconds, :duration_seconds, numericality: { greater_than_or_equal_to: 0 }
  validates :season_number, :episode_number, numericality: { greater_than_or_equal_to: 0 }
  validates :imdb_id, uniqueness: {
    scope: %i[user_id content_type season_number episode_number],
    message: "progress for this title already exists"
  }

  scope :recently_watched, -> { order(watched_at: :desc, id: :desc) }
  scope :for_show, ->(imdb_id) { episodes_only.where(imdb_id: imdb_id) }
  scope :movies_only, -> { where(content_type: :movie) }
  scope :episodes_only, -> { where(content_type: :episode) }

  def progress_percentage
    # A manual "mark watched" is authoritative even when the catalogue has no
    # runtime for the title, so it always displays as complete.
    return 100 if completed?
    return progress_seconds.positive? ? 1 : 0 unless duration_seconds.positive?

    ((progress_seconds.to_f / duration_seconds) * 100).round.clamp(0, 100)
  end

  def watched?
    episode? ? PlaybackCompletionPolicy.episode_finished?(self) : PlaybackCompletionPolicy.movie_finished?(self)
  end
end
