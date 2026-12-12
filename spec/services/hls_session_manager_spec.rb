require "rails_helper"

RSpec.describe HlsSessionManager do
  let(:user) { create(:user) }
  let(:session_id) { SecureRandom.hex(16) }

  def create_record(created_at: Time.current, updated_at: created_at)
    record = HlsSession.create!(
      user: user,
      session_id: session_id,
      pid: nil
    )
    FileUtils.mkdir_p(record.storage_path)
    (@created_dirs ||= []) << record.storage_path
    record.update_columns(created_at: created_at, updated_at: updated_at)
    record
  end

  after do
    HlsSession.where(user: user).delete_all
    Array(@created_dirs).each { |dir| FileUtils.rm_rf(dir) }
  end

  describe ".find" do
    it "keeps a stream active beyond thirty minutes when segment requests continue" do
      record = create_record(created_at: 2.hours.ago, updated_at: 30.seconds.ago)

      session = described_class.find(session_id)

      expect(session).not_to be_nil
      expect(record.reload).to be_present
    end

    it "expires a session after thirty minutes without activity" do
      record = create_record(created_at: 2.hours.ago, updated_at: 31.minutes.ago)
      storage_path = record.storage_path

      expect(described_class.find(session_id)).to be_nil
      expect(HlsSession.find_by(session_id: session_id)).to be_nil
      expect(storage_path).not_to exist
    end

    it "enforces the absolute session lifetime even when recently active" do
      create_record(created_at: 13.hours.ago, updated_at: 30.seconds.ago)

      expect(described_class.find(session_id)).to be_nil
      expect(HlsSession.find_by(session_id: session_id)).to be_nil
    end
  end

  describe "#prune_consumed_segments" do
    it "deletes only segments safely behind Safari's requested segment" do
      session = create_record
      (0..10).each { |index| File.binwrite(session.storage_path.join("#{index}.ts"), "segment") }

      session.prune_consumed_segments(10)

      remaining = Dir.glob(session.storage_path.join("*.ts")).map { |path| File.basename(path, ".ts").to_i }.sort
      expect(remaining).to eq((4..10).to_a)
    end
  end

  describe ".create" do
    let(:process) do
      instance_double(Media::Transcoder::HlsProcess, pid: 4242, close_diagnostics: nil, diagnostic: "", start_seconds: 0.0)
    end
    let(:arguments) do
      { user_id: user.id, input_url: "https://download.real-debrid.com/d/a/b.mkv", headers: {}, start_seconds: 0,
        audio_stream: nil, subtitle_stream: nil, default_language: "ENG", preferred_languages: [ "ENG" ] }
    end

    before do
      allow(Media::Transcoder).to receive(:transcode_to_hls).and_return(process)
      allow(Media::ProcessManager).to receive(:kill_group)
      allow(described_class).to receive(:monitor_process)
    end

    it "stops an account's oldest sessions once it reaches the limit" do
      other_user = create(:user)
      foreign = HlsSession.create!(user: other_user, session_id: SecureRandom.hex(16), pid: 11)
      existing = Array.new(described_class::MAX_SESSIONS_PER_USER) do |index|
        HlsSession.create!(user: user, session_id: SecureRandom.hex(16), pid: 100 + index).tap do |record|
          record.update_columns(created_at: (10 - index).minutes.ago)
        end
      end

      created = described_class.create(**arguments)

      remaining = HlsSession.where(user: user).pluck(:session_id)
      expect(remaining).to contain_exactly(existing[1].session_id, existing[2].session_id, created.session_id)
      expect(Media::ProcessManager).to have_received(:kill_group).with(100)
      expect(HlsSession.exists?(foreign.id)).to be(true)
    ensure
      HlsSession.where(user: other_user).delete_all if other_user
      FileUtils.rm_rf(created.storage_path) if created
    end

    it "hands back where the session's media starts" do
      allow(process).to receive(:start_seconds).and_return(596.5)

      created = described_class.create(**arguments, start_seconds: 600)

      expect(created.timeline_start_seconds).to eq(596.5)
    ensure
      FileUtils.rm_rf(created.storage_path) if created
    end
  end

  describe ".forget_stale_pids" do
    it "clears PIDs inherited from a previous container so they are never signalled" do
      record = create_record
      record.update_columns(pid: 31_337)
      allow(Media::ProcessManager).to receive(:kill_group)

      described_class.forget_stale_pids
      described_class.stop(session_id)

      expect(Media::ProcessManager).not_to have_received(:kill_group)
      expect(HlsSession.find_by(session_id: session_id)).to be_nil
    end
  end

  describe ".cleanup_orphan_directories" do
    it "removes stale untracked directories without touching active sessions" do
      stale_time = 1.hour.ago.to_time
      active_record = create_record
      active_dir = active_record.storage_path
      File.utime(stale_time, stale_time, active_dir)

      orphan_dir = HlsSession::HLS_ROOT.join("orphan-#{SecureRandom.hex(8)}")
      FileUtils.mkdir_p(orphan_dir)
      File.utime(stale_time, stale_time, orphan_dir)

      described_class.cleanup_orphan_directories

      expect(active_dir).to exist
      expect(orphan_dir).not_to exist
    ensure
      FileUtils.rm_rf(orphan_dir) if orphan_dir
    end
  end
end

RSpec.describe Media::ProcessManager do
  describe ".kill_group" do
    it "reaps an already-exited child when its process group is gone" do
      allow(Process).to receive(:kill).with("CONT", -123).and_raise(Errno::ESRCH)
      expect(Process).to receive(:wait).with(123).and_raise(Errno::ECHILD)

      described_class.kill_group(123)
    end

    it "reaps a normally terminated child without waiting for the grace deadline" do
      pid = Process.spawn(
        RbConfig.ruby,
        "-e",
        "sleep 60",
        out: File::NULL,
        err: File::NULL,
        pgroup: true
      )
      started = Process.clock_gettime(Process::CLOCK_MONOTONIC)

      described_class.kill_group(pid)

      expect(Process.clock_gettime(Process::CLOCK_MONOTONIC) - started).to be < 0.75
      expect { Process.wait(pid, Process::WNOHANG) }.to raise_error(Errno::ECHILD)
    ensure
      begin
        Process.kill("KILL", -pid) if pid
      rescue Errno::ESRCH
      end
      begin
        Process.wait(pid) if pid
      rescue Errno::ESRCH, Errno::ECHILD
      end
    end
  end
end
