using System.Diagnostics;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using Microsoft.Win32.SafeHandles;

namespace Sentionce.Service;

// This channel carries only a versioned readiness pulse. The MCP transport
// and service account are never made available through the desktop endpoint.
static class SessionChannel
{
    public const byte Version = 1;
    public const int ChallengeLength = 16;
    // The client needs the Read attributes as well as data and owner access.
    // Do not grant CreateNewInstance through generic write.
    public const PipeAccessRights AgentRights = PipeAccessRights.Read |
        PipeAccessRights.WriteData | PipeAccessRights.Synchronize;

    [DllImport("kernel32.dll")]
    internal static extern uint WTSGetActiveConsoleSessionId();
    [DllImport("kernel32.dll")]
    static extern bool GetNamedPipeClientSessionId(SafePipeHandle pipe, out uint id);
    [DllImport("kernel32.dll")]
    static extern bool GetNamedPipeServerSessionId(SafePipeHandle pipe, out uint id);
    [DllImport("kernel32.dll")]
    static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")]
    static extern IntPtr GetThreadDesktop(uint threadId);
    [DllImport("user32.dll", EntryPoint = "GetUserObjectInformationW", ExactSpelling = true)]
    static extern bool GetUserObjectInformation(IntPtr handle, int index, out int value,
        uint length, out uint needed);

    internal static bool Active(uint id) => id != 0 && id != uint.MaxValue &&
        WTSGetActiveConsoleSessionId() == id;

    static bool HasInput(uint session)
    {
        const int InputDesktop = 6; // UOI_IO
        IntPtr desktop = GetThreadDesktop(GetCurrentThreadId());
        return Active(session) && desktop != IntPtr.Zero &&
            GetUserObjectInformation(desktop, InputDesktop, out int input, sizeof(int), out _) && input != 0;
    }

    internal static NamedPipeServerStream Open(string name, SecurityIdentifier desktop)
    {
        using var identity = WindowsIdentity.GetCurrent();
        var service = identity.User ?? throw new HostFailure("UNSAFE_IDENTITY");
        using var process = Process.GetCurrentProcess();
        if (process.SessionId != 0 || service == desktop)
            throw new HostFailure("INVALID_SESSION_OWNER");
        var acl = new PipeSecurity();
        acl.SetOwner(service);
        acl.SetAccessRuleProtection(true, false);
        acl.AddAccessRule(new(new SecurityIdentifier(WellKnownSidType.NetworkSid, null),
            PipeAccessRights.FullControl, AccessControlType.Deny));
        acl.AddAccessRule(new(service, PipeAccessRights.FullControl, AccessControlType.Allow));
        acl.AddAccessRule(new(desktop, AgentRights, AccessControlType.Allow));
        return NamedPipeServerStreamAcl.Create(name, PipeDirection.InOut, 1,
            PipeTransmissionMode.Byte, PipeOptions.Asynchronous | PipeOptions.FirstPipeInstance,
            512, 512, acl);
    }

    internal static uint Identify(NamedPipeServerStream pipe, SecurityIdentifier intended)
    {
        if (!GetNamedPipeClientSessionId(pipe.SafePipeHandle, out uint session) || !Active(session))
            return 0;
        var expected = new LocalAccount(intended,
            new SecurityIdentifier("S-1-16-8192"), session); // medium integrity, no elevation
        return expected.Accepts(pipe) ? session : 0;
    }

    internal static async Task AgentAsync(string name, SecurityIdentifier service, CancellationToken stop)
    {
        var identity = LocalAccount.Current();
        using var process = Process.GetCurrentProcess();
        uint session = (uint)process.SessionId;
        if (!Environment.UserInteractive || session == 0 || session != identity.Session ||
            identity.Integrity.Value != "S-1-16-8192" ||
            service == identity.Sid) throw new HostFailure("UNSAFE_IDENTITY");
        int retry = 250;
        while (!stop.IsCancellationRequested)
        {
            try
            {
                using var pipe = new NamedPipeClientStream(".", name, AgentRights, PipeOptions.Asynchronous,
                    TokenImpersonationLevel.Identification, HandleInheritability.None);
                await pipe.ConnectAsync(1500, stop);
                if (!GetNamedPipeServerSessionId(pipe.SafePipeHandle, out uint id) || id != 0 ||
                    !service.Equals(pipe.GetAccessControl().GetOwner(typeof(SecurityIdentifier))))
                    throw new UnauthorizedAccessException();
                using (var hello = CancellationTokenSource.CreateLinkedTokenSource(stop))
                {
                    hello.CancelAfter(2000);
                    await pipe.WriteAsync(new byte[] { Version }, hello.Token);
                }
                var pulse = new byte[ChallengeLength + 1];
                while (!stop.IsCancellationRequested)
                {
                    using var deadline = CancellationTokenSource.CreateLinkedTokenSource(stop);
                    deadline.CancelAfter(4500);
                    await pipe.ReadExactlyAsync(pulse.AsMemory(0, ChallengeLength), deadline.Token);
                    pulse[^1] = HasInput(session) ? (byte)1 : (byte)0;
                    await pipe.WriteAsync(pulse, deadline.Token);
                    retry = 250;
                }
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or
                TimeoutException or OperationCanceledException) { }
            if (stop.IsCancellationRequested) break;
            await Task.Delay(retry, stop);
            retry = Math.Min(retry * 2, 4000);
        }
    }
}
