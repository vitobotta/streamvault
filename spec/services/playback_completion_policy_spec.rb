require "rails_helper"

RSpec.describe PlaybackCompletionPolicy do
  def entry(progress, duration, completed: false)
    build(:playback_progress, progress_seconds: progress, duration_seconds: duration, completed: completed)
  end

  describe ".movie_finished?" do
    it "is false just under 95% even where the display percentage rounds up" do
      nearly = entry(6_804, 7_200) # 94.5%, shown as 95%

      expect(nearly.progress_percentage).to eq(95)
      expect(described_class.movie_finished?(nearly)).to be(false)
    end

    it "is true from exactly 95%" do
      expect(described_class.movie_finished?(entry(6_840, 7_200))).to be(true)
    end

    it "is true for a manual completion without a runtime" do
      expect(described_class.movie_finished?(entry(0, 0, completed: true))).to be(true)
    end

    it "is false without a runtime or without an entry" do
      expect(described_class.movie_finished?(entry(500, 0))).to be(false)
      expect(described_class.movie_finished?(nil)).to be(false)
    end
  end

  describe ".episode_finished?" do
    it "needs 98% of the episode" do
      expect(described_class.episode_finished?(entry(2_351, 2_400))).to be(false)
      expect(described_class.episode_finished?(entry(2_352, 2_400))).to be(true)
      expect(described_class.episode_finished?(nil)).to be(false)
    end
  end
end
