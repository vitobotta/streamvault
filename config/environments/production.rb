require "active_support/core_ext/integer/time"

Rails.application.configure do
  # Settings specified here will take precedence over those in config/application.rb.

  # Code is not reloaded between requests.
  config.enable_reloading = false

  # Eager load code on boot for better performance and memory savings (ignored by Rake tasks).
  config.eager_load = true

  # Full error reports are disabled.
  config.consider_all_requests_local = false

  # Turn on fragment caching in view templates.
  config.action_controller.perform_caching = true

  # Cache assets for far-future expiry since they are all digest stamped.
  config.public_file_server.headers = { "cache-control" => "public, max-age=#{1.year.to_i}" }

  # Enable serving of images, stylesheets, and JavaScripts from an asset server.
  # config.asset_host = "http://assets.example.com"


  # Accepts true/false, 1/0, yes/no in any case.  An unset or blank value
  # keeps SSL on, so a typo fails closed instead of downgrading cookies.
  ssl_flag = lambda do |name|
    value = ENV[name].to_s.strip
    value.empty? ? true : ActiveModel::Type::Boolean.new.cast(value)
  end

  # Assume all access to the app is happening through a SSL-terminating
  # reverse proxy (Caddy, nginx, Traefik), so request.ssl? reflects the
  # upstream scheme even though Rails sees plain HTTP on the socket.
  # Set ASSUME_SSL=false when Rails is reached directly rather than through a
  # proxy that speaks X-Forwarded-Proto.
  config.assume_ssl = ssl_flag.call("ASSUME_SSL")

  # Force all access over SSL, set HSTS, and mark cookies secure. The
  # app carries session cookies and RealDebrid API keys in requests, so
  # transport encryption is required end-to-end.
  # Set FORCE_SSL=false to run on a trusted network without a TLS terminator
  # (a LAN address, a home server, or the container's published HTTP port).
  config.force_ssl = ssl_flag.call("FORCE_SSL")

  # Skip http-to-https redirect for the default health check endpoint.
  config.ssl_options = { redirect: { exclude: ->(request) { request.path == "/up" } } }

  # Log to STDOUT with the current request id as a default log tag.
  config.log_tags = [ :request_id ]
  config.logger   = ActiveSupport::TaggedLogging.logger(STDOUT)

  # Change to "debug" to log everything (including potentially personally-identifiable information!).
  config.log_level = ENV.fetch("RAILS_LOG_LEVEL", "info")

  # Prevent health checks from clogging up the logs.
  config.silence_healthcheck_path = "/up"

  # Don't log any deprecations.
  config.active_support.report_deprecations = false

  # Use the database-backed adapters for Rails.cache and Active Job.
  # Both share the single primary Postgres database.
  config.cache_store = :solid_cache_store
  config.active_job.queue_adapter = :solid_queue

  # Mail is optional and used only for password reset. It is on when
  # SMTP_ADDRESS is set; otherwise nothing is sent, the reset pages redirect to
  # sign-in, and an administrator resets passwords with
  # `bin/rails "admin:reset_password[email]"`.
  smtp_address = ENV["SMTP_ADDRESS"].to_s.strip
  config.x.password_reset_enabled = smtp_address.present?
  if smtp_address.present?
    config.action_mailer.delivery_method = :smtp
    config.action_mailer.smtp_settings = {
      address: smtp_address,
      port: Integer(ENV.fetch("SMTP_PORT", "587"), exception: false) || 587,
      user_name: ENV["SMTP_USERNAME"].presence,
      password: ENV["SMTP_PASSWORD"].presence,
      authentication: ENV["SMTP_USERNAME"].present? ? :plain : nil,
      enable_starttls_auto: true,
      open_timeout: 5,
      read_timeout: 10
    }.compact
  else
    # No relay: never try localhost:25 from inside the container.
    config.action_mailer.perform_deliveries = false
  end
  # Devise delivers inline; a relay outage must not turn the request into a 500.
  config.action_mailer.raise_delivery_errors = false

  # Links in mail point at the public host. Mail is never sent without one in
  # practice, but keep a harmless default rather than a third-party domain.
  config.action_mailer.default_url_options = {
    host: ENV["APP_DOMAIN"].presence || "localhost",
    protocol: config.force_ssl ? "https" : "http"
  }

  # Enable locale fallbacks for I18n (makes lookups for any locale fall back to
  # the I18n.default_locale when a translation cannot be found).
  config.i18n.fallbacks = true

  # Do not dump schema after migrations.
  config.active_record.dump_schema_after_migration = false

  # Only use :id for inspections in production.
  config.active_record.attributes_for_inspect = [ :id ]

  # Enable DNS rebinding protection. When APP_DOMAIN is set, only requests
  # with that Host header are allowed. The health check endpoint is always
  # excluded so container health probes work.
  config.hosts << ENV["APP_DOMAIN"] if ENV["APP_DOMAIN"].present?
  config.host_authorization = { exclude: ->(request) { request.path == "/up" } }
end
