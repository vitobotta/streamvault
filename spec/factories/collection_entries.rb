FactoryBot.define do
  factory :collection_entry do
    user
    content_type { :movie }
    in_library { true }
    in_wishlist { false }
    sequence(:imdb_id) { |number| "tt#{number.to_s.rjust(7, '0')}" }
    title { Faker::Movie.title }
    poster_url { "https://example.com/poster.jpg" }
    year { rand(1970..2025) }

    trait :movie do
      content_type { :movie }
    end

    trait :show do
      content_type { :show }
    end

    trait :wishlist do
      in_library { false }
      in_wishlist { true }
    end

    trait :library do
      in_library { true }
      in_wishlist { false }
    end

    trait :both_lists do
      in_library { true }
      in_wishlist { true }
    end
  end
end
