# frozen_string_literal: true

require "rails_helper"

RSpec.describe LegacyCollectionWritesRepairJob do
  let(:user) { create(:user) }

  # The previous release writes list_state only, never the flags.
  def legacy_insert(list_state, imdb_id)
    CollectionEntry.insert_all!([ {
      user_id: user.id, imdb_id: imdb_id, title: "Legacy #{imdb_id}", content_type: 0,
      list_state: CollectionEntry.list_states.fetch(list_state),
      created_at: Time.current, updated_at: Time.current
    } ])
    CollectionEntry.find_by!(user: user, imdb_id: imdb_id)
  end

  def legacy_update(entry, list_state)
    entry.update_columns(list_state: CollectionEntry.list_states.fetch(list_state))
  end

  it "puts rows the previous release inserted on their list" do
    wishlisted = legacy_insert("wishlist", "tt0000001")
    shelved = legacy_insert("library", "tt0000002")
    expect(wishlisted).to have_attributes(in_library: false, in_wishlist: false)

    described_class.perform_now

    expect(wishlisted.reload).to have_attributes(in_library: false, in_wishlist: true)
    expect(shelved.reload).to have_attributes(in_library: true, in_wishlist: false)
    expect(user.collection_entries.wishlist).to contain_exactly(wishlisted)
    expect(user.collection_entries.library).to contain_exactly(shelved)
  end

  it "applies a move the previous release made as the exclusive move it was" do
    moved_to_library = create(:collection_entry, :wishlist, user: user)
    legacy_update(moved_to_library, "library")
    moved_to_wishlist = create(:collection_entry, :both_lists, user: user)
    legacy_update(moved_to_wishlist, "wishlist")

    described_class.perform_now

    expect(moved_to_library.reload).to have_attributes(in_library: true, in_wishlist: false)
    expect(moved_to_wishlist.reload).to have_attributes(in_library: false, in_wishlist: true)
    expect([ moved_to_library, moved_to_wishlist ]).to all(be_valid)
  end

  it "leaves every row the current release wrote untouched" do
    rows = [
      create(:collection_entry, :library, user: user),
      create(:collection_entry, :wishlist, user: user),
      create(:collection_entry, :both_lists, user: user)
    ]
    before = rows.map { |row| row.reload.attributes }

    expect(CollectionEntry.repair_legacy_writes!).to eq(0)
    expect(rows.map { |row| row.reload.attributes }).to eq(before)
  end

  it "is scheduled on the production worker" do
    schedule = YAML.load_file(Rails.root.join("config/recurring.yml")).fetch("production")

    expect(schedule.values).to include(hash_including("class" => described_class.name))
  end
end
