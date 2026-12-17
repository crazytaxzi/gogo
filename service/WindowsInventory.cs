using System.ComponentModel;
using System.Diagnostics;
using System.Diagnostics.Eventing.Reader;
using System.Globalization;
using System.Security;
using System.ServiceProcess;
using System.Text.Json;

namespace Sentionce.Service;

static class WindowsInventory
{
    static bool TryNumber(string value, out int number)
    {
        // TryParse alone accepts trailing NULs.
        number = 0;
        return !string.IsNullOrEmpty(value) && value.All(char.IsAsciiDigit) &&
            int.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out number);
    }

    static bool ValidName(string name, bool isProvider = false)
    {
        bool visible = false;
        for (int i = 0; i < name.Length; i++)
        {
            char c = name[i];
            if (isProvider ? char.IsControl(c) : c is < ' ' or '/' or '\\') return false;
            if (char.IsSurrogate(c))
            {
                if (!char.IsSurrogatePair(name, i)) return false;
                i++;
            }
            if (!char.IsWhiteSpace(c) && c != '\uFEFF') visible = true;
        }
        return visible;
    }

    public static int Run(string[] args)
    {
        if (args.Length != 4 || args[0] != "--inventory" ||
            !TryNumber(args[2], out int offset) || offset is < 0 or > 1_000_000 ||
            !TryNumber(args[3], out int limit) || limit is < 1 or > 100)
            return 2;

        byte[] response;
        try
        {
            switch (args[1])
            {
                case "drive.list":
                    // Only inspect drive type. Even a readiness check can touch the media.
                    var drives = Snapshot(DriveInfo.GetDrives(), d => new { root = d.Name, type = d.DriveType })
                        .Where(d => d.type is DriveType.Fixed or DriveType.Removable or DriveType.CDRom or DriveType.Ram)
                        .OrderBy(d => d.root, StringComparer.Ordinal)
                        .Select(d => new { d.root, type = d.type.ToString() });
                    response = Page(drives, offset, limit);
                    break;
                case "process.list":
                    var processes = Snapshot(Process.GetProcesses(), p => new { pid = p.Id, name = p.ProcessName })
                        .Where(p => ValidName(p.name))
                        .OrderBy(p => p.pid);
                    response = Page(processes, offset, limit);
                    break;
                case "service.list":
                    var services = Snapshot(ServiceController.GetServices(),
                            s => new { name = s.ServiceName, status = s.Status.ToString() })
                        .Where(s => ValidName(s.name))
                        .OrderBy(s => s.name, StringComparer.Ordinal);
                    response = Page(services, offset, limit);
                    break;
                case "event.system":
                    response = EventPage("System", offset, limit);
                    break;
                case "event.application":
                    response = EventPage("Application", offset, limit);
                    break;
                default:
                    return 2;
            }
        }
        catch (Exception ex)
        {
            string error = ex.GetBaseException() is UnauthorizedAccessException or SecurityException
                or Win32Exception { NativeErrorCode: 5 } ? "ACCESS_DENIED" : "INVENTORY_FAILED";
            response = JsonSerializer.SerializeToUtf8Bytes(new { error });
        }

        try
        {
            using var output = Console.OpenStandardOutput();
            output.Write(response);
            return 0;
        }
        catch (IOException) { return 1; }
    }

    static byte[] EventPage(string log, int offset, int limit)
    {
        const int window = 1000;
        var items = new List<object>(limit);
        bool more = false;
        if (offset >= window) return JsonSerializer.SerializeToUtf8Bytes(new { items, more });

        var query = new EventLogQuery(log, PathType.LogName) { ReverseDirection = true };
        using var reader = new EventLogReader(query);
        int end = Math.Min(window, offset + limit + 1);
        long? previous = null;
        for (int index = 0; index < end; index++)
        {
            // Skip without rendering metadata. A seek past the oldest record can
            // clamp to that record, which would incorrectly repeat it on an empty page.
            using var entry = reader.ReadEvent();
            if (entry is null) break;
            if (index < offset) continue;
            if (items.Count == limit)
            {
                more = true;
                break;
            }

            int eventId = entry.Id;
            string? provider = entry.ProviderName;
            if (entry.RecordId is not long id || id <= 0 || (previous.HasValue && id >= previous.Value) ||
                eventId is < 0 or > ushort.MaxValue || entry.TimeCreated is not DateTime time ||
                provider is null || provider.Length > 256 || !ValidName(provider, isProvider: true))
                throw new InvalidDataException();

            previous = id;
            items.Add(new
            {
                recordId = id.ToString(CultureInfo.InvariantCulture),
                eventId,
                level = entry.Level,
                timeUtc = time.ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture),
                provider
            });
        }
        return JsonSerializer.SerializeToUtf8Bytes(new { items, more });
    }

    static List<TRow> Snapshot<T, TRow>(T[] sources, Func<T, TRow> read)
    {
        var rows = new List<TRow>(sources.Length);
        try
        {
            foreach (var source in sources)
            {
                try { rows.Add(read(source)); }
                catch (Exception ex) when (ex is Win32Exception or InvalidOperationException or
                    IOException or UnauthorizedAccessException or SecurityException)
                {
                    // An individual entry may disappear or be inaccessible during enumeration.
                }
            }
        }
        finally
        {
            foreach (var source in sources)
                if (source is IDisposable resource) resource.Dispose();
        }
        return rows;
    }

    static byte[] Page<T>(IEnumerable<T> rows, int offset, int limit)
    {
        var page = rows.Skip(offset).Take(limit + 1).ToArray();
        return JsonSerializer.SerializeToUtf8Bytes(new { items = page.Take(limit), more = page.Length > limit });
    }
}
