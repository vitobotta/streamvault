# frozen_string_literal: true

# Sign-up only. Account edits live in Settings, and the routes for Devise's
# own edit, update and delete actions are not drawn (see config/routes.rb).
class Users::RegistrationsController < Devise::RegistrationsController
  before_action :redirect_when_signups_disabled, only: [ :new, :create ]

  private

  def redirect_when_signups_disabled
    return if signups_enabled?

    redirect_to new_session_path(resource_name), alert: "New signups are disabled."
  end
end
