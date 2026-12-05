# frozen_string_literal: true

# Library and wishlist membership. Two request shapes:
#
# * `list` + `active` sets one list and leaves the other untouched, so a title
#   can be on both. This is what the toggles send.
# * `state` (library / wishlist / none) is the older exclusive form: it puts
#   the title on exactly that list, or removes it from both. The wishlist
#   card's "Move to library" uses it, and so does a tab still running the
#   previous JavaScript.
class CollectionsController < ApplicationController
  WRITE_ATTEMPTS = 2

  before_action :authenticate_user!

  def update
    flags = requested_flags
    unless flags
      render json: { error: "Invalid collection state" }, status: :unprocessable_content
      return
    end
    return if reject_restricted_addition(flags)

    respond_with_entry(persist_flags!(flags))
  rescue ActiveRecord::RecordInvalid => e
    respond_to do |format|
      format.html { redirect_back fallback_location: root_path, alert: e.record.errors.full_messages.join(", ") }
      format.json { render json: { error: e.record.errors.full_messages.join(", ") }, status: :unprocessable_content }
    end
  rescue ActiveRecord::RecordNotFound, ActiveRecord::RecordNotUnique, ActiveRecord::StaleObjectError
    respond_to do |format|
      format.html { redirect_back fallback_location: root_path, alert: "Collection changed concurrently. Please try again." }
      format.json { render json: { error: "Collection changed concurrently. Please try again." }, status: :conflict }
    end
  end

  private

  # A child account cannot save a title above its rating limit. Removing is
  # always allowed, so a title saved before the limit applied can be cleared.
  def reject_restricted_addition(flags)
    return false unless flags.values.any?
    return false if parental_content_policy.allowed?(entry_params[:imdb_id])

    message = "This content is not available for this account."
    respond_to do |format|
      format.html { redirect_back fallback_location: root_path, alert: message }
      format.json { render json: { error: message }, status: :forbidden }
    end
    true
  end

  # { in_library: bool }, { in_wishlist: bool }, both, or nil when invalid.
  def requested_flags
    if params.key?(:list)
      list = params[:list].to_s
      active = ActiveModel::Type::Boolean.new.cast(params[:active].presence)
      return nil unless CollectionEntry::LISTS.include?(list) && !active.nil?

      { "in_#{list}": active }
    else
      state = params[:state].to_s
      return nil unless CollectionEntry::LISTS.include?(state) || state == "none"

      { in_library: state == "library", in_wishlist: state == "wishlist" }
    end
  end

  # Returns the saved entry, or nil once the title is on no list.
  def persist_flags!(flags)
    attempts = 0
    imdb_id = entry_params[:imdb_id]
    details = entry_params.except(:imdb_id)
    adding = flags.values.any?
    scope = current_user.collection_entries

    begin
      entry = scope.find_by(imdb_id: imdb_id)
      return nil if entry.nil? && !adding

      entry ||= scope.create_or_find_by!(imdb_id: imdb_id) do |candidate|
        candidate.assign_attributes(details.merge(flags))
      end

      entry.with_lock do
        entry.assign_attributes(flags)
        entry.assign_attributes(details) if adding
        if entry.in_library? || entry.in_wishlist?
          entry.save!
        else
          entry.destroy!
          entry = nil
        end
      end
      entry
    rescue ActiveRecord::RecordNotFound, ActiveRecord::RecordNotUnique, ActiveRecord::StaleObjectError
      attempts += 1
      retry if attempts < WRITE_ATTEMPTS

      raise
    end
  end

  def respond_with_entry(entry)
    respond_to do |format|
      format.html { redirect_back fallback_location: root_path, notice: "Collection updated." }
      format.json { render json: { ok: true }.merge(CollectionEntry.membership(entry)) }
    end
  end

  def entry_params
    params.require(:collection_entry).permit(:content_type, :imdb_id, :title, :poster_url, :year)
  end
end
