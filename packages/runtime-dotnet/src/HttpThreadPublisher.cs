using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading.Channels;

namespace CopilotKit.Intelligence;

internal interface IThreadPublisher : IAsyncDisposable
{
    Task PublishAsync(JsonObject frame, CancellationToken ct);
    Task CompleteAsync(CancellationToken ct);
    void Abort();
}

/// <summary>Publishes bounded ordered batches. Only one request can rotate or use this producer's proof at a time.</summary>
internal sealed class HttpThreadPublisher(HttpThreadClient client, string run, HttpThreadClient.Access initialAccess,
    TimeSpan deliveryTimeout, Action cancelProducer) : IThreadPublisher
{
    private readonly SemaphoreSlim writer = new(1, 1);
    private readonly CancellationTokenSource lifetime = new();
    private readonly Channel<JsonObject> queue = Channel.CreateBounded<JsonObject>(new BoundedChannelOptions(256) { SingleReader = true });
    private HttpThreadClient.Access access = initialAccess;
    private Task? delivery;
    private volatile bool oversizeTerminal;
    internal const int MaxBatchBytes = 8 * 1024 * 1024;

    // Account for the encoded event, its UUID wrapper and the request envelope.
    private static long FrameBytes(JsonObject frame)
    {
        using var json = new Utf8JsonWriter(Stream.Null, new JsonWriterOptions { Encoder = IntelligenceClient.ThreadJson.Encoder });
        frame.WriteTo(json);
        json.Flush();
        return json.BytesCommitted + 64;
    }

    public async Task PublishAsync(JsonObject frame, CancellationToken ct)
    {
        if (oversizeTerminal) return;
        frame["thread_id"] = frame["threadId"]?.DeepClone();
        frame["run_id"] = frame["runId"]?.DeepClone();
        delivery ??= DeliverAsync();
        await queue.Writer.WriteAsync(frame, ct);
    }

    public async Task CompleteAsync(CancellationToken ct)
    {
        queue.Writer.TryComplete();
        if (delivery is not null) await delivery.WaitAsync(ct);
    }

    private async Task UseProofAsync(List<JsonObject>? batch, CancellationToken ct)
    {
        await writer.WaitAsync(ct);
        try
        {
            if (access.Expiry - DateTimeOffset.UtcNow <= TimeSpan.FromSeconds(10))
                access = await client.RenewAsync(run, access, ct);
            if (batch is not null) await client.AppendAsync(run, batch, access, ct);
        }
        finally { writer.Release(); }
    }

    private async Task AppendOrSplitAsync(List<JsonObject> batch, CancellationToken ct)
    {
        try { await UseProofAsync(batch, ct); }
        catch (RuntimeRequestException error) when (error.StatusCode == 413)
        {
            if (batch.Count > 1)
            {
                // A rejected batch committed no events. Each smaller write gets its own idempotency key.
                var half = batch.Count / 2;
                await AppendOrSplitAsync(batch.GetRange(0, half), ct);
                if (!oversizeTerminal) await AppendOrSplitAsync(batch.GetRange(half, batch.Count - half), ct);
                return;
            }
            var rejected = batch[0];
            var terminal = new JsonObject
            {
                ["type"] = "RUN_ERROR", ["message"] = "Agent event exceeds the Intelligence size limit",
                ["code"] = "RUN_EVENT_TOO_LARGE", ["threadId"] = rejected["threadId"]?.DeepClone(), ["runId"] = run,
                ["thread_id"] = rejected["threadId"]?.DeepClone(), ["run_id"] = run,
                ["metadata"] = new JsonObject { ["cpki_event_id"] = Guid.NewGuid().ToString(), ["cpki_event_seq"] = rejected["metadata"]!["cpki_event_seq"]!.DeepClone() }
            };
            await UseProofAsync([terminal], ct);
            oversizeTerminal = true;
            queue.Writer.TryComplete();
            cancelProducer();
        }
    }

    private async Task DeliverAsync()
    {
        try
        {
            while (await queue.Reader.WaitToReadAsync(lifetime.Token))
            {
                await Task.Delay(5, lifetime.Token);
                var batch = new List<JsonObject>(32);
                var bytes = 16L;
                while (batch.Count < 32 && queue.Reader.TryPeek(out var next))
                {
                    var frameBytes = FrameBytes(next);
                    if (batch.Count > 0 && bytes + frameBytes > MaxBatchBytes) break;
                    if (!queue.Reader.TryRead(out var frame)) break;
                    batch.Add(frame);
                    bytes += frameBytes;
                }
                using var deadline = CancellationTokenSource.CreateLinkedTokenSource(lifetime.Token);
                deadline.CancelAfter(deliveryTimeout);
                await AppendOrSplitAsync(batch, deadline.Token);
                if (oversizeTerminal) return;
            }
        }
        catch (Exception error)
        {
            queue.Writer.TryComplete(error);
            cancelProducer();
            throw;
        }
    }

    internal async Task MonitorAsync(Action stopRequested, CancellationToken ct)
    {
        try
        {
            using var timer = new PeriodicTimer(TimeSpan.FromSeconds(1));
            while (await timer.WaitForNextTickAsync(ct))
            {
                try
                {
                    await UseProofAsync(null, ct);
                    if (await client.StopAsync(run, false, ct)) { stopRequested(); return; }
                }
                catch (Exception)
                {
                    if (ct.IsCancellationRequested) return;
                    if (DateTimeOffset.UtcNow >= Volatile.Read(ref access).Expiry) { cancelProducer(); return; }
                }
            }
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { }
    }

    public void Abort()
    {
        try { lifetime.Cancel(); } catch (ObjectDisposedException) { }
    }

    public async ValueTask DisposeAsync()
    {
        await lifetime.CancelAsync();
        queue.Writer.TryComplete();
        if (delivery is not null) try { await delivery; } catch (Exception) { /* The producer observes failed delivery through CompleteAsync. */ }
        lifetime.Dispose();
        writer.Dispose();
    }
}
