class ApplicationController < ActionController::Base
  # Changes to the importmap will invalidate the etag for HTML responses
  stale_when_importmap_changes

  helper_method :signups_enabled?, :password_reset_available?, :debrid_access_configured?

  rescue_from ActiveRecord::RecordNotFound do
    respond_to do |format|
      format.html { redirect_back fallback_location: root_path, alert: "Record not found." }
      format.json { render json: { error: "Not found" }, status: :not_found }
    end
  end

  # Whether new user self-registration is enabled via ENV
  def signups_enabled?
    ENV["ENABLE_SIGNUPS"] == "true"
  end

  # Reset links are sent by mail, so the flow exists only where mail can be
  # delivered. Production turns this on by setting SMTP_ADDRESS.
  def password_reset_available?
    Rails.configuration.x.password_reset_enabled != false
  end

  # True when playback can resolve streams: the account has a key (own, team,
  # or environment), or a shared AIOStreams instance supplies its own debrid
  # credentials.
  def debrid_access_configured?
    current_user&.debrid_configured? || StreamProvider.keyless_provider_available?
  end

  private

  # Rating-limit policy for child accounts (a no-op for regular accounts).
  def parental_content_policy
    ParentalControls::ContentPolicy.new(current_user)
  end

  # One page of a listing. A child account's rows are rating-filtered before
  # they are sliced: filtering a page after the fact left short pages and a
  # total that counted titles the account can never see. Ratings are cached
  # per title for a week, so only the first visit pays for the whole list.
  def visible_page(relation)
    options = { page: params.fetch(:page, 1), per_page: params.fetch(:per_page, 25) }
    policy = parental_content_policy
    return PageSlice.from_relation(relation, **options) unless policy.child_account?

    PageSlice.from_array(policy.filter(relation.to_a), **options)
  end

  def require_admin!
    return if current_user&.admin?

    redirect_to root_path, alert: "That page is restricted to administrators."
  end
end
