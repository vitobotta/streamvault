require "rails_helper"

# The test environment whitelists loopback and uses a null cache, so these
# examples give Rack::Attack a real counter store and a public client address.
RSpec.describe "Rate limiting", type: :request do
  let(:remote) { { "REMOTE_ADDR" => "203.0.113.9" } }
  let(:user) { create(:user) }

  around do |example|
    previous = Rack::Attack.cache.store
    Rack::Attack.cache.store = ActiveSupport::Cache::MemoryStore.new
    example.run
  ensure
    Rack::Attack.cache.store = previous
  end

  def attempt_sign_in(path = user_session_path, email: "someone@example.com")
    post path, params: { user: { email: email, password: "wrong-password" } }, headers: remote
  end

  it "limits sign-in attempts per address and says when to retry" do
    window = 15.minutes.to_i
    # Ten seconds into a window, so the time left is known.
    travel_to Time.zone.at(((Time.current.to_i / window) * window) + 10) do
      5.times { attempt_sign_in }
      expect(response).not_to have_http_status(:too_many_requests)

      attempt_sign_in

      expect(response).to have_http_status(:too_many_requests)
      expect(response.headers["Retry-After"]).to eq((window - 10).to_s)
      expect(response.body).to include("Rate limit exceeded")
    end
  end

  it "counts a format suffix as the same sign-in route" do
    5.times { attempt_sign_in("/users/sign_in.html") }

    attempt_sign_in("/users/sign_in")

    expect(response).to have_http_status(:too_many_requests)
  end

  it "limits guesses against one account across many addresses" do
    10.times do |index|
      post user_session_path,
           params: { user: { email: " #{user.email.upcase} ", password: "wrong-password" } },
           headers: { "REMOTE_ADDR" => "203.0.113.#{index + 10}" }
    end
    expect(response).not_to have_http_status(:too_many_requests)

    post user_session_path,
         params: { user: { email: user.email, password: "wrong-password" } },
         headers: { "REMOTE_ADDR" => "203.0.113.99" }

    expect(response).to have_http_status(:too_many_requests)
  end

  it "survives a malformed sign-in body" do
    post user_session_path, params: { user: "not-a-hash" }, headers: remote

    expect(response).not_to have_http_status(:internal_server_error)
  end

  it "limits password reset requests per address" do
    5.times { post user_password_path, params: { user: { email: "someone@example.com" } }, headers: remote }
    expect(response).not_to have_http_status(:too_many_requests)

    post user_password_path, params: { user: { email: "someone@example.com" } }, headers: remote

    expect(response).to have_http_status(:too_many_requests)
  end

  context "when signed in" do
    before { sign_in user }

    it "limits progress saves on the route the player really uses" do
      params = { imdb_id: "tt1375666", type: "movie", progress_seconds: 0, duration_seconds: 0 }

      40.times { patch progress_streaming_path("play"), params: params }
      expect(response).to have_http_status(:unprocessable_content)

      patch progress_streaming_path("play"), params: params

      expect(response).to have_http_status(:too_many_requests)
    end

    it "limits child-lock guesses without limiting ordinary settings saves" do
      6.times { patch settings_path, params: { user: { default_language: "ENG" } } }
      expect(response).not_to have_http_status(:too_many_requests)

      5.times { patch settings_path, params: { user: { child_lock_current_password: "0000", child_account: "0" } } }
      expect(response).not_to have_http_status(:too_many_requests)

      patch settings_path, params: { user: { child_lock_current_password: "0000", child_account: "0" } }

      expect(response).to have_http_status(:too_many_requests)
    end
  end
end
