# frozen_string_literal: true

# Authentication for controllers that include ActionController::Live.
#
# Live runs the action, callbacks included, in its own thread. Devise's
# authenticate_user! signals failure with throw(:warden), which only the
# request thread catches, so in a Live controller it surfaces as an
# UncaughtThrowError (a 500). These endpoints are fetched by the player, not
# navigated to, so a plain 401 is also the right answer.
module LiveStreamAuthentication
  extend ActiveSupport::Concern

  included do
    before_action :require_signed_in_user
  end

  private

  def require_signed_in_user
    head :unauthorized unless user_signed_in?
  end
end
