using System;
using System.IO;
using System.Windows;

namespace Sentionce;

internal static class Program
{
    [STAThread]
    public static int Main(string[] args)
    {
        if (!ConsoleSession.HasRuntime()) return 2;
#if TWIN_QA
        if (args is ["--self-test"]) return Center.RunSmoke();
#endif
        bool setup = args is ["--setup", ..];
        if (setup) args = args[1..];
        string? writeWitness = null;
        if (args is ["--machine", _, "--state", _, "--write-witness", var witness] &&
            Path.IsPathFullyQualified(witness))
        {
            writeWitness = witness;
            args = args[..4];
        }
        if (args is not ["--machine", _, "--state", _] ||
            !System.Text.RegularExpressions.Regex.IsMatch(args[1], @"\A(?!(?i:host|remote)\z)[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}\z") ||
            !Path.IsPathFullyQualified(args[3])) return 2;

        var machine = args[1];
        var app = new Application { ShutdownMode = ShutdownMode.OnMainWindowClose };
        using var session = new ConsoleSession(machine, args[3], writeWitness);
        app.Startup += async (_,_) =>
        {
            try
            {
                var window = new Center(session, machine, setup);
                window.Show();
                await session.Connect();
                window.RefreshStatus();
            }
            catch (Exception)
            {
                if (!app.Dispatcher.HasShutdownStarted)
                    MessageBox.Show("The local console could not start. Check the runtime and machine ID. Use short local paths for the state directory and the write witness, in separate locations.",
                        "Sentionce MCP", MessageBoxButton.OK, MessageBoxImage.Error);
                app.Shutdown(1);
            }
        };
        return app.Run();
    }
}
