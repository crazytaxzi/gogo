using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Threading.Tasks;

namespace Sentionce;

internal record Tool(string Id, string Title, string Description, bool Enabled, string Revision, bool Conflict);
internal record Entry(string At, string Action, string Detail);
internal record Evidence(bool? Service, bool? Internet, bool? Peer);
internal record PinnedRecovery(string Markdown, string Digest);
internal record Heart(string Machine, string State, string? IncidentId, long Revision, bool Held,
    bool Requested, string? ObservedAt, Evidence Evidence, PinnedRecovery? RecoveryProcedure);
internal record Memory(long TotalBytes, long AvailableBytes);
internal record ProviderReferences(string Tunnel, string Oauth);
internal record RecoveryProcedure(string[] Steps);
internal record Profile(int Version, string LocalName, string PeerName, string PeerId, string ServerTitle,
    string LocalSide, bool Compact, int SearchLimit, string Endpoint,
    ProviderReferences ProviderRefs, RecoveryProcedure Recovery);
internal record Preferences(long Revision, Profile Values, Profile? Previous, string[] Notices,
    System.Collections.Generic.Dictionary<string, string> Documents);
internal record SaveProfile(long Revision, Profile Values, bool ReviewRecovery = false);
internal record ImportProfile(long Revision, JsonElement Document, bool ReviewRecovery = false);
internal record PreviewProfile(object Payload, Action<Preferences> Display);
internal record ExportProfile(Action<JsonElement> Write);
internal record Status(string Machine, string UpdatedAt, Heart Heart, Tool[] Tools, Entry[] Activity,
    Memory Memory, double UptimeSeconds, Preferences Settings);

internal sealed class ConsoleSession(string machine, string state, string? writeWitness = null) : IDisposable
{
    private Process? child;
    private readonly HttpClient client = new(new HttpClientHandler {
        UseProxy = false, AllowAutoRedirect = false, UseCookies = false
    }) { Timeout = TimeSpan.FromSeconds(12) };

    // Check the same payload list MSBuild copied before creating any windows or state.
    internal static bool HasRuntime()
    {
        var files = typeof(ConsoleSession).Assembly.GetCustomAttributes<AssemblyMetadataAttribute>()
            .Single(item => item.Key == "TwinDependencies").Value!;
        return files.Split('|').All(file => File.Exists(Path.Combine(AppContext.BaseDirectory, file)));
    }

    internal static ProcessStartInfo StartInfo(string script, params string[] args)
    {
        var node = Path.Combine(AppContext.BaseDirectory, "runtime", "node.exe");
        var start = new ProcessStartInfo(node) {
            WorkingDirectory = AppContext.BaseDirectory,
            UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardOutput = true, RedirectStandardError = true
        };
        start.Environment.Remove("NODE_OPTIONS");
        start.Environment.Remove("NODE_PATH");
        start.ArgumentList.Add(Path.Combine(AppContext.BaseDirectory, script));
        foreach (var arg in args) start.ArgumentList.Add(arg);
        return start;
    }

    internal async Task Connect()
    {
        var start = StartInfo("src/console.mjs", "--machine", machine, "--state", state, "--parent-pipe");
        if (writeWitness != null)
        {
            start.ArgumentList.Add("--write-witness");
            start.ArgumentList.Add(writeWitness);
        }
        start.RedirectStandardInput = true;
        child = Process.Start(start)
            ?? throw new IOException();
        child.BeginErrorReadLine();
        var line = await child.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(12));
        var match = Regex.Match(line ?? "", @"\Ahttp://127\.0\.0\.1:([1-9][0-9]{0,4})/#token=([A-Za-z0-9_-]{43})\z");
        if (!match.Success || !ushort.TryParse(match.Groups[1].Value, out var port)) throw new IOException();
        var origin = "http://127.0.0.1:" + port;
        client.BaseAddress = new Uri(origin);
        client.DefaultRequestHeaders.Add("Origin", origin);
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", match.Groups[2].Value);
    }

    internal async Task<Status> Read()
    {
        if (child is not {HasExited: false}) throw new IOException();
        using var response = await client.PostAsJsonAsync("api/status", new {});
        response.EnsureSuccessStatusCode();
        var status = await response.Content.ReadFromJsonAsync<Status>();
        if (status == null || status.Machine != machine || status.Heart.Machine != machine)
            throw new InvalidDataException();
        using var config = await client.GetAsync("api/config");
        config.EnsureSuccessStatusCode();
        return status with {
            Settings = await config.Content.ReadFromJsonAsync<Preferences>() ?? throw new InvalidDataException()
        };
    }

    internal async Task<string?> Configure(string route, object payload, Action<Preferences>? display = null)
    {
        if (child is not {HasExited: false}) throw new IOException();
        using var response = await client.PostAsJsonAsync(route, payload);
        if (!response.IsSuccessStatusCode)
        {
            var result = await response.Content.ReadFromJsonAsync<JsonElement>();
            return result.GetProperty("error").GetString() switch {
                "STALE_REVISION" => "Settings changed elsewhere. Cancel edits to load the latest saved values.",
                "REVIEW_REQUIRED" => "Review the proposed recovery procedure and confirm your review before saving.",
                "INVALID_INPUT" => "Check names, peer ID, endpoint, references, recovery steps and portable file format.",
                "NO_LAST_GOOD" => "There is no previous configuration to load.",
                "BODY_TOO_LARGE" => "The configuration exceeds the maximum request size.",
                _ => throw new IOException()
            };
        }
        if (display != null)
            display(await response.Content.ReadFromJsonAsync<Preferences>() ?? throw new InvalidDataException());
        return null;
    }

    internal async Task<JsonElement> Export()
    {
        if (child is not {HasExited: false}) throw new IOException();
        return await client.GetFromJsonAsync<JsonElement>("api/config/export");
    }

    internal async Task<bool> Apply(object payload)
    {
        if (child is not {HasExited: false}) throw new IOException();
        using var response = await client.PostAsJsonAsync("api/action", payload);
        if (response.StatusCode == System.Net.HttpStatusCode.Conflict) return false;
        response.EnsureSuccessStatusCode();
        var result = await response.Content.ReadFromJsonAsync<JsonElement>();
        return result.GetProperty("ok").GetBoolean();
    }

    public void Dispose()
    {
        client.Dispose();
        if (child == null) return;
        try
        {
            if (!child.HasExited)
            {
                try { child.StandardInput.Close(); }
                catch (IOException) { }
                if (!child.WaitForExit(3000)) child.Kill();
            }
            child.WaitForExit();
        }
        catch (InvalidOperationException) when (child.HasExited) { }
        finally { child.Dispose(); }
    }
}
