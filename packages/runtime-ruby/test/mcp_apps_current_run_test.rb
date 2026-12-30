# frozen_string_literal: true
require 'minitest/autorun'
require 'copilotkit/runtime'
require 'webrick'

# Tool-call execution against a local MCP server that records every execution.
class McpAppsCurrentRunTest < Minitest::Test
  class ScriptedAgent < CopilotKit::Agent
    def initialize(events)
      super()
      @events = events
    end

    def each_event(_input, &block)
      @events.each(&block)
    end
  end

  ISSUED_CALL = [
    { 'type' => 'TOOL_CALL_START', 'toolCallId' => 'c1', 'toolCallName' => 'create_view' },
    { 'type' => 'TOOL_CALL_ARGS', 'toolCallId' => 'c1', 'delta' => '{"from":' },
    { 'type' => 'TOOL_CALL_ARGS', 'toolCallId' => 'c1', 'delta' => '"stream"}' },
    { 'type' => 'TOOL_CALL_END', 'toolCallId' => 'c1' }
  ].freeze
  STARTED_CALL = [ISSUED_CALL.first, ISSUED_CALL.last].freeze
  FINISHED = { 'type' => 'RUN_FINISHED' }.freeze
  CANCELLED = FINISHED.merge('outcome' => { 'type' => 'cancelled' }).freeze
  INTERRUPTED = FINISHED.merge('outcome' => { 'type' => 'interrupt', 'interrupts' => [{ 'id' => 'i1', 'reason' => 'approval' }] }).freeze
  ERROR = { 'type' => 'RUN_ERROR', 'message' => 'failed' }.freeze

  def setup
    @executed = []
    @server = WEBrick::HTTPServer.new(Port: 0, BindAddress: '127.0.0.1', Logger: WEBrick::Log.new(File::NULL), AccessLog: [])
    @server.mount_proc('/mcp') { |request, response| answer(JSON.parse(request.body), response) }
    @thread = Thread.new { @server.start }
  end

  def teardown
    @server.shutdown
    @thread.join
  end

  def test_executes_a_call_issued_in_the_current_run_once
    [{}, { 'outcome' => { 'type' => 'success' } }].each do |outcome|
      @executed.clear
      events = run_agent([*ISSUED_CALL, FINISHED.merge(outcome)])
      assert_equal [{ 'from' => 'stream' }], @executed
      assert_equal %w[TOOL_CALL_RESULT ACTIVITY_SNAPSHOT RUN_FINISHED], events.last(3).map { |event| event['type'] }
    end
  end

  def test_cancelled_run_then_replay_of_the_messages_executes_nothing
    run_agent([*ISSUED_CALL, CANCELLED])
    messages = [history_call('c1', '{"from":"stream"}')]
    run_agent([{ 'type' => 'MESSAGES_SNAPSHOT', 'messages' => messages }, FINISHED], messages)
    assert_empty @executed
  end

  def test_call_present_only_in_the_message_history_is_not_executed
    events = run_agent([FINISHED], [history_call('h1')])
    assert_empty @executed
    assert_equal [FINISHED], events
  end

  def test_executes_only_the_issued_call_next_to_an_open_history_call
    run_agent([*ISSUED_CALL, FINISHED], [history_call('h1')])
    assert_equal [{ 'from' => 'stream' }], @executed
  end

  { 'interrupt' => [INTERRUPTED], 'cancelled' => [CANCELLED], 'error_then_finished' => [ERROR, FINISHED] }.each do |name, ending|
    define_method("test_unsuccessful_run_executes_nothing_#{name}") do
      events = run_agent([*ISSUED_CALL, *ending])
      assert_empty @executed
      assert_equal [*ISSUED_CALL, *ending], events
    end
  end

  {
    'earlier_call_with_arguments' => [STARTED_CALL, ['c1'], [], 1],
    'earlier_call_of_another_tool' => [STARTED_CALL, ['c1', '{}', 'other_tool'], [], 1],
    'streamed_arguments' => [ISSUED_CALL, ['c1'], [{ 'from' => 'stream' }], 0],
    'new_call_without_arguments' => [STARTED_CALL, nil, [{}], 0],
    'earlier_call_without_arguments' => [STARTED_CALL, ['c1', '{}'], [{}], 0]
  }.each do |name, (events, history, executed, warnings)|
    define_method("test_arguments_never_come_from_the_history_#{name}") do
      _, logged = capture_io { run_agent([*events, FINISHED], history ? [history_call(*history)] : []) }
      assert_equal [executed, warnings], [@executed, logged.lines.length]
      refute_includes logged, 'history'
    end
  end

  STARTED = { 'type' => 'RUN_STARTED' }.freeze
  OTHER_TOOL_CALL = [ISSUED_CALL.first.merge('toolCallName' => 'other_tool'), ISSUED_CALL.last].freeze
  LATER_CALL = [ISSUED_CALL.first, { 'type' => 'TOOL_CALL_ARGS', 'toolCallId' => 'c1', 'delta' => '{"from":"later"}' }, ISSUED_CALL.last].freeze

  {
    'interrupted_then_success' => [[*ISSUED_CALL, INTERRUPTED, STARTED, FINISHED], [], 0],
    'interrupted_then_started_without_arguments' => [[*ISSUED_CALL, INTERRUPTED, STARTED, *STARTED_CALL, FINISHED], [], 1],
    'interrupted_then_new_arguments' => [[*ISSUED_CALL, INTERRUPTED, STARTED, *LATER_CALL, FINISHED], [{ 'from' => 'later' }], 0],
    'success_then_started_without_arguments' => [[*ISSUED_CALL, FINISHED, STARTED, *STARTED_CALL, FINISHED], [], 1],
    'started_again_in_the_same_run' => [[*ISSUED_CALL, *STARTED_CALL, FINISHED], [], 1],
    'started_under_another_name_before' => [[*OTHER_TOOL_CALL, *STARTED_CALL, FINISHED], [], 1],
    'success_then_cut_off' => [[FINISHED, STARTED, *ISSUED_CALL], [], 0],
    'success_then_new_arguments' => [[*ISSUED_CALL, FINISHED, STARTED, *LATER_CALL, FINISHED], [{ 'from' => 'later' }], 0],
    'success_then_success' => [[*ISSUED_CALL, FINISHED, STARTED, FINISHED], [{ 'from' => 'stream' }], 0],
    'success_then_cancelled' => [[*ISSUED_CALL, FINISHED, STARTED, CANCELLED], [], 0],
    'success_then_error_then_success' => [[*ISSUED_CALL, FINISHED, STARTED, ERROR, STARTED, FINISHED], [{ 'from' => 'stream' }], 0],
    'error_then_success' => [[*ISSUED_CALL, ERROR, STARTED, FINISHED], [], 0],
    'error_then_new_arguments' => [[*ISSUED_CALL, ERROR, STARTED, *LATER_CALL, FINISHED], [{ 'from' => 'later' }], 0],
    'error_then_started_without_arguments' => [[*ISSUED_CALL, ERROR, STARTED, *STARTED_CALL, FINISHED], [], 1],
    'finished_then_error_in_the_same_run' => [[*ISSUED_CALL, FINISHED, ERROR], [], 0],
    'finished_then_error_in_the_same_run_then_success' => [[*ISSUED_CALL, FINISHED, ERROR, STARTED, FINISHED], [], 0],
    'error_then_call_in_the_same_run_then_success' => [[ERROR, *ISSUED_CALL, FINISHED, STARTED, FINISHED], [], 0],
    'started_after_the_run_finished' => [[FINISHED, *ISSUED_CALL], [], 0]
  }.each do |name, (events, executed, warnings)|
    define_method("test_several_runs_in_one_stream_#{name}") do
      _, logged = capture_io { run_agent(events) }
      assert_equal [executed, warnings], [@executed, logged.lines.length]
    end
  end

  private

  def run_agent(events, messages = [])
    server = { 'type' => 'http', 'url' => "http://127.0.0.1:#{@server.listeners.first.addr[1]}/mcp" }
    output = []
    CopilotKit::UIAgent.new(agent: ScriptedAgent.new(events), mcp_servers: [server])
                       .each_event('threadId' => 't', 'runId' => 'r', 'messages' => messages) { |event| output << event }
    output
  end

  def history_call(id, arguments = '{"from":"history"}', name = 'create_view')
    { 'id' => "message-#{id}", 'role' => 'assistant',
      'toolCalls' => [{ 'id' => id, 'type' => 'function', 'function' => { 'name' => name, 'arguments' => arguments } }] }
  end

  def answer(rpc, response)
    result = case rpc['method']
             when 'initialize' then { 'protocolVersion' => '2025-03-26', 'capabilities' => {} }
             when 'tools/list'
               { 'tools' => [{ 'name' => 'create_view', 'inputSchema' => { 'type' => 'object' }, '_meta' => { 'ui' => { 'resourceUri' => 'ui://diagram' } } }] }
             when 'tools/call'
               @executed << rpc.dig('params', 'arguments')
               { 'content' => [{ 'type' => 'text', 'text' => 'done' }] }
             end
    response.status = 202 unless result
    response['content-type'] = 'application/json'
    response.body = JSON.generate('jsonrpc' => '2.0', 'id' => rpc['id'], 'result' => result) if result
  end
end
