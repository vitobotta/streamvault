require "rails_helper"

RSpec.describe PlaybackTelemetryService do
  let(:logger) { instance_double(ActiveSupport::Logger, info: nil) }
  subject(:service) { described_class.new(logger: logger) }

  it "sanitizes and bounds client-controlled telemetry before logging" do
    payload = service.record(
      user_id: 42,
      attributes: {
        event: "stall\nforged",
        playback_id: "playback-1",
        path: "mse_transcode",
        position: "12.345",
        current_time: "7.5",
        seeking: true,
        baseline_position: "509.25",
        baseline_age_ms: "20004",
        fetch_error: "TypeError",
        buffer_ahead: "Infinity",
        recovery_count: 101,
        ready_state: 9,
        network_state: -1,
        paused: "true",
        mse_pending_bytes: 2.gigabytes,
        buffered_ranges: [ [ 1.234, 5.678 ], [ "bad", nil ] ]
      }
    )

    expect(payload).to include(
      event: "stall forged",
      position: 12.35,
      current_time: 7.5,
      seeking: true,
      baseline_position: 509.25,
      baseline_age_ms: 20_004,
      fetch_error: "TypeError",
      buffer_ahead: 0,
      recovery_count: 100,
      ready_state: 4,
      network_state: 0,
      paused: true,
      mse_pending_bytes: 1.gigabyte,
      buffered_ranges: [ [ 1.23, 5.68 ], [ 0, 0 ] ],
      user_id: 42
    )
    expect(logger).to have_received(:info).with(start_with("[StallTelemetry] "))
  end

  it "keeps at most eight valid buffered ranges" do
    ranges = 10.times.map { |index| [ index, index + 1 ] } + [ { invalid: true } ]

    payload = service.record(user_id: 1, attributes: { buffered_ranges: ranges })

    expect(payload[:buffered_ranges].length).to eq(8)
  end

  it "logs the stall counters that attribute a pause to its cause" do
    payload = service.record(
      user_id: 7,
      attributes: {
        event: "rebuffer_begin",
        fetch_error_message: "network\nerror while reading",
        first_chunk: "false",
        last_chunk_age_ms: "4321",
        bytes_read: 12.gigabytes,
        stream_age_ms: "61000",
        read_paused_ms: "15000",
        read_pause_count: "4",
        evictions_count: "2",
        evicted_seconds_total: "62.25",
        last_eviction_age_ms: "-1",
        ahead_at_begin: "0.4",
        ahead_at_end: "12.5",
        had_buffered_ahead: "false",
        duration_ms: "1500",
        deadline_fired: "true",
        cushion_seconds: "27.5",
        failure_age_ms: "21000",
        removed_seconds: "31",
        kind: "back"
      }
    )

    expect(payload).to include(
      fetch_error_message: "network error while reading",
      first_chunk: false,
      last_chunk_age_ms: 4_321,
      bytes_read: 4.gigabytes,
      stream_age_ms: 61_000,
      read_paused_ms: 15_000,
      read_pause_count: 4,
      evictions_count: 2,
      evicted_seconds_total: 62.25,
      last_eviction_age_ms: -1,
      ahead_at_begin: 0.4,
      ahead_at_end: 12.5,
      had_buffered_ahead: false,
      duration_ms: 1_500,
      deadline_fired: true,
      cushion_seconds: 27.5,
      failure_age_ms: 21_000,
      removed_seconds: 31,
      eviction_kind: "back"
    )
  end

  it "keeps and bounds the park and continuation counters" do
    payload = service.record(
      user_id: 9,
      attributes: {
        event: "stream_continue_ok",
        max_park_ms: "4321",
        continuation_count: "3",
        continuation_gap_ms: "1850",
        continuation_gap_seconds: "0.42",
        continuation_reason: "stream\nerror",
        resume_offset_seconds: "103.456",
        unknown_field: "dropped"
      }
    )

    expect(payload).to include(
      max_park_ms: 4_321,
      continuation_count: 3,
      continuation_gap_ms: 1_850,
      continuation_gap_seconds: 0.42,
      continuation_reason: "stream error",
      resume_offset_seconds: 103.46
    )
    expect(payload).not_to have_key(:unknown_field)

    bounded = service.record(
      user_id: 9,
      attributes: {
        max_park_ms: -5,
        continuation_count: -1,
        continuation_gap_ms: -400,
        resume_offset_seconds: "NaN"
      }
    )
    expect(bounded).to include(
      max_park_ms: 0,
      continuation_count: 0,
      continuation_gap_ms: -1,
      resume_offset_seconds: 0
    )
  end

  it "keeps the reason a remux start fell back to the transcode" do
    payload = service.record(
      user_id: 3,
      attributes: {
        event: "remux_fallback",
        path: "remux",
        remux_fallback_reason: "seek\nlanding",
        remux_fallback_count: "2",
        remux_seek_error_seconds: "-0.375"
      }
    )

    expect(payload).to include(
      event: "remux_fallback",
      remux_fallback_reason: "seek landing",
      remux_fallback_count: 2,
      remux_seek_error_seconds: -0.38
    )

    bounded = service.record(user_id: 3, attributes: { remux_fallback_count: 500, remux_seek_error_seconds: "NaN" })
    expect(bounded).to include(remux_fallback_count: 100, remux_seek_error_seconds: 0)
  end
end
