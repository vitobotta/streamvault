# frozen_string_literal: true

# Library and wishlist become independent: a title can be on both. The old
# exclusive `list_state` column stays and the model keeps it in step (library
# wins when both are set), so the previous release still reads valid rows
# after a rollback. Dropping it is a separate, later change.
class AddListFlagsToCollectionEntries < ActiveRecord::Migration[8.1]
  def up
    add_column :collection_entries, :in_library, :boolean, default: false, null: false
    add_column :collection_entries, :in_wishlist, :boolean, default: false, null: false

    yes = connection.quoted_true
    # list_state: wishlist = 0, library = 1 (CollectionEntry enum).
    execute "UPDATE collection_entries SET in_library = #{yes} WHERE list_state = 1"
    execute "UPDATE collection_entries SET in_wishlist = #{yes} WHERE list_state = 0"

    add_index :collection_entries, [ :user_id, :in_library ], name: "idx_collection_entries_library"
    add_index :collection_entries, [ :user_id, :in_wishlist ], name: "idx_collection_entries_wishlist"
  end

  def down
    remove_index :collection_entries, name: "idx_collection_entries_wishlist"
    remove_index :collection_entries, name: "idx_collection_entries_library"
    remove_column :collection_entries, :in_wishlist
    remove_column :collection_entries, :in_library
  end
end
