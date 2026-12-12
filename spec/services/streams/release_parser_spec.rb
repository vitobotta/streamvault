# frozen_string_literal: true

require "rails_helper"

RSpec.describe Streams::ReleaseParser do
  subject(:parser) { described_class.new }

  describe "language detection" do
    it "detects Finnish release tags" do
      expect(parser.analyze(title: "Movie.Name.2020.1080p.FINNISH.WEB-DL")[:languages]).to eq([ "FINNISH" ])
      expect(parser.analyze(title: "Movie.Name.2020.1080p.FIN.WEB-DL")[:languages]).to eq([ "FINNISH" ])
      expect(parser.analyze(title: "Movie.Name.2020.1080p.FI.WEB-DL")[:languages]).to eq([ "FINNISH" ])
    end

    it "detects Finnish alongside other languages" do
      expect(parser.analyze(title: "Movie.Name.2020.ENG.FINNISH.1080p")[:languages])
        .to contain_exactly("ENG", "FINNISH")
    end

    it "treats MULTI releases as all supported languages including Finnish" do
      expect(parser.analyze(title: "Movie.Name.2020.MULTI.1080p")[:languages])
        .to include("ENG", "FINNISH")
    end

    it "does not read a language out of the title's own words" do
      {
        "It.2017.1080p.BluRay.x264-SPARKS" => [],
        "The.IT.Crowd.S01E01.720p.WEB" => [],
        "It.Ends.With.Us.2024.2160p.WEB-DL" => [],
        "La.Casa.de.Papel.S01E01.1080p.NF.WEB-DL.x264" => [],
        "Hi.Mom.2021.1080p.WEB-DL.AAC.x264" => [],
        "Cyrano.de.Bergerac.1990.720p.BluRay" => [],
        "The.Chi.S01E01.1080p.AMZN.WEB-DL" => [],
        "The.Italian.Job.2003.1080p.BluRay" => [],
        "Doctor.Strange.in.the.Multiverse.of.Madness.2022.1080p" => []
      }.each do |title, expected|
        expect(parser.languages(title)).to eq(expected), title
      end
    end

    it "does not read a language out of episode titles or genre words after the marker" do
      expect(parser.languages("The.Matrix.1999.Sci-Fi.1080p")).to eq([])
      expect(parser.languages("Show.S01E02.Fin.1080p.WEB")).to eq([])
      expect(parser.languages("Show.S01E03.The.Spa.Day.720p")).to eq([])
    end

    it "reads tags written after the year, episode or resolution" do
      expect(parser.languages("It.2017.ITA.ENG.1080p.BluRay")).to eq(%w[ENG ITALIAN])
      expect(parser.languages("Movie.2020.IT.EN.1080p")).to eq(%w[ENG ITALIAN])
      expect(parser.languages("Movie.2020.iTA.1080p")).to eq(%w[ITALIAN])
      expect(parser.languages("Movie (2021) 1080p WEB-DL [Hindi DD5.1 + English]")).to eq(%w[ENG HINDI])
      expect(parser.languages("Show.S02E05.GERMAN.DL.1080p")).to eq(%w[GERMAN])
      expect(parser.languages("Movie.2020.MULTi.1080p")).to eq(described_class::LANGUAGES)
    end

    it "reads provider language lines and flags" do
      torrentio = "It.2017.1080p.BluRay.x264\n👤 12 💾 4.2 GB ⚙️ ThePirateBay\n🇬🇧 / 🇮🇹"
      comet = "📄 Inception 2010 1080p BluRay x264.mkv\n📹 x264\n🌎 en|fr"

      expect(parser.languages(torrentio)).to eq(%w[ENG ITALIAN])
      expect(parser.languages(comet)).to eq(%w[ENG FRENCH])
      expect(parser.languages("📄 Inception.2160p.mkv\n💾 50.4 GB")).to eq([])
    end

    it "does not match words that merely contain the Finnish markers" do
      expect(parser.analyze(title: "Movie.Name.2020.FiNAL.CUT.1080p")[:languages]).to eq([])
      expect(parser.analyze(title: "Movie.Name.2020.FINANCE.Documentary")[:languages]).to eq([])
    end
  end

  describe "compatibility score" do
    scores = StreamCompatibility::COMPATIBILITY_SCORES

    def score_for(title, filename: nil)
      parser.analyze(title: title, filename: filename)[:compatibility_score]
    end

    it "gives the copy tier to 8-bit H.264 the remux path can copy" do
      {
        "Movie.2023.1080p.BluRay.x264.DTS-GRP.mkv" => scores[:stream_copy],
        "Movie.2023.1080p.WEB-DL.DDP5.1.H.264-GRP" => scores[:stream_copy],
        "Movie.2023.1080p.WEB.h264-GRP.mp4" => scores[:stream_copy],
        "Movie.2023.1080p.WEB.AAC.x264-GRP.mp4" => scores[:direct_play]
      }.each do |title, expected|
        expect(score_for(title)).to eq(expected), title
      end
    end

    it "keeps 10-bit H.264 and other containers out of the copy tier" do
      {
        "Anime.S01E01.1080p.BluRay.Hi10P.x264.FLAC.mkv" => scores[:unknown],
        "Anime.S01E01.1080p.BluRay.10bit.x264.mkv" => scores[:unknown],
        "Anime.S01E01.1080p.BluRay.10-bit.H264.AAC" => scores[:unknown],
        "Movie.2009.DVDRip.x264.MP3.avi" => scores[:unknown]
      }.each do |title, expected|
        expect(score_for(title)).to eq(expected), title
      end
    end

    it "keeps SD and unlabelled Matroska H.264 below a 1080p HEVC release" do
      {
        "Movie.2023.720p.WEB-DL.DDP5.1.x264-GRP.mkv" => scores[:unknown],
        "Movie.2023.480p.DVDRip.x264.AC3-GRP" => scores[:unknown],
        "Movie.2023.HDCAM.x264-GRP" => scores[:unknown],
        "Movie.2023.720p.WEB.AAC.x264-GRP.mp4" => scores[:direct_play]
      }.each do |title, expected|
        expect(score_for(title)).to eq(expected), title
      end
    end

    it "ranks a 1080p HEVC release above lower-resolution or CAM H.264" do
      [
        [ "Movie.2023.720p.WEB-DL.x264-GRP.mkv", "Movie.2023.1080p.WEB-DL.x265-GRP.mkv" ],
        [ "Movie.2023.480p.DVDRip.x264-GRP", "Movie.2023.1080p.BluRay.HEVC-GRP.mkv" ],
        [ "Movie.2023.HDCAM.x264-GRP", "Movie.2023.1080p.WEB.H265-GRP" ]
      ].each do |h264, hevc|
        releases = [ h264, hevc ].map.with_index do |title, index|
          parser.analyze(title: title).merge(resolve_url: "https://example.test/#{index}", title: title)
        end

        ranked = Streams::Ranker.new(default_language: "ENG", preferred_languages: []).call(releases)

        expect(ranked.first.title).to eq(hevc), "#{h264} vs #{hevc}"
      end
    end

    it "reads the container from the filename when one is given" do
      expect(score_for("Movie 2023 1080p x264", filename: "Movie.2023.1080p.x264.mkv")).to eq(scores[:stream_copy])
      expect(score_for("Movie 2023 1080p x264", filename: "Movie.2023.1080p.x264.avi")).to eq(scores[:unknown])
    end

    it "leaves HEVC in the transcode tier" do
      expect(score_for("Movie.2023.2160p.UHD.BluRay.x265.HDR.DTS-HD.MA-GRP.mkv")).to eq(scores[:heavy_transcode])
    end

    it "ranks a remuxable 1080p H.264 release above a 4K HEVC release" do
      releases = [
        "Movie.2023.2160p.UHD.BluRay.x265.HDR.DTS-HD.MA-GRP.mkv",
        "Movie.2023.1080p.BluRay.x264.DTS-GRP.mkv"
      ].map.with_index do |title, index|
        parser.analyze(title: title).merge(resolve_url: "https://example.test/#{index}", title: title)
      end

      ranked = Streams::Ranker.new(default_language: "ENG", preferred_languages: []).call(releases)

      expect(ranked.map(&:resolve_url)).to eq([ "https://example.test/1", "https://example.test/0" ])
    end
  end
end
