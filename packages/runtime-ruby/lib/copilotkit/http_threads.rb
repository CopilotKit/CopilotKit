# frozen_string_literal: true
require 'base64'
require 'digest'
require 'time'

module CopilotKit
  # Scoped App API requests. Credentials and write proofs stay in the Runtime.
  class HttpThreads
    MAX_BYTES = 8 * 1024 * 1024
    REPLAY_FIELDS = %w[streamMode runId lastSeenEventId runHistory cursor limit].freeze
    attr_reader :accepted

    def initialize(platform, thread, user, agent)
      @platform = platform
      @scope = { 'endUserId' => user, 'agentId' => agent }
      @path = '/api/v2/runtime/threads/' + URI.encode_www_form_component(thread)
      @thread = thread
      @mutex = Mutex.new
      @accepted = 0
    end

    def replay(selection)
      unless selection.is_a?(Hash) && (selection.keys - REPLAY_FIELDS).empty?
        raise Error.new(400, 'Invalid Thread replay request')
      end
      page = request('POST', @path + '/replay-pages', selection.merge(@scope))
      unless page.is_a?(Hash) && page['events'].is_a?(Array) &&
             [true, false].include?(page['lockFree']) && page.key?('nextCursor') &&
             page.key?('activeRunId') && page.key?('latestEventId') &&
             (page['nextCursor'].nil? || page['nextCursor'].is_a?(String))
        raise Error.new(502, 'Invalid Thread replay page')
      end
      page.slice('events', 'nextCursor', 'latestEventId', 'activeRunId', 'lockFree', 'runHistory', 'historyWindow')
    end

    def stop(run, method)
      path = run_path(run) + '/stop-request'
      response = if method == 'GET'
        request(method, path + '?' + URI.encode_www_form(@scope))
      else
        request(method, path, @scope)
      end
      unless response.is_a?(Hash) && [true, false].include?(response['stopRequested'])
        raise Error.new(502, 'Invalid stop response')
      end
      response['stopRequested']
    end

    # The key identifies the logical run; the attempt identifies this executor.
    def admit(run, parent = nil)
      @run = run
      attempt = SecureRandom.uuid
      key = Base64.urlsafe_encode64(Digest::SHA256.digest(@thread + "\0" + run), padding: false)
      headers = { 'Idempotency-Key' => key, 'X-CPKI-Run-Attempt' => attempt }
      body = @scope.merge('runId' => run, 'supportsBackendThreadId' => true)
      body['parentRunId'] = parent unless parent.nil?
      original = replayed = nil
      result = retry_write do
        request('POST', @path + '/agent-runs', body, headers) do |response|
          original = response['X-CPKI-Run-Attempt']
          replayed = response['Idempotency-Replayed'] == 'true'
        end
      end
      unless result.is_a?(Hash) && result.dig('run', 'runId') == run && result.dig('run', 'threadId') == @thread &&
             original.is_a?(String) && !original.empty? && (replayed || original == attempt)
        raise Error.new(502, 'Invalid run admission')
      end
      install_proof(result['runnerWrite'])
      [result['backendThreadId'], original == attempt]
    end

    def poll
      @mutex.synchronize do
        return false if @finished
        if Time.now >= @renew_at
          result = retry_write_with_key('runner-write-renewals', { 'renewalSecret' => @proof.fetch('renewalSecret') })
          install_proof(result)
        end
      end
      stop(@run, 'GET')
    end

    def poll_delay
      @mutex.synchronize { [[@renew_at - Time.now, 0.05].max, 1.0].min }
    end

    def publish(events)
      batch = []
      bytes = 12
      events.each do |event|
        item = { 'eventId' => event.fetch('metadata').fetch('cpki_event_id'), 'raw' => event }
        size = JSON.generate(item).bytesize + 1
        if bytes + size > MAX_BYTES && !batch.empty?
          append(batch)
          batch = []
          bytes = 12
        end
        raise Error.new(413, 'A run event exceeds the platform batch limit') if size + 12 > MAX_BYTES
        batch << item
        bytes += size
      end
      append(batch) unless batch.empty?
    end

    def fail_run(code)
      return if @finished
      types = @accepted.zero? ? ['RUN_STARTED', 'RUN_ERROR'] : ['RUN_ERROR']
      frames = types.map.with_index do |type, index|
        id = SecureRandom.uuid
        event = { 'type' => type, 'threadId' => @thread, 'runId' => @run,
                  'metadata' => { 'cpki_event_id' => id, 'cpki_event_seq' => @accepted + index + 1 } }
        event.merge!('code' => code, 'message' => 'Agent run failed') if type == 'RUN_ERROR'
        event
      end
      publish(frames)
    end

    private

    def request(method, path, body = nil, headers = {}, &on_response)
      @platform.request(method, path, body, headers, &on_response)
    rescue Error => error
      if error.status == 404 && !%w[THREAD_NOT_FOUND AGENT_RUN_NOT_FOUND RUN_NOT_FOUND].include?(error.code)
        raise Error.new(502, 'Intelligence HTTP Thread API is unavailable'), cause: nil
      end
      raise
    end

    def append(batch)
      begin
        append_once(batch)
      rescue Error => error
        raise unless error.status == 413 && batch.length > 1
        middle = batch.length / 2
        append(batch.first(middle))
        append(batch.drop(middle))
      end
    end

    def append_once(batch)
      @mutex.synchronize do
        result = retry_write_with_key('events', { 'events' => batch }, { 'X-CPKI-Runner-Write-Proof' => @proof.fetch('proof') })
        unless result.is_a?(Hash) && result['runId'] == @run &&
               result['firstEventSeq'] == @accepted + 1 && result['lastEventSeq'] == @accepted + batch.length
          raise Error.new(502, 'Invalid run append receipt')
        end
        @accepted = result.fetch('lastEventSeq')
        @finished = %w[RUN_ERROR RUN_FINISHED].include?(batch.last['raw']['type'])
      end
    end

    def run_path(run)
      @path + '/agent-runs/' + URI.encode_www_form_component(run).gsub('+', '%20')
    end

    def install_proof(proof)
      unless proof.is_a?(Hash) && %w[proof renewalSecret proofExpiresAt leaseExpiresAt].all? { |key| proof[key].is_a?(String) && !proof[key].empty? }
        raise Error.new(502, 'Invalid runner write proof')
      end
      now = Time.now
      expires = [Time.iso8601(proof['proofExpiresAt']), Time.iso8601(proof['leaseExpiresAt'])].min
      raise Error.new(502, 'Expired runner write proof') unless expires > now
      @proof = proof
      @renew_at = now + (expires - now) / 2
    rescue ArgumentError
      raise Error.new(502, 'Invalid runner write proof')
    end

    def retry_write_with_key(operation, payload, headers = {})
      headers = headers.merge('Idempotency-Key' => SecureRandom.uuid)
      retry_write { request('POST', run_path(@run) + '/' + operation, payload, headers) }
    end

    def retry_write
      attempts = 0
      deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + 30
      begin
        yield
      rescue Error => error
        attempts += 1
        busy = error.status == 409 && %w[IDEMPOTENCY_IN_PROGRESS V2_WRITE_BUSY].include?(error.code)
        retryable = busy || error.status >= 500 || [408, 425, 429].include?(error.status)
        delay = [0.05 * 2**(attempts - 1), error.retry_after].max
        raise unless retryable && attempts < 4 && Process.clock_gettime(Process::CLOCK_MONOTONIC) + delay < deadline
        sleep(delay)
        retry
      end
    end
  end
end
