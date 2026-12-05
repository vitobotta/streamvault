# frozen_string_literal: true

# Rate limiting via rack-attack. Anonymous endpoints are limited per IP,
# signed-in endpoints per user id. A request over a limit gets 429 with a
# Retry-After header.

class Rack::Attack
  # The Rails cache (Solid Cache, database-backed) shares the counters across
  # every Puma worker.
  Rack::Attack.cache.store = Rails.cache

  SAFE_IPS = (Rails.env.development? || Rails.env.test? ? %w[127.0.0.1 ::1] : []).freeze
  PROGRESS_PATH = %r{\A/streaming/[^/]+/progress\z}

  # Rack::Attack::Request has no remote_ip; fall back to Rack's own reading.
  def self.client_ip(req)
    req.respond_to?(:remote_ip) ? req.remote_ip : req.ip
  end

  def self.unsafe_ip(req)
    ip = client_ip(req)
    ip unless SAFE_IPS.include?(ip)
  end

  def self.authenticated_user_id(request)
    request.env["warden"]&.user(fetch: false)&.id&.to_s
  end

  # Every Rails route also answers with a format suffix (/users/sign_in.html,
  # /hls/start.json), so a rule that compared the raw path could be skipped by
  # adding one. Rules match this suffix-free path instead.
  def self.route_path(req)
    req.path.sub(/\.[a-z0-9_]+\z/i, "")
  end

  # A malformed body must not turn a throttle into a 500.
  def self.user_param(req, name)
    value = req.params["user"]
    value.is_a?(Hash) ? value[name].to_s.presence : nil
  rescue StandardError
    nil
  end

  # --- Sign-in, sign-up, password reset --------------------------------

  # 5 sign-in attempts per 15 minutes per IP.
  throttle("sessions/ip", limit: 5, period: 15.minutes) do |req|
    unsafe_ip(req) if route_path(req) == "/users/sign_in" && req.post?
  end

  # 10 per 15 minutes per account, so guesses spread over many addresses are
  # limited too.
  throttle("sessions/email", limit: 10, period: 15.minutes) do |req|
    next unless route_path(req) == "/users/sign_in" && req.post? && unsafe_ip(req)

    user_param(req, "email")&.downcase&.strip
  end

  # 3 sign-ups per hour per IP.
  throttle("registrations/ip", limit: 3, period: 1.hour) do |req|
    unsafe_ip(req) if route_path(req) == "/users" && req.post?
  end

  # 5 password reset requests or token submissions per hour per IP.
  throttle("passwords/ip", limit: 5, period: 1.hour) do |req|
    unsafe_ip(req) if route_path(req) == "/users/password" && (req.post? || req.put? || req.patch?)
  end

  # --- Signed-in endpoints ---------------------------------------------

  # The child lock is a short secret guarded only by this limit: 5 attempts
  # per 15 minutes for requests that submit it.
  throttle("child_lock/user", limit: 5, period: 15.minutes) do |req|
    next unless route_path(req) == "/settings" && req.patch?

    authenticated_user_id(req) if user_param(req, "child_lock_current_password")
  end

  # 30 settings saves per 15 minutes per user. Each one can verify a debrid
  # key upstream and check the account password.
  throttle("settings/user", limit: 30, period: 15.minutes) do |req|
    authenticated_user_id(req) if route_path(req) == "/settings" && req.patch?
  end

  # A player saves every 5 seconds and once more on unload. 40 a minute leaves
  # room for two players on one account and still stops a write loop.
  throttle("progress/user", limit: 40, period: 1.minute) do |req|
    authenticated_user_id(req) if route_path(req).match?(PROGRESS_PATH) && req.patch?
  end

  # Playback start (stream resolution and HLS session): 2 per 10 seconds.
  throttle("stream_start/user", limit: 2, period: 10.seconds) do |req|
    authenticated_user_id(req) if %w[/streaming /hls/start].include?(route_path(req)) && req.post?
  end

  # Each transcode request spawns ffmpeg. A seek restarts the stream, so the
  # limit is generous: it bounds a loop, not a viewer scrubbing.
  throttle("transcode/user", limit: 60, period: 1.minute) do |req|
    authenticated_user_id(req) if route_path(req) == "/transcode" && req.get?
  end

  # Stall telemetry is written to the log; bound its volume.
  throttle("telemetry/user", limit: 60, period: 1.minute) do |req|
    authenticated_user_id(req) if route_path(req) == "/streaming/stall_telemetry" && req.post?
  end

  # 10 searches per minute per user.
  throttle("search/user", limit: 10, period: 1.minute) do |req|
    (authenticated_user_id(req) || client_ip(req)) if route_path(req) == "/search" && req.get?
  end

  # --- Response on throttle --------------------------------------------
  # Retry-After is the time left in the current window. (The key is
  # "match_data"; the old "matched_data" never existed, so every response
  # said 60 seconds whatever the limit.)
  self.throttled_responder = lambda do |request|
    match_data = request.env["rack.attack.match_data"] || {}
    period = match_data[:period].to_i
    retry_after = period.positive? ? period - (match_data[:epoch_time].to_i % period) : 60
    headers = {
      "Content-Type" => "text/plain",
      "Retry-After" => retry_after.to_s
    }
    [ 429, headers, [ "Rate limit exceeded. Please retry later.\n" ] ]
  end
end
