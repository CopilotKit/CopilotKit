using System.Diagnostics;
using System.Text.Json.Nodes;
using CopilotKit.Intelligence;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

/// <summary>Tool-call execution against a local MCP server that records every execution.</summary>
internal static class McpAppsCurrentRunTests
{
    private const string Finished = """{"type":"RUN_FINISHED"}""";
    private const string Success = """{"type":"RUN_FINISHED","outcome":{"type":"success"}}""";
    private const string Cancelled = """{"type":"RUN_FINISHED","outcome":{"type":"cancelled"}}""";
    private const string Interrupted = """{"type":"RUN_FINISHED","outcome":{"type":"interrupt","interrupts":[{"id":"i1","reason":"approval"}]}}""";
    private const string Error = """{"type":"RUN_ERROR","message":"failed"}""";
    private const string FromStream = """{"from":"stream"}""";
    private static readonly string[] IssuedCall =
    [
        """{"type":"TOOL_CALL_START","toolCallId":"c1","toolCallName":"create_view"}""",
        """{"type":"TOOL_CALL_ARGS","toolCallId":"c1","delta":"{\"from\":"}""",
        """{"type":"TOOL_CALL_ARGS","toolCallId":"c1","delta":"\"stream\"}"}""",
        """{"type":"TOOL_CALL_END","toolCallId":"c1"}"""
    ];

    private static readonly string[] StartedCall = [IssuedCall[0], IssuedCall[^1]];

    private const string Started = """{"type":"RUN_STARTED"}""";
    private const string FromLater = """{"from":"later"}""";
    private static readonly string[] OtherToolCall = ["""{"type":"TOOL_CALL_START","toolCallId":"c1","toolCallName":"other_tool"}""", IssuedCall[^1]];
    private static readonly string[] LaterCall = [IssuedCall[0], """{"type":"TOOL_CALL_ARGS","toolCallId":"c1","delta":"{\"from\":\"later\"}"}""", IssuedCall[^1]];

