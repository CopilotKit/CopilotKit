using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;

namespace CopilotKit.Intelligence;

/// <summary>Binds each durable Thread operation to the server's identified user and selected agent.</summary>
internal sealed class HttpThreadClient(IntelligenceClient platform, string thread, string user, string agent)
{
    private readonly string path = "/api/v2/runtime/threads/" + Segment(thread);
    private JsonObject Owner() => new() { ["endUserId"] = user, ["agentId"] = agent };
    private static string Segment(string id) => id is "." or ".." ? throw new RuntimeRequestException(400, "Invalid Thread identifier") : Uri.EscapeDataString(id);
    private static string RunPath(string run) => "/agent-runs/" + Segment(run);
    internal static RuntimeRequestException InvalidReply() => new(502, "Invalid Intelligence HTTP Thread response");
    internal static string Text(JsonNode? data, string property) =>
        (data as JsonObject)?[property] is JsonValue value && value.TryGetValue<string>(out var text) && !string.IsNullOrWhiteSpace(text) ? text : throw InvalidReply();

    private async Task<JsonObject> RequestAsync(HttpMethod method, string suffix, JsonObject? body, CancellationToken ct,
        Dictionary<string, string>? headers = null, Action<HttpResponseMessage>? receipt = null)
    {
        try
        {
            var result = await platform.RequestHttpThreadAsync(method, path + suffix, body, ct, headers, receipt);
            return result as JsonObject ?? throw InvalidReply();
        }
        catch (IntelligenceException error) { throw new RuntimeRequestException(error.StatusCode, "Intelligence HTTP Thread request failed") { RetryAfter = error.RetryAfter }; }
    }

    private async Task<JsonObject> WriteAsync(string suffix, JsonObject body, Dictionary<string, string> headers, CancellationToken ct,
        Action<HttpResponseMessage>? receipt = null)
    {
        for (var attempt = 0; ; attempt++)
        {
            try { return await RequestAsync(HttpMethod.Post, suffix, body, ct, headers, receipt); }
            catch (Exception error) when (attempt < 2 && !ct.IsCancellationRequested &&
                (error is OperationCanceledException || error is RuntimeRequestException { StatusCode: 429 or >= 500 } or RuntimeRequestException { RetryAfter: not null }))
            {
                var delay = TimeSpan.FromMilliseconds(100 << attempt);
                if (error is RuntimeRequestException { RetryAfter: { } retryAfter } && retryAfter > delay)
                {
                    if (retryAfter > TimeSpan.FromSeconds(10)) throw;
                    delay = retryAfter;
                }
                await Task.Delay(delay, ct);
            }
        }
    }

    internal sealed record Access(string Proof, string RenewalSecret, DateTimeOffset Expiry)
    {
        internal static Access Parse(JsonNode? data)
        {
            if (!DateTimeOffset.TryParse(Text(data, "proofExpiresAt"), out var proofExpiry) ||
                !DateTimeOffset.TryParse(Text(data, "leaseExpiresAt"), out var leaseExpiry)) throw InvalidReply();
            return new(Text(data, "proof"), Text(data, "renewalSecret"), proofExpiry < leaseExpiry ? proofExpiry : leaseExpiry);
        }
    }

    internal sealed record Admission(bool Execute, Access WriteAccess, string? BackendThread);
    internal async Task<Admission> StartAsync(string run, string? parent, CancellationToken ct)
    {
        var body = Owner();
        body["runId"] = run;
        body["supportsBackendThreadId"] = true;
        if (parent is not null) body["parentRunId"] = parent;
        var key = Convert.ToBase64String(SHA256.HashData(Encoding.UTF8.GetBytes(thread + "\0" + run)))
            .TrimEnd('=').Replace('+', '-').Replace('/', '_');
        var attempt = Guid.NewGuid().ToString();
        string? producer = null;
        var replayed = false;
        var result = await WriteAsync("/agent-runs", body, new() { ["Idempotency-Key"] = key, ["X-CPKI-Run-Attempt"] = attempt }, ct, response =>
        {
            producer = response.Headers.TryGetValues("X-CPKI-Run-Attempt", out var attempts) ? attempts.SingleOrDefault() : null;
            replayed = response.Headers.TryGetValues("Idempotency-Replayed", out var replay) && replay.SingleOrDefault() == "true";
        });
        if (string.IsNullOrEmpty(producer) || (!replayed && producer != attempt) ||
            Text(result["run"], "threadId") != thread || Text(result["run"], "runId") != run) throw InvalidReply();
        return new(producer == attempt, Access.Parse(result["runnerWrite"]), result["backendThreadId"]?.GetValue<string>());
    }

