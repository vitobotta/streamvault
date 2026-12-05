# frozen_string_literal: true

class CollectionEntry < ApplicationRecord
  LISTS = %w[library wishlist].freeze

  enum :content_type, { movie: 0, show: 1 }, validate: true
  # Superseded by the independent in_library / in_wishlist flags. Still
  # written (library wins when both are set) so a rollback to the previous
  # release reads valid rows; nothing new should read it.
  enum :list_state, { wishlist: 0, library: 1 }, prefix: :legacy, validate: true

  # Associations
  belongs_to :user

  validates :imdb_id, :title, presence: true
  # Checked when the row is made: the id never changes afterwards, and a
  # legacy row must stay editable.
  validates :imdb_id, format: { with: ContentRef::IMDB_ID_PATTERN }, on: :create
  validates :title, length: { maximum: PlaybackProgress::TITLE_MAX_LENGTH }
  validates :poster_url, length: { maximum: PlaybackProgress::POSTER_URL_MAX_LENGTH }
  validates :imdb_id, uniqueness: { scope: :user_id, message: "already in your collection" }
  validates :series_total_episodes, numericality: { greater_than_or_equal_to: 0 }, allow_nil: true
  validates :year, numericality: { greater_than: 1800, less_than: 2100 }, allow_nil: true
  validate :on_a_list

  before_validation :sync_legacy_list_state

  scope :by_type, ->(type) { where(content_type: type) }
  scope :recently_added, -> { order(created_at: :desc) }
  scope :movies, -> { by_type(:movie) }
  scope :shows, -> { by_type(:show) }
  scope :library, -> { where(in_library: true) }
  scope :wishlist, -> { where(in_wishlist: true) }

  # JSON shape answered by the collection toggles and the status endpoint.
  # `state` is kept for a tab still running the previous JavaScript, which
  # compares it with a single list name.
  def self.membership(entry)
    {
      library: entry&.library? || false,
      wishlist: entry&.wishlist? || false,
      state: entry.nil? ? "none" : (entry.library? ? "library" : "wishlist")
    }
  end

  # Rows the previous release wrote after the flags existed: the migration's
  # release phase runs while the old container still serves, and a code-only
  # rollback keeps writing for as long as it lasts. That code sets only
  # list_state, so its rows break the invariant every row written here keeps
  # (in_library mirrors list_state == library, and a wishlist list_state means
  # in_wishlist). Old writes were exclusive, so such a row is reset to exactly
  # its list_state. Run on a schedule by LegacyCollectionWritesRepairJob until
  # list_state is dropped. Returns the number of rows repaired.
  def self.repair_legacy_writes!
    library = where(list_state: :library, in_library: false)
    wishlist = where(list_state: :wishlist, in_library: true).or(where(list_state: :wishlist, in_wishlist: false))
    library.update_all(in_library: true, in_wishlist: false, updated_at: Time.current) +
      wishlist.update_all(in_library: false, in_wishlist: true, updated_at: Time.current)
  end

  def library? = in_library?
  def wishlist? = in_wishlist?

  private

  def sync_legacy_list_state
    self.list_state = in_library? ? :library : :wishlist
  end

  # A row exists only while the title is on at least one list; the controller
  # deletes it when the last flag is cleared.
  def on_a_list
    errors.add(:base, "Add the title to the library or the wishlist") unless in_library? || in_wishlist?
  end
end
