using System.Diagnostics;
using System.IO.Pipes;
using System.Text.Json;

namespace Sentionce.Service;

static class Worker
{
    static Process Launch(Settings settings, bool probe)
    {
        string root = AppContext.BaseDirectory;
        var start = new ProcessStartInfo(Path.Combine(root, "runtime", "node.exe"))
        {
            WorkingDirectory = root,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            ArgumentList =
            {
                Path.Combine(root, "src", probe ? "check.mjs" : "main.mjs"),
                "--machine", settings.Machine, "--state", settings.State
            }
        };
        if (settings.WriteWitness is string witness)
        {
            start.ArgumentList.Add("--write-witness");
            start.ArgumentList.Add(witness);
        }
        if (settings.Compact && !probe) start.ArgumentList.Add("--compact");
        start.Environment.Remove("NODE_OPTIONS");
        start.Environment.Remove("NODE_PATH");
        start.Environment.Remove("TWIN_SESSION_CHANNEL");
        if (!probe && settings.StatusChannel != null)
            start.Environment["TWIN_SESSION_CHANNEL"] = settings.StatusChannel;
        return Process.Start(start) ?? throw new HostFailure("LAUNCH_FAILED");
    }

    static async Task CloseAsync(Process child)
    {
        try { child.StandardInput.Close(); }
        catch (IOException) { }
        if (child.HasExited) return;
        try { await child.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(2)); }
        catch (TimeoutException)
        {
            try { child.Kill(entireProcessTree: true); }
            catch (InvalidOperationException) when (child.HasExited) { }
            await child.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(2));
        }
    }

    public static async Task PreflightAsync(Settings settings)
    {
        try
        {
            using var child = Launch(settings, probe: true);
            try
            {
                var bytes = new byte[4096];
                var report = child.StandardOutput.BaseStream.ReadAtLeastAsync(bytes, bytes.Length,
                    throwOnEndOfStream: false).AsTask();
                var errors = child.StandardError.BaseStream.CopyToAsync(Stream.Null);
                await Task.WhenAll(report, errors, child.WaitForExitAsync()).WaitAsync(TimeSpan.FromSeconds(14));
                if (child.ExitCode == 0 && report.Result < bytes.Length)
                {
                    using var json = JsonDocument.Parse(bytes.AsMemory(0, report.Result));
                    var item = json.RootElement;
                    if (item.GetProperty("ok").GetBoolean() &&
                        item.GetProperty("machine").GetString() == settings.Machine) return;
                }
            }
            finally { await CloseAsync(child); }
        }
        catch (Exception) { throw new HostFailure("PREFLIGHT_FAILED"); }
        throw new HostFailure("PREFLIGHT_FAILED");
    }

    public static async Task ServeAsync(Settings settings, NamedPipeServerStream pipe,
        byte[] first, CancellationToken stop)
    {
        using var child = Launch(settings, probe: false);
        using var session = CancellationTokenSource.CreateLinkedTokenSource(stop);
        var input = child.StandardInput.BaseStream;
        var output = child.StandardOutput.BaseStream;
        async Task ForwardAsync()
        {
            await input.WriteAsync(first, session.Token);
            var buffer = new byte[16384];
            while (true)
            {
                await input.FlushAsync(session.Token);
                int count = await pipe.ReadAsync(buffer, session.Token);
                if (count == 0) return;
                await input.WriteAsync(buffer.AsMemory(0, count), session.Token);
            }
        }

        var requests = ForwardAsync();
        var responses = output.CopyToAsync(pipe, 16384, session.Token);
        var errors = child.StandardError.BaseStream.CopyToAsync(Stream.Null);
        var exited = child.WaitForExitAsync();
        await Task.WhenAny(requests, responses, exited, Task.Delay(Timeout.Infinite, session.Token));
        await session.CancelAsync();
        await CloseAsync(child);
        // Never reconnect the pipe with an old session's writes outstanding.
        try { await Task.WhenAll(requests, responses, errors, exited).WaitAsync(TimeSpan.FromSeconds(2)); }
        catch (OperationCanceledException) { }
        catch (IOException) { } // client closed
        catch (ObjectDisposedException) { } // input closed during stop
    }
}
