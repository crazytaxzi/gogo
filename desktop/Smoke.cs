using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Media.Imaging;

namespace Sentionce;

internal sealed partial class Center
{
    internal static int RunSmoke()
    {
        if (!File.Exists(Path.Combine(AppContext.BaseDirectory, "desktop/incident-fixture.mjs"))) return 2;
        var scratch = Path.GetFullPath(Path.Combine("refuse", "wpf", Guid.NewGuid().ToString("N")));
        Directory.CreateDirectory(scratch);
        var app = new Application { ShutdownMode = ShutdownMode.OnExplicitShutdown };
        using var session = new ConsoleSession("Atlas-7", Path.Combine(scratch, "state"));
        app.Startup += async (_,_) =>
        {
            try
            {
                var window = new Center(session, "Atlas-7");
                await session.Connect();
                window.RefreshStatus();
                await window.Smoke(scratch);
                File.WriteAllText(Path.Combine(scratch, "PASS.txt"),
                    "Status, unknown evidence, navigation, disable, enable, filtered activity, overview takeover, settings preview, cancel, conflict, Unicode rename and restore, incident controls, offscreen renders.");
                app.Shutdown(0);
            }
            catch (Exception error)
            {
                File.WriteAllText(Path.Combine(scratch, "FAIL.txt"),
                    error.GetType().Name + Environment.NewLine + error.StackTrace);
                app.Shutdown(1);
            }
        };
        return app.Run();
    }

