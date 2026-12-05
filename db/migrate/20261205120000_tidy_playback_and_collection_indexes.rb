# frozen_string_literal: true

# Every reader of playback_progresses filters by user and then orders by
# watched_at (watch history, Continue watching, resume), but the only index
# on watched_at was global. The row is rewritten every five seconds per
# active player, so each index that no query uses is paid for on every save.
#
# The removed single-column and two-column indexes are all left prefixes of
# a wider index on the same table, which serves the same lookups.
class TidyPlaybackAndCollectionIndexes < ActiveRecord::Migration[8.1]
  def change
    add_index :playback_progresses, [ :user_id, :watched_at ], name: "idx_playback_progresses_recent", if_not_exists: true

    remove_index :playback_progresses, column: :watched_at, name: "index_playback_progresses_on_watched_at", if_exists: true
    remove_index :playback_progresses, column: :user_id, name: "index_playback_progresses_on_user_id", if_exists: true
    remove_index :playback_progresses, column: [ :user_id, :imdb_id ], name: "idx_playback_progresses_content", if_exists: true

    remove_index :collection_entries, column: :user_id, name: "index_collection_entries_on_user_id", if_exists: true
    # A two-value column that is never queried without user_id.
    remove_index :collection_entries, column: :content_type, name: "index_collection_entries_on_content_type", if_exists: true

    remove_index :playlist_items, column: :playlist_id, name: "index_playlist_items_on_playlist_id", if_exists: true
    remove_index :playlists, column: :user_id, name: "index_playlists_on_user_id", if_exists: true
  end
end
