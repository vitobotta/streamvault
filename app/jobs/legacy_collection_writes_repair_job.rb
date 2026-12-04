# frozen_string_literal: true

# Repairs collection rows written by the release before independent library and
# wishlist flags (see CollectionEntry.repair_legacy_writes!). Scheduled in
# config/recurring.yml; remove both once the list_state column is dropped.
class LegacyCollectionWritesRepairJob < ApplicationJob
  queue_as :default

  def perform
    repaired = CollectionEntry.repair_legacy_writes!
    Rails.logger.info("[LegacyCollectionWritesRepairJob] repaired #{repaired} collection rows") if repaired.positive?
  end
end
