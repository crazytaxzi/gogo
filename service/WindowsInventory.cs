using System.ComponentModel;
using System.Diagnostics;
using System.Diagnostics.Eventing.Reader;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Security;
using System.ServiceProcess;
using System.Text.Json;
using Microsoft.Win32.SafeHandles;

namespace Sentionce.Service;

static class WindowsInventory
{
    sealed class ProcessStaleException : Exception { }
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
        if (args.Length < 2 || args[0] != "--inventory") return 2;
        int offset = 0, limit = 0;
        if (args[1] is "process.inspect" or "service.inspect")
        {
            if (args.Length != 3) return 2;
        }
        else if (args[1] == "process.stop")
        {
            if (args.Length != 4) return 2;
        }
        else if (args.Length != 4 ||
            !TryNumber(args[2], out offset) || offset is < 0 or > 1_000_000 ||
            !TryNumber(args[3], out limit) || limit is < 1 or > 100)
            return 2;

        byte[] response;
        try
        {
            switch (args[1])
            {
                case "process.inspect":
                    if (!TryNumber(args[2], out int pid) || pid <= 0 || args[2][0] == '0') return 2;
                    response = InspectProcess(pid);
                    break;
                case "process.stop":
                    if (!TryNumber(args[2], out int stopPid) || stopPid <= 0 || args[2][0] == '0' ||
                        !TryProcessTime(args[3], out DateTime expectedStart)) return 2;
                    response = StopProcess(stopPid, expectedStart);
                    break;
                case "service.inspect":
                    if (args[2].Length is < 1 or > 256 ||
                        !args[2].All(c => char.IsAsciiLetterOrDigit(c) || c is '.' or '-' or '_')) return 2;
                    response = InspectService(args[2]);
                    break;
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
            string error = ex.GetBaseException() switch
            {
                UnauthorizedAccessException or SecurityException or Win32Exception { NativeErrorCode: 5 }
                    => "ACCESS_DENIED",
                ProcessStaleException when args[1] == "process.stop" => "PROCESS_STALE",
                ArgumentException or InvalidOperationException or Win32Exception { NativeErrorCode: 87 or 1168 }
                    when args[1] is "process.inspect" or "process.stop" => "PROCESS_NOT_FOUND",
                Win32Exception { NativeErrorCode: 1060 } when args[1] == "service.inspect" => "SERVICE_NOT_FOUND",
                _ => "INVENTORY_FAILED"
            };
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

    [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    static extern SafeProcessHandle OpenProcess(uint access, [MarshalAs(UnmanagedType.Bool)] bool inherit, int pid);

    [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    static extern uint WaitForSingleObject(SafeProcessHandle handle, uint milliseconds);

    [StructLayout(LayoutKind.Sequential)]
    struct NativeFileTime { public uint Low; public uint High; }

    [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    static extern bool GetProcessTimes(SafeProcessHandle handle, out NativeFileTime created,
        out NativeFileTime exited, out NativeFileTime kernel, out NativeFileTime user);

    [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    static extern bool TerminateProcess(SafeProcessHandle handle, uint exitCode);

    static readonly string ProcessTimeFormat = "yyyy-MM-dd'T'HH:mm:ss.fffffff'Z'";

    static bool TryProcessTime(string value, out DateTime time)
    {
        time = default;
        return value.Length == 28 &&
            DateTime.TryParseExact(value, ProcessTimeFormat, CultureInfo.InvariantCulture,
                DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal, out time) &&
            time.ToString(ProcessTimeFormat, CultureInfo.InvariantCulture) == value;
    }

    static DateTime ProcessStart(SafeProcessHandle handle)
    {
        if (!GetProcessTimes(handle, out var created, out _, out _, out _))
            throw new Win32Exception(Marshal.GetLastWin32Error());
        long value = unchecked((long)(((ulong)created.High << 32) | created.Low));
        return DateTime.FromFileTimeUtc(value);
    }

    static byte[] InspectProcess(int pid)
    {
        // Process.Handle would request full access. Keep a synchronization-only
        // handle across all PID-based reads and reject exit, including PID reuse.
        const uint synchronize = 0x00100000, waitTimeout = 258;
        using var pin = OpenProcess(synchronize, false, pid);
        if (pin.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
        using var process = Process.GetProcessById(pid);
        string name = process.ProcessName;
        DateTime started = process.StartTime.ToUniversalTime();
        long bytes = process.WorkingSet64;
        if (name.Length > 256 || !ValidName(name, isProvider: true) ||
            name.Any(c => c is '<' or '>' or ':' or '"' or '/' or '\\' or '|' or '?' or '*') || bytes < 0)
            throw new InvalidDataException();

        uint state = WaitForSingleObject(pin, 0);
        if (state == uint.MaxValue) throw new Win32Exception(Marshal.GetLastWin32Error());
        if (state != waitTimeout) throw new InvalidOperationException();
        return JsonSerializer.SerializeToUtf8Bytes(new
        {
            pid,
            name,
            startedUtc = started.ToString("yyyy-MM-dd'T'HH:mm:ss.fffffff'Z'", CultureInfo.InvariantCulture),
            workingSetBytes = bytes.ToString(CultureInfo.InvariantCulture)
        });
    }

    static byte[] StopProcess(int pid, DateTime expectedStart)
    {
        const uint terminate = 0x0001, queryLimited = 0x1000, synchronize = 0x00100000;
        const uint waitObject = 0, waitTimeout = 258;
        using var pin = OpenProcess(terminate | queryLimited | synchronize, false, pid);
        if (pin.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());

        uint state = WaitForSingleObject(pin, 0);
        if (state == uint.MaxValue) throw new Win32Exception(Marshal.GetLastWin32Error());
        if (state != waitTimeout) throw new InvalidOperationException();

        DateTime actualStart = ProcessStart(pin);
        if (actualStart != expectedStart) throw new ProcessStaleException();
        if (!TerminateProcess(pin, 1)) throw new Win32Exception(Marshal.GetLastWin32Error());

        state = WaitForSingleObject(pin, 5000);
        if (state == uint.MaxValue) throw new Win32Exception(Marshal.GetLastWin32Error());
        if (state != waitObject) throw new System.TimeoutException();
        return JsonSerializer.SerializeToUtf8Bytes(new
        {
            pid,
            startedUtc = actualStart.ToString(ProcessTimeFormat, CultureInfo.InvariantCulture),
            exited = true
        });
    }

    static byte[] InspectService(string name)
    {
        // The string constructor accepts display names, and OpenService ignores
        // case. Use only an exact key from the local enumeration.
        var services = ServiceController.GetServices();
        try
        {
            var service = Array.Find(services, item => StringComparer.Ordinal.Equals(item.ServiceName, name));
            if (service is null)
            {
                // Enumeration may omit a service for lack of query rights.
                // Probe only for a permission error; the .NET setter caps keys
                // at 80 characters although Windows permits 256.
                if (name.Length <= 80)
                {
                    using var probe = new ServiceController { ServiceName = name };
                    _ = probe.Status;
                }
                return JsonSerializer.SerializeToUtf8Bytes(new { error = "SERVICE_NOT_FOUND" });
            }
            ServiceControllerStatus state = service.Status;
            if (!Enum.IsDefined(state)) throw new InvalidDataException();
            return JsonSerializer.SerializeToUtf8Bytes(new
            {
                name,
                status = state.ToString(),
                canStop = service.CanStop,
                canPauseAndContinue = service.CanPauseAndContinue
            });
        }
        finally
        {
            foreach (var item in services) item.Dispose();
        }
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
