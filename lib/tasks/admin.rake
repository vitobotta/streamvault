# frozen_string_literal: true

namespace :admin do
  desc "Grant the administrator role to an account (defaults to the oldest account)"
  task :promote, [ :email ] => :environment do |_task, args|
    scope = User.order(:id)
    scope = scope.where(email: args[:email]) if args[:email].present?
    user = scope.first
    abort(args[:email].present? ? "No account with #{args[:email]}" : "No accounts yet") unless user

    user.update!(admin: true)
    puts "#{user.email} is now an administrator."
  end

  desc "Set a new random password for an account and print it once"
  task :reset_password, [ :email ] => :environment do |_task, args|
    abort("Usage: bin/rails \"admin:reset_password[user@example.com]\"") if args[:email].blank?
    user = User.find_by(email: args[:email].to_s.strip.downcase)
    abort("No account with #{args[:email]}") unless user

    password = SecureRandom.base58(20)
    user.update!(password: password, password_confirmation: password)
    puts "New password for #{user.email}: #{password}"
    puts "Sign in with it, then change it in Settings."
  end

  desc "List the accounts that can reach the Team page"
  task list: :environment do
    admins = User.where(admin: true).order(:id).pluck(:email)
    puts(admins.empty? ? "No administrators yet; run bin/rails admin:promote" : admins)
  end
end
