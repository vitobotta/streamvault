# frozen_string_literal: true

module Streams
  class ReleaseParser
    include StreamCompatibility

    # Each language's release tags: full names, short codes, and the flags
    # Torrentio and Comet print on their language line.
    LANGUAGE_TAGS = {
      "ENG" => { names: %w[ENGLISH], codes: %w[ENG EN], flags: %w[🇬🇧 🇺🇸] },
      "FRENCH" => { names: %w[FRENCH TRUEFRENCH], codes: %w[FR VFF VFQ], flags: %w[🇫🇷] },
      "GERMAN" => { names: %w[GERMAN], codes: %w[GER DE], flags: %w[🇩🇪] },
      "SPANISH" => { names: %w[SPANISH CASTELLANO], codes: %w[SPA ES], flags: %w[🇪🇸 🇲🇽] },
      "ITALIAN" => { names: %w[ITALIAN], codes: %w[ITA IT], flags: %w[🇮🇹] },
      "JAPANESE" => { names: %w[JAPANESE], codes: %w[JAP JA], flags: %w[🇯🇵] },
      "KOREAN" => { names: %w[KOREAN], codes: %w[KOR KO], flags: %w[🇰🇷] },
      "CHINESE" => { names: %w[CHINESE], codes: %w[CHI ZH], flags: %w[🇨🇳 🇹🇼] },
      "HINDI" => { names: %w[HINDI], codes: %w[HIN HI], flags: %w[🇮🇳] },
      "ARABIC" => { names: %w[ARABIC], codes: %w[ARA AR], flags: %w[🇸🇦] },
      "PORTUGUESE" => { names: %w[PORTUGUESE BRAZILIAN], codes: %w[POR PT PTBR], flags: %w[🇵🇹 🇧🇷] },
      "RUSSIAN" => { names: %w[RUSSIAN], codes: %w[RUS RU], flags: %w[🇷🇺] },
      "DUTCH" => { names: %w[DUTCH], codes: %w[DUT NL NLD], flags: %w[🇳🇱] },
      "POLISH" => { names: %w[POLISH], codes: %w[POL PL], flags: %w[🇵🇱] },
      "TURKISH" => { names: %w[TURKISH], codes: %w[TUR TR], flags: %w[🇹🇷] },
      "SWEDISH" => { names: %w[SWEDISH], codes: %w[SWE SV], flags: %w[🇸🇪] },
      "FINNISH" => { names: %w[FINNISH], codes: %w[FIN FI], flags: %w[🇫🇮] }
    }.freeze
    LANGUAGES = LANGUAGE_TAGS.keys.freeze

    # A release name is "<title words>.<year or episode or resolution>.<tags>".
    # Everything before this marker is the title, which is never a language.
    TAGS_START = /(?<![[:alnum:]])(?:(?:19|20)\d{2}|S\d{1,2}(?:E\d{1,3})?|\d{1,2}x\d{2,3}|\d{3,4}p|4K|UHD)(?![[:alnum:]])/i
    # A line that a provider dedicates to languages ("🌎 en|it", "Audio: English").
    LANGUAGE_LINE = /🌎|🌐|🗣|\b(?:languages?|audio|dubbed)\s*:/i
    WORD = /[[:alpha:]]+/
    MULTI_TAGS = %w[MULTI MULTIPLE].freeze

    def analyze(title:, filename: nil)
      text = title.to_s
      video_codec = detect_video_codec(text)
      audio_codec = detect_audio_codec(text)
      container = detect_container(filename.to_s.presence || text)
      quality = quality(text)
      {
        quality: quality,
        raw_size: size_bytes(text) || 0,
        languages: languages(text),
        video_codec: video_codec,
        audio_codec: audio_codec,
        container: container,
        compatibility_score: compatibility_score(
          video_codec: video_codec,
          audio_codec: audio_codec,
          container: container,
          high_bit_depth: text.match?(HIGH_BIT_DEPTH_PATTERN),
          quality: quality
        )
      }
    end

    # Languages named by a release's tags. A title word is not a tag, so
    # "It" (2017), "The Chi" and "La Casa de Papel" carry no language, while
    # "Movie.2020.ITA.1080p" and "Movie.2020.IT.EN.1080p" do.
    #
    # Short codes collide with ordinary words ("it", "de", "hi", "fin"), so
    # they count only when written as tags are: upper case ("IT", "iTA").
    def languages(text)
      found = text.to_s.each_line.flat_map { |line| line_languages(line) }
      return LANGUAGES.dup if found.include?(:multi)

      LANGUAGES & found
    end

    def quality(text)
      case text.to_s
      when /2160p|4K/i then "4K"
      when /1080p/i then "1080p"
      when /720p/i then "720p"
      when /480p/i then "480p"
      else "Unknown"
      end
    end

    def size_bytes(text)
      match = text.to_s.match(/💾\s*([\d.]+)\s*(GB|MB|KB)/i)
      return unless match

      multiplier = { "GB" => 1_073_741_824, "MB" => 1_048_576, "KB" => 1024 }.fetch(match[2].upcase)
      (match[1].to_f * multiplier).to_i
    end

    def format_size(bytes)
      return "Unknown" unless bytes.is_a?(Numeric) && bytes.positive?
      return "#{(bytes / 1_073_741_824.0).round(1)} GB" if bytes >= 1_073_741_824
      return "#{(bytes / 1_048_576.0).round(1)} MB" if bytes >= 1_048_576

      "#{(bytes / 1024.0).round(1)} KB"
    end

    private

    def line_languages(line)
      flagged = LANGUAGE_TAGS.select { |_, tags| tags[:flags].any? { |flag| line.include?(flag) } }.keys
      return flagged + tagged_languages(line, any_case: true) if line.match?(LANGUAGE_LINE)

      marker = line.match(TAGS_START)
      marker ? flagged + tagged_languages(marker.post_match, any_case: false) : flagged
    end

    def tagged_languages(text, any_case:)
      words = text.scan(WORD)
      found = LANGUAGE_TAGS.select do |_, tags|
        words.any? do |word|
          upper = word.upcase
          tags[:names].include?(upper) || (tags[:codes].include?(upper) && (any_case || tag_cased?(word)))
        end
      end.keys
      found << :multi if words.any? { |word| MULTI_TAGS.include?(word.upcase) }
      found
    end

    # Upper case, allowing the scene's lower-case "i" in longer tags ("iTA").
    def tag_cased?(word)
      upper = word.upcase
      word == upper || (word.length > 2 && word.tr("i", "I") == upper)
    end
  end
end
