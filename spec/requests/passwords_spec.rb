require "rails_helper"

RSpec.describe "Password reset", type: :request do
  let(:user) { create(:user) }

  context "when mail delivery is configured" do
    it "renders the request form" do
      get new_user_password_path

      expect(response).to have_http_status(:ok)
    end

    it "answers a known and an unknown address the same way" do
      post user_password_path, params: { user: { email: user.email } }
      known = [ response.status, response.location, flash[:notice] ]

      post user_password_path, params: { user: { email: "nobody@example.com" } }
      unknown = [ response.status, response.location, flash[:notice] ]

      expect(known).to eq(unknown)
      expect(known.first).to eq(303).or eq(302)
    end
  end

  context "when mail delivery is not configured" do
    around do |example|
      previous = Rails.configuration.x.password_reset_enabled
      Rails.configuration.x.password_reset_enabled = false
      example.run
    ensure
      Rails.configuration.x.password_reset_enabled = previous
    end

    it "sends the form back to sign-in with the way out" do
      get new_user_password_path

      expect(response).to redirect_to(new_user_session_path)
      expect(flash[:alert]).to include("Ask an administrator")
    end

    it "does not accept a reset request" do
      expect {
        post user_password_path, params: { user: { email: user.email } }
      }.not_to change { ActionMailer::Base.deliveries.size }

      expect(response).to redirect_to(new_user_session_path)
      expect(user.reload.reset_password_token).to be_nil
    end
  end
end

RSpec.describe "Account routes", type: :request do
  it "does not draw the Devise account edit, update or delete routes" do
    sign_in create(:user)

    expect { Rails.application.routes.recognize_path("/users/edit") }.to raise_error(ActionController::RoutingError)
    expect { Rails.application.routes.recognize_path("/users", method: :put) }.to raise_error(ActionController::RoutingError)
    expect { Rails.application.routes.recognize_path("/users", method: :delete) }.to raise_error(ActionController::RoutingError)
  end
end
