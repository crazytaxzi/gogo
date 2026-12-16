using System.Diagnostics;
using System.Security.Principal;

namespace Sentionce.Service;

// The interactive parent may restart only its own fixed, non-elevated
// presence worker. No service token, credentials or user command crosses here.
static class SessionAgent
{
    internal static async Task SuperviseAsync(string name, SecurityIdentifier service)
    {
        var account = LocalAccount.Current();
        if (!Environment.UserInteractive || account.Session == 0 ||
            account.Integrity.Value != "S-1-16-8192" || account.Sid == service)
            throw new HostFailure("UNSAFE_IDENTITY");

        var start = new ProcessStartInfo(Environment.ProcessPath ?? throw new HostFailure("NO_HOST"))
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            WorkingDirectory = AppContext.BaseDirectory,
            RedirectStandardInput = true,
            ArgumentList = { "--session-presence", name, service.Value }
        };
        var retries = new Queue<long>();
        while (true)
        {
            using var child = Process.Start(start) ?? throw new HostFailure("LAUNCH_FAILED");
            await child.WaitForExitAsync();
            if (child.ExitCode == 0) return;
            long now = Environment.TickCount64;
            while (retries.Count > 0 && now - retries.Peek() >= 600000) retries.Dequeue();
            if (retries.Count >= 3) throw new HostFailure("SESSION_RETRY_LIMIT");
            retries.Enqueue(now);
            await Task.Delay(1000 << (retries.Count - 1));
        }
    }

    internal static async Task RunAsync(string name, SecurityIdentifier service)
    {
        using var lifetime = new CancellationTokenSource();
        // Only the parent owns the write handle. EOF ends the worker, including
        // when the parent is terminated. The stream carries no requests.
        var closed = Task.Run(() => Console.OpenStandardInput().ReadByte());
        var work = SessionChannel.AgentAsync(name, service, lifetime.Token);
        if (await Task.WhenAny(work, closed) == closed)
            await lifetime.CancelAsync();
        try { await work.WaitAsync(TimeSpan.FromSeconds(4)); }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { }
    }
}
