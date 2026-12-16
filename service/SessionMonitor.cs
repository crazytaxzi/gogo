using System.IO.Pipes;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text.Json;

namespace Sentionce.Service;

sealed class SessionMonitor : IAsyncDisposable
{
    sealed record Observation(uint Session, long Received, bool Input);
    readonly NamedPipeServerStream pipe;
    readonly NamedPipeServerStream statusPipe;
    readonly Task statusLoop;
    internal string Channel { get; } = "TwinStatus-" + Guid.NewGuid().ToString("N");
    readonly CancellationTokenSource lifetime = new();
    readonly SecurityIdentifier owner;
    Observation? last;
    internal Task Completion { get; }

    internal SessionMonitor(string name, SecurityIdentifier intended)
    {
        owner = intended;
        pipe = SessionChannel.Open(name, owner);
        try
        {
            using var identity = WindowsIdentity.GetCurrent();
            statusPipe = LocalAccount.ListenAs(Channel, identity.User!);
        }
        catch { pipe.Dispose(); throw; }
        Completion = ListenAsync(lifetime.Token);
        statusLoop = PublishAsync(lifetime.Token);
    }

    internal sealed record Snapshot(string status, uint? session = null, long? ageMs = null);

    internal Snapshot Read()
    {
        if (Completion.IsCompleted || lifetime.IsCancellationRequested)
            return new("stopped");
        var value = Volatile.Read(ref last);
        if (value == null) return new("waiting");
        long age = Environment.TickCount64 - value.Received;
        if (age < 0 || age >= 3000 || !SessionChannel.Active(value.Session)) return new("waiting");
        return value.Input ? new("ready", value.Session, age) : new("unavailable");
    }

    async Task ListenAsync(CancellationToken stop)
    {
        while (!stop.IsCancellationRequested)
        {
            try { await pipe.WaitForConnectionAsync(stop); }
            catch (OperationCanceledException) when (stop.IsCancellationRequested) { break; }
            try
            {
                var response = new byte[SessionChannel.ChallengeLength + 1];
                using (var hello = CancellationTokenSource.CreateLinkedTokenSource(stop))
                {
                    hello.CancelAfter(2000);
                    await pipe.ReadExactlyAsync(response.AsMemory(0, 1), hello.Token);
                }
                if (response[0] != SessionChannel.Version) continue;
                uint session = SessionChannel.Identify(pipe, owner);
                if (session == 0) continue;
                var challenge = new byte[SessionChannel.ChallengeLength];
                while (SessionChannel.Active(session))
                {
                    using var deadline = CancellationTokenSource.CreateLinkedTokenSource(stop);
                    deadline.CancelAfter(1800);
                    RandomNumberGenerator.Fill(challenge);
                    await pipe.WriteAsync(challenge, deadline.Token);
                    await pipe.ReadExactlyAsync(response, deadline.Token);
                    if (!CryptographicOperations.FixedTimeEquals(challenge, response.AsSpan(0, challenge.Length)) ||
                        response[^1] > 1 || SessionChannel.Identify(pipe, owner) != session) break;
                    Volatile.Write(ref last, new(session, Environment.TickCount64, response[^1] == 1));
                    await Task.Delay(750, stop);
                }
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or
                OperationCanceledException) { }
            finally
            {
                Volatile.Write(ref last, null);
                pipe.Disconnect();
            }
        }
    }

    // The service's own workers receive only status and age. No incoming data
    // is interpreted. Wait for client close before reusing the pipe instance.
    async Task PublishAsync(CancellationToken stop)
    {
        while (!stop.IsCancellationRequested)
        {
            try { await statusPipe.WaitForConnectionAsync(stop); }
            catch (OperationCanceledException) when (stop.IsCancellationRequested) { return; }
            try
            {
                using var deadline = CancellationTokenSource.CreateLinkedTokenSource(stop);
                deadline.CancelAfter(800);
                var sample = Read();
                var data = JsonSerializer.Serialize(new { sample.status, sample.ageMs }) + "\n";
                await statusPipe.WriteAsync(System.Text.Encoding.UTF8.GetBytes(data), deadline.Token);
                if (await statusPipe.ReadAsync(new byte[1], deadline.Token) != 0)
                    continue; // No client commands are accepted on the status stream.
            }
            catch (Exception ex) when (ex is IOException or OperationCanceledException) { }
            finally { statusPipe.Disconnect(); }
        }
    }

    // Local, parent-owned observation channel. No user commands, paths or credentials.
    internal static async Task ObserveAsync(string name, SecurityIdentifier intended)
    {
        await using var monitor = new SessionMonitor(name, intended);
        while (true)
        {
            var next = Task.Run(Console.ReadLine);
            if (await Task.WhenAny(monitor.Completion, next) == monitor.Completion)
            {
                await monitor.Completion;
                throw new HostFailure("SESSION_MONITOR_STOPPED");
            }
            string? line = await next;
            if (line == null) return;
            if (line == "channel") { Console.WriteLine(monitor.Channel); continue; }
            if (line != "status") throw new HostFailure("INVALID_CONFIG");
            Console.WriteLine(JsonSerializer.Serialize(monitor.Read()));
        }
    }

    public async ValueTask DisposeAsync()
    {
        lifetime.Cancel();
        try { await Task.WhenAll(Completion, statusLoop).WaitAsync(TimeSpan.FromSeconds(4)); }
        finally
        {
            statusPipe.Dispose();
            pipe.Dispose();
            lifetime.Dispose();
        }
    }
}