    public static async Task RunAsync()
    {
        var executed = new List<string>();
        var builder = WebApplication.CreateBuilder(); builder.Logging.ClearProviders(); builder.WebHost.UseUrls("http://127.0.0.1:0");
        await using var app = builder.Build();
        app.MapPost("/mcp", async (HttpRequest request) => Answer((await JsonNode.ParseAsync(request.Body))!, executed));
        await app.StartAsync();
        var address = app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.Single();
        using var http = new HttpClient();
        var server = new McpAppServer { Url = new Uri(address + "/mcp") };
        var failures = new List<string>(); var reports = new List<string>();

        async Task<string[]> Run(string[] events, params JsonObject[] messages)
        {
            var input = new JsonObject { ["threadId"] = "t", ["runId"] = "r", ["messages"] = new JsonArray(messages.Select(message => message.DeepClone()).ToArray()), ["tools"] = new JsonArray() };
            var agent = new McpAppsAgent(new SequenceAgent(events.Select(item => JsonNode.Parse(item)!.AsObject()).ToList()), [server], http, reports.Add);
            var types = new List<string>();
            await foreach (var item in agent.RunAsync(input, CancellationToken.None)) types.Add(item["type"]!.GetValue<string>());
            return [.. types];
        }
        void Expect(string name, string[] expected, bool events = true)
        {
            var passed = executed.SequenceEqual(expected) && events;
            Console.WriteLine($"{(passed ? "PASS" : "FAIL")} {name}: executed {executed.Count}, expected {expected.Length}");
            if (!passed) failures.Add(name);
            executed.Clear();
        }

        foreach (var finished in new[] { Finished, Success })
        {
            var types = await Run([.. IssuedCall, finished]);
            Expect("MCP Apps executes a call issued in the current run once", [FromStream], types[^3..].SequenceEqual(["TOOL_CALL_RESULT", "ACTIVITY_SNAPSHOT", "RUN_FINISHED"]));
        }

        await Run([.. IssuedCall, Cancelled]);
        await Run([Finished], HistoryCall("c1", FromStream));
        Expect("MCP Apps executes nothing for a cancelled run and a later replay of its messages", []);

        await Run([Finished], HistoryCall("h1"));
        Expect("MCP Apps does not execute a call present only in the message history", []);

        await Run([.. IssuedCall, Finished], HistoryCall("h1"));
        Expect("MCP Apps executes only the issued call next to an open history call", [FromStream]);

        foreach (var (name, ending) in new[] { ("interrupted", new[] { Interrupted }), ("cancelled", [Cancelled]), ("failed", [Error, Finished]) })
        {
            var types = await Run([.. IssuedCall, .. ending]);
            Expect($"MCP Apps executes nothing after a run that was {name}", [], types.Length == IssuedCall.Length + ending.Length);
        }

        foreach (var (name, events, history, expected, warnings) in new (string, string[], JsonObject[], string[], int)[]
        {
            ("leaves an earlier call started without its arguments open", StartedCall, [HistoryCall("c1")], [], 1),
            ("leaves an earlier call of another tool open", StartedCall, [HistoryCall("c1", "{}", "other_tool")], [], 1),
            ("uses the streamed arguments, not those in the history", IssuedCall, [HistoryCall("c1")], [FromStream], 0),
            ("executes a new call without arguments", StartedCall, [], ["{}"], 0),
            ("executes an earlier call that had no arguments", StartedCall, [HistoryCall("c1", "{}")], ["{}"], 0),
            ("executes nothing for an interrupted run before a successful one", [.. IssuedCall, Interrupted, Started], [], [], 0),
            ("executes nothing for an interrupted run before a start without arguments", [.. IssuedCall, Interrupted, Started, .. StartedCall], [], [], 0),
            ("leaves a call of a successful run open when it is started again without arguments", [.. IssuedCall, Finished, Started, .. StartedCall], [], [], 1),
            ("leaves a call open when it is started again without arguments in the same run", [.. IssuedCall, .. StartedCall], [], [], 1),
            ("leaves a call open when it was started under another name before", [.. OtherToolCall, .. StartedCall], [], [], 1),
            ("executes a call issued again after a successful run once with its new arguments", [.. IssuedCall, Finished, Started, .. LaterCall], [], [FromLater], 0),
            ("executes an open call of an earlier successful run once", [.. IssuedCall, Finished, Started], [], [FromStream], 0)
        })
        {
            reports.Clear();
            using var trace = new StringWriter(); using var listener = new TextWriterTraceListener(trace);
            Trace.Listeners.Add(listener);
            await Run([.. events, Finished], history);
            Trace.Listeners.Remove(listener);
            var logged = trace.ToString();
            Expect("MCP Apps " + name, expected, reports.Count == warnings && logged.Split("left open").Length - 1 == warnings && !logged.Contains("history"));
        }

        await Run([Finished, Started, .. IssuedCall]);
        Expect("MCP Apps executes nothing for a run that is cut off after a successful one", []);

        await app.StopAsync();
        if (failures.Count > 0) throw new Exception($"{failures.Count} MCP Apps checks failed");
    }

    private static JsonObject HistoryCall(string id, string arguments = """{"from":"history"}""", string name = "create_view") => new()
    {
        ["id"] = "message-" + id, ["role"] = "assistant",
        ["toolCalls"] = new JsonArray(new JsonObject { ["id"] = id, ["type"] = "function", ["function"] = new JsonObject { ["name"] = name, ["arguments"] = arguments } })
    };

    private static IResult Answer(JsonNode rpc, List<string> executed)
    {
        JsonNode? result = null;
        switch (rpc["method"]!.GetValue<string>())
        {
            case "initialize": result = JsonNode.Parse("""{"protocolVersion":"2025-03-26","capabilities":{}}"""); break;
            case "tools/list": result = JsonNode.Parse("""{"tools":[{"name":"create_view","inputSchema":{"type":"object"},"_meta":{"ui":{"resourceUri":"ui://diagram"}}}]}"""); break;
            case "tools/call":
                executed.Add(rpc["params"]!["arguments"]!.ToJsonString());
                result = JsonNode.Parse("""{"content":[{"type":"text","text":"done"}]}"""); break;
        }
        if (result is null) return Results.StatusCode(202);
        return Results.Text(new JsonObject { ["jsonrpc"] = "2.0", ["id"] = rpc["id"]?.DeepClone(), ["result"] = result }.ToJsonString(), "application/json");
    }
}