    // Invoked only with an isolated, newly created console state. Never show the window.
    internal async Task Smoke(string scratch)
    {
        static void Require(bool value, string step)
        {
            if (!value) throw new InvalidOperationException(step);
        }
        static IEnumerable<DependencyObject> Descendants(DependencyObject item)=>
            LogicalTreeHelper.GetChildren(item).OfType<DependencyObject>()
                .SelectMany(child=>new[]{child}.Concat(Descendants(child)));
        TextBox Field(string caption)=>Descendants(content).OfType<TextBox>()
            .Single(input=>AutomationProperties.GetLabeledBy(input) is TextBlock label && label.Text==caption);
        CheckBox Choice(string caption)=>Descendants(content).OfType<CheckBox>()
            .Single(input=>Equals(input.Content,caption));
        async Task Press(Button button)
        {
            Require(button.IsEnabled, "Control disabled");
            button.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
            await pending;
            Require(valid, "Failed request");
        }
        void Capture(string name)
        {
            var size = new Size(1240, 780);
            root.Measure(size);
            root.Arrange(new Rect(size));
            root.UpdateLayout();
            var image = new RenderTargetBitmap(1240,780,96,96,PixelFormats.Pbgra32);
            image.Render(root);
            var encoder = new PngBitmapEncoder();
            encoder.Frames.Add(BitmapFrame.Create(image));
            using var file = File.Create(Path.Combine(scratch, name + ".png"));
            encoder.Save(file);
        }
        await pending;
        await Press(refresh);
        Require(current.Machine == "Atlas-7" && current.Memory.TotalBytes > 0 &&
            current.Heart.Evidence.Service == null && current.Tools.Length > 0, "Initial status");
        var now=DateTimeOffset.UtcNow;
        Require(Age(null,now)=="No reading" && Age(now.AddHours(-3).ToString("O"),now)=="3h ago" &&
            Age(now.AddHours(1).ToString("O"),now)=="Check clock","Reading age");
        Capture("Overview");
        await Press(switches["openTools"]);
        Require(page == 1, "Navigation");
        var before = current.Tools.Single(t => t.Id == "file.hash");
        Require(before.Enabled, "Fresh catalog");
        await Press(switches[before.Id]);
        Require(!current.Tools.Single(t => t.Id == before.Id).Enabled &&
            current.Activity.Any(a=>a.Action=="Disabled" && a.Detail==before.Id), "Disable");
        Capture("Toolbox");
        await Press(switches[before.Id]);
        Require(current.Tools.Single(t => t.Id == before.Id).Enabled &&
            current.Activity.Any(a=>a.Action=="Enabled" && a.Detail==before.Id), "Enable");
        await Press(nav[2]);
        Require(page == 2, "Activity");
        Require(shown==2,"Expected two tool changes");
        search!.Text="diSAbled";
        Require(shown==1,"Case-insensitive activity filter");
        search.Text="no-such-tool";
        Require(shown==0,"No matching activity");
        search.Text="file.hash";
        await Press(refresh);
        Require(shown==2 && search!.Text=="file.hash","Filter after refresh");
        Capture("Activity");
        await Press(nav[3]);
        Require(page == 3 && current.Heart.IncidentId == null, "No incident");
        var fixtureStart = ConsoleSession.StartInfo("desktop/incident-fixture.mjs", Path.GetFileName(scratch));
        fixtureStart.WorkingDirectory = Environment.CurrentDirectory;
        using var fixture = System.Diagnostics.Process.Start(fixtureStart)!;
        await fixture.WaitForExitAsync();
        Require(fixture.ExitCode==0,"Fixture");
        await Press(refresh);
        Require(current.Heart.State=="AWAITING_OPERATOR", "Incident");
        await Press(nav[0]);
        Capture("Alert");
        await Press(switches["takeOver"]);
        Require(current.Heart.Held && !switches.ContainsKey("takeOver"),"Overview takeover");
        await Press(switches["viewIncident"]);
        Require(page==3,"View incident");
        await Press(switches["release"]);
        Capture("Incident");
        await Press(switches["hold"]);
        Require(current.Heart.Held, "Hold");
        await Press(nav[4]);
        localField!.Text="北のスタジオ";
        rightField!.IsChecked=true;
        await Press(switches["previewSettings"]);
        Require(profilePreview!.Text=="Atlas-7","Preview title visible");
        Require(LocalLeft && LocalName=="Atlas-7","Preview isolated from active profile");
        await Press(switches["cancelSettings"]);
        Require(localField!.Text=="Atlas-7" && rightField!.IsChecked==false,"Cancel draft");
        localField.Text="Draft";
        var saved=current.Settings;
        Require(await session.Save(new SaveProfile(saved.Revision,saved.Values with {ServerTitle="連携 MCP"}))==null,
            "Concurrent profile writer");
        await Press(refresh);
        Require(localField.Text=="Draft" && !switches["saveSettings"].IsEnabled,"Stale draft preserved");
        await Press(switches["cancelSettings"]);
        Require(localField!.Text=="Atlas-7" && Title.StartsWith("連携 MCP",StringComparison.Ordinal),"Reload latest");
        localField.Text="北のスタジオ";
        rightField!.IsChecked=true;
        Field("Peer display name").Text="Estación";
        Field("MCP server title").Text="設備 MCP";
        Field("Expected peer ID (optional)").Text="Ridge_75";
        Field("Default search results (1–50)").Text="7";
        Choice("Use the compact MCP interface by default").IsChecked=true;
        await Press(switches["previewSettings"]);
        Require(profilePreview!.Text=="設備 MCP" && ProfileNow.ServerTitle=="連携 MCP","Protocol draft preview");
        await Press(switches["saveSettings"]);
        Require(!LocalLeft && LocalName=="北のスタジオ" && current.Machine=="Atlas-7" &&
            current.Heart.Held && hostLabel.Text==LocalName,"Rename while held");
        Require(ProfileNow.PeerName=="Estación" && ProfileNow.PeerId=="Ridge_75" &&
            ProfileNow.ServerTitle=="設備 MCP" && ProfileNow.Compact && ProfileNow.SearchLimit==7 &&
            notice.Text.Contains("Restart the MCP connection",StringComparison.Ordinal),"Protocol defaults saved from editor");
        Capture("Settings");
        Require(((FrameworkElement)rightField!.Template.FindName("Mark",rightField)).Visibility==Visibility.Visible,
            "Checked state visible");
        rightField.IsChecked=false;
        Require(((FrameworkElement)rightField.Template.FindName("Mark",rightField)).Visibility==Visibility.Collapsed,
            "Unchecked state clear");
        await Press(switches["restoreSettings"]);
        await Press(switches["saveSettings"]);
        Require(LocalLeft && LocalName=="Atlas-7" && current.Heart.Held && ProfileNow==(saved.Values with {ServerTitle="連携 MCP"}),"Restore profile");
        await Press(nav[3]);
        await Press(switches["release"]);
        Require(!current.Heart.Held, "Release");
        await Press(switches["help"]);
        Require(current.Heart.Requested, "Help");
    }
}
