# frozen_string_literal: true

require_relative "spec_helper"

class LintProdDocsV2Test < Minitest::Test
    SERVICE = { "name" => "docs-v2", "service_id" => "d7d0c78b-7eee-479a-9a82-a05b02895a61" }.freeze
    REPO = "CopilotKit/CopilotKit"
    COMMIT = "5925924122f13d0cbd0d1c29850b4910fd8ab776"

    def test_reports_the_active_docs_v2_commit
        building = active_deployment("commitHash" => "a" * 40).merge("status" => "DEPLOYING")
        rc, output = lint([SERVICE], instance(building, active_deployment))
        result = JSON.parse(output)

        assert_equal 0, rc
        assert_equal 0, result.fetch("findings")
        assert_equal "git-revision", result.fetch("services").first.fetch("status")
        assert_equal COMMIT, result.fetch("services").first.fetch("revision")
    end

    def test_fails_if_docs_v2_has_no_verifiable_active_revision
        [
            nil,
            instance,
            instance(active_deployment, repo: "other/project"),
            instance(active_deployment("repo" => "other/project")),
            instance(active_deployment("branch" => "main")),
            instance(active_deployment("commitHash" => "5925924")),
            instance(active_deployment.merge("status" => "DEPLOYING")),
        ].each do |service_instance|
            rc, output = lint([SERVICE], service_instance)
            assert_equal 1, rc
            assert_equal "unverified-git-revision", JSON.parse(output).fetch("services").first.fetch("status")
        end
    end

    def test_does_not_let_an_older_serving_commit_mask_a_newer_unverified_one
        older = active_deployment
        newer = active_deployment("branch" => "main").merge("createdAt" => "2026-12-09T19:00:00Z")
        rc, output = lint([SERVICE], instance(older, newer))

        assert_equal 1, rc
        assert_equal "unverified-git-revision", JSON.parse(output).fetch("services").first.fetch("status")
    end

    def test_other_services_still_require_a_digest_even_if_named_docs_v2
        other_service = SERVICE.merge("service_id" => "some-other-id")
        mutable_service = { "name" => "aimock", "image" => "ghcr.io/copilotkit/showcase-aimock:latest" }
        rc, output = lint([other_service, mutable_service], instance(active_deployment))

        assert_equal 1, rc
        assert_equal 2, JSON.parse(output).fetch("findings")
    end

    private

    def active_deployment(meta = {})
        {
            "status" => "SUCCESS",
            "createdAt" => "2026-12-09T18:00:00Z",
            "meta" => { "repo" => REPO, "branch" => "2.0.0", "commitHash" => COMMIT }.merge(meta),
        }
    end

    def instance(*deployments, repo: REPO)
        { "source" => { "repo" => repo }, "activeDeployments" => deployments }
    end

    def lint(services, service_instance)
        original = Railway::SnapshotCommand.instance_method(:build_snapshot)
        Railway::SnapshotCommand.define_method(:build_snapshot) { |_env_id| { "services" => services } }
        client = Object.new
        client.define_singleton_method(:query) do |_query, serviceId:, envId:|
            raise "Unexpected service/environment" unless serviceId == SERVICE.fetch("service_id") &&
                envId == Railway::PRODUCTION_ENV_ID
            { "serviceInstance" => service_instance }
        end

        command = Railway::LintProdCommand.new(%w[--format json])
        command.define_singleton_method(:gql) { client }
        rc = nil
        output, = capture_io { rc = command.run }
        [rc, output]
    ensure
        Railway::SnapshotCommand.define_method(:build_snapshot, original)
    end
end
