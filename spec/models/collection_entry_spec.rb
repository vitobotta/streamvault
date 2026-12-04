require 'rails_helper'

RSpec.describe CollectionEntry, type: :model do
  describe "associations" do
    it { is_expected.to belong_to(:user) }
  end

  describe "validations" do
    subject { build(:collection_entry) }

    it { is_expected.to validate_presence_of(:imdb_id) }
    it { is_expected.to validate_presence_of(:title) }
    it { is_expected.to validate_uniqueness_of(:imdb_id).scoped_to(:user_id).with_message("already in your collection") }
    it { is_expected.to validate_numericality_of(:series_total_episodes).is_greater_than_or_equal_to(0).allow_nil }
    it { is_expected.to validate_numericality_of(:year).is_greater_than(1800).is_less_than(2100).allow_nil }
    it { is_expected.to define_enum_for(:content_type).with_values(movie: 0, show: 1) }
    it { is_expected.to define_enum_for(:list_state).with_values(wishlist: 0, library: 1).with_prefix(:legacy) }

    it "requires at least one list" do
      entry = build(:collection_entry, in_library: false, in_wishlist: false)
      expect(entry).not_to be_valid
      expect(entry.errors[:base]).to include("Add the title to the library or the wishlist")
    end
  end

  describe "library and wishlist flags" do
    it "keeps a title on both lists at once" do
      entry = create(:collection_entry, :both_lists)
      expect(entry.reload).to be_library
      expect(entry).to be_wishlist
    end

    # The previous release reads list_state, so it must stay a valid single answer.
    it "keeps the legacy list_state in step, library winning when both are set" do
      expect(create(:collection_entry, :both_lists).reload).to be_legacy_library
      expect(create(:collection_entry, :wishlist).reload).to be_legacy_wishlist
      entry = create(:collection_entry, :library)
      entry.update!(in_library: false, in_wishlist: true)
      expect(entry.reload).to be_legacy_wishlist
    end

    it "describes membership for the toggles" do
      expect(described_class.membership(build(:collection_entry, :both_lists)))
        .to eq(library: true, wishlist: true, state: "library")
      expect(described_class.membership(build(:collection_entry, :wishlist)))
        .to eq(library: false, wishlist: true, state: "wishlist")
      expect(described_class.membership(nil)).to eq(library: false, wishlist: false, state: "none")
    end
  end

  describe "scopes" do
    let!(:user) { create(:user) }
    let!(:movie) { create(:collection_entry, user: user, content_type: :movie, created_at: 2.hours.ago) }
    let!(:show) { create(:collection_entry, user: user, content_type: :show, created_at: 1.hour.ago) }
    let!(:wish) { create(:collection_entry, :wishlist, user: user) }
    let!(:both) { create(:collection_entry, :both_lists, user: user, created_at: 3.hours.ago) }

    it "filters by content type" do
      expect(described_class.movies).to contain_exactly(movie, wish, both)
      expect(described_class.shows).to contain_exactly(show)
    end

    it "filters library and wishlist membership" do
      expect(described_class.library).to contain_exactly(movie, show, both)
      expect(described_class.wishlist).to contain_exactly(wish, both)
    end

    it "orders newest entries first" do
      expect(described_class.recently_added.first).to eq(wish)
    end
  end
end
