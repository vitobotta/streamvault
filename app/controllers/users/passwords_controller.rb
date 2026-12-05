# frozen_string_literal: true

# Password reset by mail. Without mail delivery the form could only fail, so
# every action sends the visitor back to sign-in with the way out.
class Users::PasswordsController < Devise::PasswordsController
  prepend_before_action :require_mail_delivery

  private

  def require_mail_delivery
    return if password_reset_available?

    redirect_to new_session_path(resource_name),
                alert: "Password reset by email is not set up on this server. Ask an administrator to reset your password."
  end
end
