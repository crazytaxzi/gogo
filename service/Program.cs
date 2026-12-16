using System.ServiceProcess;
using System.Text.RegularExpressions;

namespace Sentionce.Service;

sealed class HostFailure(string reason) : Exception(reason);

sealed record Settings(string Machine, string State, string Pipe, bool Compact, bool Foreground)
{
    public static Settings Parse(string[] args)
    {
        string? machine = null, state = null, pipe = null;
        bool compact = false, foreground = false;
        for (int i = 0; i < args.Length; i++)
        {
            switch (args[i])
            {
                case "--machine" when machine == null && i + 1 < args.Length: machine = args[++i]; break;
                case "--state" when state == null && i + 1 < args.Length: state = args[++i]; break;
                case "--pipe" when pipe == null && i + 1 < args.Length: pipe = args[++i]; break;
                case "--compact" when !compact: compact = true; break;
                case "--foreground" when !foreground: foreground = true; break;
                default: throw new HostFailure("INVALID_CONFIG");
            }
        }
        if (machine is not ("GamePC" or "StreamingPC") || pipe == null ||
            !Regex.IsMatch(pipe, @"\A[A-Za-z0-9_-]{1,100}\z") ||
            state == null || !Regex.IsMatch(state, @"\A[A-Za-z]:[\\/]") ||
            !Directory.Exists(state))
            throw new HostFailure("INVALID_CONFIG");
        return new(machine, Path.GetFullPath(state), pipe, compact, foreground);
    }
}

sealed class TwinService : ServiceBase
{
    readonly Settings settings;
    Broker? host;

    public TwinService(Settings settings)
    {
        this.settings = settings;
        ServiceName = "SentionceTwinR6";
        AutoLog = false;
        CanShutdown = CanStop = true;
    }

    protected override void OnStart(string[] args)
    {
        if (args.Length != 0) throw new HostFailure("INVALID_CONFIG");
        host = Broker.StartAsync(settings).GetAwaiter().GetResult();
        _ = ObserveAsync(host);
    }

    const int ServiceFailure = 1064; // ERROR_EXCEPTION_IN_SERVICE
    async Task ObserveAsync(Broker running)
    {
        try { await running.Completion.ConfigureAwait(false); }
        catch (Exception)
        {
            ExitCode = ServiceFailure;
            // OnStop may already own disposal during a concurrent SCM stop.
            if (!ReferenceEquals(Volatile.Read(ref host), running)) return;
            try { Stop(); }
            catch (Exception) { OnStop(); }
        }
    }

    protected override void OnStop()
    {
        // Dispose waits at most seven seconds and may observe the same broker
        // fault as ObserveAsync. Report it through SCM, never throw it back.
        try { Interlocked.Exchange(ref host, null)?.Dispose(); }
        catch (System.TimeoutException) { ExitCode = 1053; } // ERROR_SERVICE_REQUEST_TIMEOUT
        catch (Exception) { ExitCode = ServiceFailure; }
    }

    protected override void OnShutdown() => OnStop();

    public static async Task<int> Main(string[] args)
    {
        try
        {
            var settings = Settings.Parse(args);
            if (!settings.Foreground)
            {
                using var service = new TwinService(settings);
                ServiceBase.Run(service);
                return service.ExitCode;
            }

            using var host = await Broker.StartAsync(settings);
            Console.WriteLine($"READY {settings.Pipe}");
            var eof = Task.Run(() => Console.OpenStandardInput().CopyToAsync(Stream.Null));
            await await Task.WhenAny(eof, host.Completion);
            return 0;
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine(ex is HostFailure ? ex.Message : "HOST_FAILED");
            return 1;
        }
    }
}
