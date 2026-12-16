using System.Reflection;
using System.IO.Pipes;

namespace Sentionce.Service;

sealed class Broker : IDisposable
{
    readonly CancellationTokenSource stop = new();
    readonly NamedPipeServerStream pipe;
    readonly SessionMonitor? desktop;
    public Task Completion { get; }

    Broker(Settings settings, LocalAccount owner, NamedPipeServerStream pipe)
    {
        this.pipe = pipe;
        if (settings.DesktopUser != null)
        {
            desktop = new SessionMonitor(settings.Pipe + "-desktop", settings.DesktopUser);
            settings = settings with { StatusChannel = desktop.Channel };
        }
        Completion = ListenAsync(settings, owner, stop.Token);
    }

    public static async Task<Broker> StartAsync(Settings settings)
    {
        // Check the complete build manifest, including modules not used by the probe.
        var manifest = typeof(Broker).Assembly.GetCustomAttributes<AssemblyMetadataAttribute>()
            .SingleOrDefault(entry => entry.Key == "TwinDependencies")?.Value;
        if (string.IsNullOrEmpty(manifest) ||
            manifest.Split('|').Any(file => !File.Exists(Path.Combine(AppContext.BaseDirectory, file))))
            throw new HostFailure("MISSING_PAYLOAD");

        var owner = LocalAccount.Current();
        var pipe = owner.Listen(settings.Pipe);
        try
        {
            await Worker.PreflightAsync(settings);
            var broker = new Broker(settings, owner, pipe);
            if (broker.Completion.IsCompleted)
            {
                broker.Dispose();
                throw new HostFailure("BROKER_STOPPED");
            }
            return broker;
        }
        catch
        {
            pipe.Dispose();
            throw;
        }
    }

    async Task ListenAsync(Settings settings, LocalAccount owner, CancellationToken token)
    {
        while (!token.IsCancellationRequested)
        {
            try { await pipe.WaitForConnectionAsync(token); }
            catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
            try
            {
                using var hello = CancellationTokenSource.CreateLinkedTokenSource(token);
                hello.CancelAfter(TimeSpan.FromSeconds(10));
                byte[] first = new byte[1];
                if (await pipe.ReadAsync(first, hello.Token) == 0 || !owner.Accepts(pipe)) continue;
                token.ThrowIfCancellationRequested();
                await Worker.ServeAsync(settings, pipe, first, token);
            }
            catch (OperationCanceledException) { }
            catch (IOException) { } // disconnected before authentication
            finally { pipe.Disconnect(); }
        }
    }

    public void Dispose()
    {
        stop.Cancel();
        try
        {
            var stopped = desktop == null ? Completion :
                Task.WhenAll(Completion, desktop.DisposeAsync().AsTask());
            stopped.WaitAsync(TimeSpan.FromSeconds(7)).GetAwaiter().GetResult();
        }
        finally
        {
            pipe.Dispose();
            stop.Dispose();
        }
    }
}
