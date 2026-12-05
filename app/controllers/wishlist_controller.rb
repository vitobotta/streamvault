# frozen_string_literal: true

class WishlistController < ApplicationController
  before_action :authenticate_user!

  def index
    entries = current_user.collection_entries.wishlist
    entries = entries.by_type(params[:type]) if params[:type].present?
    entries = entries.recently_added
    # Child accounts only ever see titles within their rating limit.
    @pagination = visible_page(entries)
    @entries = @pagination.items.to_a
  end
end