    internal async Task<Access> RenewAsync(string run, Access access, CancellationToken ct) =>
        Access.Parse(await WriteAsync(RunPath(run) + "/runner-write-renewals", new() { ["renewalSecret"] = access.RenewalSecret },
            new() { ["Idempotency-Key"] = Guid.NewGuid().ToString() }, ct));

    internal async Task AppendAsync(string run, List<JsonObject> batch, Access access, CancellationToken ct)
    {
        var frames = new JsonArray();
        foreach (var raw in batch) frames.Add(new JsonObject { ["eventId"] = Text(raw["metadata"], "cpki_event_id"), ["raw"] = raw });
        JsonObject result;
        try
        {
            result = await WriteAsync(RunPath(run) + "/events", new() { ["events"] = frames },
                new() { ["Idempotency-Key"] = Guid.NewGuid().ToString(), ["X-CPKI-Runner-Write-Proof"] = access.Proof }, ct);
        }
        finally
        {
            // A platform 413 can require the same raw events in smaller request objects.
            foreach (var frame in frames) frame!.AsObject().Remove("raw");
        }
        var first = batch[0]["metadata"]!["cpki_event_seq"]!.GetValue<long>();
        if (result["firstEventSeq"]?.GetValue<long>() != first || result["lastEventSeq"]?.GetValue<long>() != first + batch.Count - 1)
            throw InvalidReply();
    }

    internal async Task<bool> StopAsync(string run, bool requestStop, CancellationToken ct)
    {
        var suffix = RunPath(run) + "/stop-request";
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(TimeSpan.FromSeconds(3));
        var reply = requestStop ? await RequestAsync(HttpMethod.Put, suffix, Owner(), deadline.Token) :
            await RequestAsync(HttpMethod.Get, suffix + "?endUserId=" + Uri.EscapeDataString(user) + "&agentId=" + Uri.EscapeDataString(agent), null, deadline.Token);
        return reply["stopRequested"] is JsonValue value && value.TryGetValue<bool>(out var stopped) ? stopped : throw InvalidReply();
    }

    internal async Task<JsonObject> ReplayAsync(JsonObject? replay, CancellationToken ct)
    {
        var body = Owner();
        if (replay is null)
        {
            body["streamMode"] = "connect";
            body["limit"] = 1;
            body["runHistory"] = new JsonObject { ["version"] = 1, ["limit"] = 1 };
        }
        else foreach (var field in replay)
        {
            if (field.Key is not ("streamMode" or "runId" or "lastSeenEventId" or "runHistory" or "cursor" or "limit"))
                throw new RuntimeRequestException(400, "Invalid Thread replay request");
            body[field.Key] = field.Value?.DeepClone();
        }
        var page = await RequestAsync(HttpMethod.Post, "/replay-pages", body, ct);
        if (page["events"] is not JsonArray || page["lockFree"] is not JsonValue availability || !availability.TryGetValue<bool>(out _) ||
            !page.ContainsKey("nextCursor") || (page["nextCursor"] is not null && (page["nextCursor"] is not JsonValue cursor || !cursor.TryGetValue<string>(out _))))
            throw InvalidReply();
        var unknown = page.Select(field => field.Key).Where(key => key is not
            ("events" or "lockFree" or "nextCursor" or "latestEventId" or "activeRunId" or "historyWindow" or "runHistory")).ToArray();
        foreach (var field in unknown) page.Remove(field);
        return page;
    }

    internal static JsonObject Reference(string thread, string? run) => new()
    {
        ["threadId"] = thread, ["runId"] = run, ["runHistoryVersion"] = 1, ["transport"] = "http"
    };
}
