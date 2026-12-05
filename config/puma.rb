# This configuration file will be evaluated by Puma. The top-level methods that
# are invoked here are part of Puma's configuration DSL. For more information
# about methods provided by the DSL, see https://puma.io/puma/Puma/DSL.html.
#
# Puma starts a configurable number of processes (workers) and each process
# serves each request in a thread from an internal thread pool.
#
# You can control the number of workers using ENV["WEB_CONCURRENCY"]. You
# should only set this value when you want to run 2 or more workers. The
# default is already 1. You can set it to `auto` to automatically start a worker
# for each available processor.
#
# The ideal number of threads per worker depends both on how much time the
# application spends waiting for IO operations and on how much you wish to
# prioritize throughput over latency.
#
# As a rule of thumb, increasing the number of threads will increase how much
# traffic a given process can handle (throughput), but due to CRuby's
# Global VM Lock (GVL) it has diminishing returns and will degrade the
# response time (latency) of the application.
#
# This app is not the average Rails application: every transcode and
# direct-play response holds its thread for as long as the viewer watches,
# and segment waits and subtitle extraction block for seconds. Those threads
# sleep on IO, so the pool is sized for a household watching at once with
# room left for page loads and progress saves. With the generated default of
# 3, three viewers stalled every other request.
#
# The database pool follows this number (see DB_POOL in config/database.yml).
threads_count = Integer(ENV.fetch("RAILS_MAX_THREADS", 12))
threads threads_count, threads_count

# With WEB_CONCURRENCY set, load the app in the master process so the
# after_booted hook below can reach it. Ignored in single mode.
preload_app!

# Specifies the `port` that Puma will listen on to receive requests; default is 3000.
port ENV.fetch("PORT", 3000)

# Allow puma to be restarted by `bin/rails restart` command.
plugin :tmp_restart

# Run the Solid Queue supervisor inside of Puma for single-server deployments.
# Opt in by setting the variable; every string is truthy, so the value is also
# compared against falsey spellings to let a two-container deployment turn the
# supervisor off while a separate worker owns job execution.
# ActiveSupport is not loaded when Puma reads this file, so test the string
# directly instead of relying on #present?.
solid_queue_in_puma = ENV["SOLID_QUEUE_IN_PUMA"].to_s.strip.downcase
unless solid_queue_in_puma.empty? || %w[0 false no off].include?(solid_queue_in_puma)
  plugin :solid_queue
end

# Specify the PID file. Defaults to tmp/pids/server.pid in development.
# In other environments, only set the PID file if requested.
pidfile ENV["PIDFILE"] if ENV["PIDFILE"]

# HLS sessions belong to this process: their rows carry PIDs and tmp/hls
# paths that exist only here, so the cleanup loop starts with the web
# server and never in a worker, console or rake task.
# Puma 8 renamed on_booted to after_booted.
after_booted { HlsCleanup.start }
