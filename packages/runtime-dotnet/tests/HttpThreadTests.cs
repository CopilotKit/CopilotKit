using System.Net;
using System.Net.Http.Json;
using System.Text.Json.Nodes;
using CopilotKit.Intelligence;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

internal static class HttpThreadTests
{
    internal static async Task RunAsync()
    {
        var upstream = new PlatformHandler();
        using var http = new HttpClient(upstream);
        using var platform = new IntelligenceClient(new IntelligenceOptions { ApiKey = "fixture" }, http);
        var client = new HttpThreadClient(platform, "thread", "server-user", "agent");
        await ExpectStatus(502, () => client.StartAsync("run", null, default));
        await ExpectStatus(502, () => client.ReplayAsync(null, default));
        await ExpectStatus(400, () => client.ReplayAsync(new JsonObject { ["endUserId"] = "other" }, default));
        var capped = new HttpThreadClient(platform, "capped", "server-user", "agent");
        await ExpectStatus(502, () => capped.StartAsync("run", null, default));
        await ExpectStatus(502, () => capped.ReplayAsync(null, default));

        using (var writer = new AppendHandler())
        using (var transport = new HttpClient(writer))
        using (var sdk = new IntelligenceClient(new IntelligenceOptions { ApiKey = "test" }, transport))
        {
            var stopped = false;
            var threadClient = new HttpThreadClient(sdk, "thread", "owner", "agent");
            var access = new HttpThreadClient.Access("proof", "renewal", DateTimeOffset.UtcNow.AddMinutes(1));
            await using var publisher = new HttpThreadPublisher(threadClient, "run", access, TimeSpan.FromSeconds(2), () => stopped = true);
            var identity = new EventSequencer("thread", "run");
            foreach (var type in new[] { "RUN_STARTED", "CUSTOM", "RUN_FINISHED" })
                await publisher.PublishAsync(identity.StampAgentEvent(new JsonObject { ["type"] = type }), default);
            await publisher.CompleteAsync(default);
            if (!stopped || writer.Accepted.Count != 2 || writer.Accepted[0]["type"]?.GetValue<string>() != "RUN_STARTED" ||
                writer.Accepted[1]["code"]?.GetValue<string>() != "RUN_EVENT_TOO_LARGE" ||
                writer.Accepted[1]["metadata"]?["cpki_event_seq"]?.GetValue<long>() != 2)
                throw new Exception("A singleton platform 413 must release the native producer at the first rejected sequence");
        }

        var builder = WebApplication.CreateBuilder();
        builder.Logging.ClearProviders();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        await using var app = builder.Build();
        await using var runtime = new IntelligenceRuntime(new RuntimeOptions
        {
            ThreadTransport = "http", Intelligence = platform, TelemetryDisabled = true,
            Agents = new Dictionary<string, IRuntimeAgent> { ["agent"] = new HttpAgent(new Uri("http://unused.test"), http) },
            IdentifyUser = (_, _) => ValueTask.FromResult<RuntimeUser?>(new RuntimeUser("server-user"))
        });
        runtime.Map(app);
        await app.StartAsync();
        using var browser = new HttpClient { BaseAddress = new Uri(app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.Single()) };
        var count = upstream.Calls;
        foreach (var (path, data, expected) in new[] {
            ("agent/agent/connect", new JsonObject { ["threadId"] = "thread" }, 426),
            ("threads/subscribe", new JsonObject(), 404),
            ("agent/agent/stop/thread", new JsonObject { ["runID"] = "earlier" }, 400)
        })
        {
            using var response = await browser.PostAsJsonAsync("/copilotkit/" + path, data);
            if ((int)response.StatusCode != expected || upstream.Calls != count)
                throw new Exception($"Unexpected HTTP transport request on {path}: {(int)response.StatusCode}");
        }
        var pageInput = new { threadId = "large", threadTransport = "http", threadReplay = new { streamMode = "connect", limit = 1 } };
        using var largePage = await browser.PostAsJsonAsync("/copilotkit/agent/agent/connect", pageInput);
        var snapshot = await largePage.Content.ReadFromJsonAsync<JsonObject>();
        if (largePage.StatusCode != HttpStatusCode.OK || snapshot?["events"]?[0]?["type"]?.GetValue<string>() != "STATE_SNAPSHOT" ||
            snapshot["events"]![0]!["snapshot"]!["context"]!.GetValue<string>() != PlatformHandler.LargeText)
            throw new Exception("The HTTP connect route must return the complete negotiated state snapshot above 16 MiB: " + (int)largePage.StatusCode);
        await app.StopAsync();
        Console.WriteLine("PASS HTTP Thread admission receipt, missing API, replay identity and browser negotiation");
    }

    private static async Task ExpectStatus(int status, Func<Task> action)
    {
        try { await action(); }
        catch (RuntimeRequestException error) when (error.StatusCode == status) { return; }
        throw new Exception("Expected HTTP Thread status " + status);
    }

    private sealed class AppendHandler : HttpMessageHandler
    {
        internal List<JsonObject> Accepted { get; } = [];
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            var batch = (await request.Content!.ReadFromJsonAsync<JsonObject>(ct))!["events"]!.AsArray();
            if (batch.Any(frame => frame!["raw"]!["type"]!.GetValue<string>() == "CUSTOM"))
                return new HttpResponseMessage(HttpStatusCode.RequestEntityTooLarge);
            var first = Accepted.Count + 1;
            Accepted.AddRange(batch.Select(frame => frame!["raw"]!.AsObject()));
            return new HttpResponseMessage(HttpStatusCode.OK) { Content = JsonContent.Create(new { firstEventSeq = first, lastEventSeq = Accepted.Count }) };
        }
    }

    private sealed class PlatformHandler : HttpMessageHandler
    {
        internal static readonly string LargeText = new('x', 17 * 1024 * 1024);
        internal int Calls { get; private set; }
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            Calls++;
            if (request.RequestUri!.AbsolutePath.EndsWith("/capped/agent-runs", StringComparison.Ordinal))
            {
                var receipt = new HttpResponseMessage(HttpStatusCode.Created) { Content = JsonContent.Create(new {
                    padding = LargeText, run = new { threadId = "capped", runId = "run" }, runnerWrite = new {
                        proof = "test", renewalSecret = "test", proofExpiresAt = DateTimeOffset.UtcNow, leaseExpiresAt = DateTimeOffset.UtcNow
                    }
                }) };
                receipt.Headers.Add("X-CPKI-Run-Attempt", request.Headers.GetValues("X-CPKI-Run-Attempt"));
                return Task.FromResult(receipt);
            }
            if (request.RequestUri.AbsolutePath.EndsWith("/capped/replay-pages", StringComparison.Ordinal))
                return Task.FromResult(new HttpResponseMessage(HttpStatusCode.NotFound) {
                    Content = JsonContent.Create(new { code = "THREAD_NOT_FOUND", padding = LargeText })
                });
            if (request.RequestUri.AbsolutePath.EndsWith("/large/replay-pages", StringComparison.Ordinal))
                return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = JsonContent.Create(new
                {
                    events = new[] { new { type = "STATE_SNAPSHOT", snapshot = new { context = LargeText } } },
                    lockFree = true, nextCursor = (string?)null
                }) });
            if (request.RequestUri!.AbsolutePath.EndsWith("/agent-runs", StringComparison.Ordinal))
                return Task.FromResult(new HttpResponseMessage(HttpStatusCode.Created) { Content = JsonContent.Create(new
                {
                    run = new { threadId = "thread", runId = "run" },
                    runnerWrite = new { proof = "private", renewalSecret = "private", proofExpiresAt = DateTimeOffset.UtcNow.AddMinutes(1), leaseExpiresAt = DateTimeOffset.UtcNow.AddMinutes(1) }
                }) });
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.NotFound) { Content = JsonContent.Create(new { code = "ROUTE_NOT_FOUND" }) });
        }
    }
}
