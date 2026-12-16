using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;

namespace Sentionce;

internal sealed partial class Center : Window
{
    const string White="#F4F7FF", Muted="#B1C0D5", Purple="#DE98FF", Mint="#56EECB", Amber="#FFC658";
    readonly Grid root = new();
    readonly StackPanel content = new();
    readonly ScrollViewer scroll = new() { VerticalScrollBarVisibility=ScrollBarVisibility.Auto };
    readonly TextBlock title = Label("",30,White,true), stamp = Label("",13,Muted), notice = Label("",14,Amber);
    readonly string[] sections = ["Overview","Toolbox","Activity","Incidents","Settings"];
    readonly Button[] nav = new Button[5];
    readonly Button refresh;
    readonly Dictionary<string,Button> switches = new();
    readonly ConsoleSession session;
    readonly string machine;
    readonly bool setup;
    readonly TextBlock hostLabel=Label("",17,White,true);
    Profile ProfileNow => current.Settings.Values;
    string LocalName => ProfileNow.LocalName;
    bool LocalLeft => ProfileNow.LocalSide=="left";
    Task pending = Task.CompletedTask;
    Status current = null!;
    int page;
    bool valid, busy;

    static SolidColorBrush Ink(string value) => new((Color)ColorConverter.ConvertFromString(value));
    static LinearGradientBrush Fade(string a,string b) => new(Ink(a).Color,Ink(b).Color,0);
    static TextBlock Label(string value, double size=16, string color=White, bool bold=false) =>
        new() { Text=value, FontSize=size, Foreground=Ink(color), FontWeight=bold ? FontWeights.SemiBold : FontWeights.Normal,
            TextWrapping=TextWrapping.Wrap, VerticalAlignment=VerticalAlignment.Center };
    static TextBox ReadOnlyDocument(TextBlock label,string text)
    {
        var document=new TextBox { Text=text, IsReadOnly=true, TextWrapping=TextWrapping.Wrap,
            MaxHeight=180, VerticalScrollBarVisibility=ScrollBarVisibility.Auto,
            Foreground=Ink(White), Background=Ink("#0A1422"), BorderBrush=Ink("#7189A8"), Padding=new Thickness(6) };
        AutomationProperties.SetLabeledBy(document,label);
        return document;
    }
    static Button ActionButton(string text, Action callback)
    {
        var b=new Button { Content=text, VerticalAlignment=VerticalAlignment.Center };
        b.Click+=(_,_)=>callback();
        return b;
    }
    static StackPanel Stack(params UIElement[] children)
    {
        var box=new StackPanel { VerticalAlignment=VerticalAlignment.Center };
        foreach (var child in children) box.Children.Add(child);
        return box;
    }
    static DockPanel Pair(UIElement left, UIElement right)
    {
        var box=new DockPanel();
        DockPanel.SetDock(right,Dock.Right);
        box.Children.Add(right);
        box.Children.Add(left);
        return box;
    }
    static Border Line(UIElement child) => new() { Child=child, BorderBrush=Ink("#314458"),
        BorderThickness=new Thickness(0,0,0,1), Padding=new Thickness(4,11,4,11) };
    static Grid Columns(double[] widths,params UIElement[] children)
    {
        var grid=new Grid();
        for(int i=0;i<widths.Length;i++)
        {
            grid.ColumnDefinitions.Add(new ColumnDefinition { Width=new GridLength(widths[i],GridUnitType.Star) });
            Grid.SetColumn(children[i],i);
            grid.Children.Add(children[i]);
        }
        return grid;
    }
    static TextBlock Glyph(string symbol, double size, string color)
    {
        var icon=Label(symbol,size,color);
        icon.FontFamily=new FontFamily("Segoe MDL2 Assets");
        icon.Margin=new Thickness(0,0,13,0);
        return icon;
    }
    readonly System.Windows.Threading.DispatcherTimer clock = new() { Interval=TimeSpan.FromSeconds(1) };
    readonly TextBlock age=Label("",14,Muted);
    static string Age(string? iso,DateTimeOffset now)
    {
        if(!DateTimeOffset.TryParse(iso,out var when)) return "No reading";
        var elapsed=now-when;
        if(elapsed.TotalSeconds < -2) return "Check clock";
        if(elapsed.TotalMinutes < 1) return $"{Math.Max(0,(int)elapsed.TotalSeconds)}s ago";
        if(elapsed.TotalHours < 1) return $"{(int)elapsed.TotalMinutes}m ago";
        if(elapsed.TotalDays < 1) return $"{(int)elapsed.TotalHours}h ago";
        return $"{(int)elapsed.TotalDays}d ago";
    }
    void Tick()
    {
        if(!valid) return;
        var now=DateTimeOffset.UtcNow;
        stamp.Text="Snapshot   "+Age(current.UpdatedAt,now);
        age.Text=LocalName+" observation   "+Age(current.Heart.ObservedAt,now)+"     /     "+ProfileNow.PeerName+"   No reading";
    }
    static string DisplayState(string code)=>code switch {
        "AWAITING_OPERATOR"=>"Awaiting operator",
        "OPERATOR_HOLD"=>"On operator hold",
        "ALERT"=>"Alert",
        "HEALTHY"=>"Healthy",
        "RECOVERING"=>"Recovering",
        "SUSPECT"=>"Checking health",
        _=>code
    };
    public Center(ConsoleSession session,string machine,bool setup=false)
    {
        this.session=session;
        this.setup=setup;
        if(setup) page=4;
        clock.Tick+=(_,_)=>Tick();
        Loaded+=(_,_)=>clock.Start();
        Closed+=(_,_)=>clock.Stop();
        this.machine=machine;
        Title="Sentionce MCP  /  Control Center  /  "+machine;
        Width=1260; Height=820; MinWidth=860; MinHeight=580;
        WindowStartupLocation=WindowStartupLocation.CenterScreen;
        FontFamily=new FontFamily("Segoe UI");
        UseLayoutRounding=true;
        Resources.MergedDictionaries.Add(new ResourceDictionary { Source=new Uri("/Sentionce.Twin;component/Theme.xaml",UriKind.Relative) });
        Background=root.Background=Ink("#09111C");
        Content=root;
        root.ColumnDefinitions.Add(new ColumnDefinition { Width=new GridLength(198) });
        root.ColumnDefinitions.Add(new ColumnDefinition());
        var side=new DockPanel { Margin=new Thickness(12,24,12,20) };
        root.Children.Add(new Border { Child=side, Background=Fade("#0B1422","#0E182B"),
            BorderBrush=Ink("#27374B"), BorderThickness=new Thickness(0,0,1,0) });
        var brand=Stack(Label("Sentionce  //",23,Mint,true),Label("MCP Control Center",15,White,true));
        brand.Margin=new Thickness(13,0,0,26);
        DockPanel.SetDock(brand,Dock.Top);
        side.Children.Add(brand);
        var host=Stack(Label("LOCAL MACHINE",12,Muted,true),hostLabel);
        host.Margin=new Thickness(13,0,0,0);
        DockPanel.SetDock(host,Dock.Bottom);
        side.Children.Add(host);
        var menu=new StackPanel();
        side.Children.Add(menu);
        string[] icons=["\uE80F","\uE821","\uE81C","\uE7BA","\uE713"];
        for(int i=0;i<nav.Length;i++)
        {
            int destination=i;
            var b=nav[i]=ActionButton(sections[i],()=>{page=destination; Draw(); scroll.ScrollToTop();});
            var row=Stack(Glyph(icons[i],18,White),Label(sections[i],16,White,true));
            row.Orientation=Orientation.Horizontal;
            AutomationProperties.SetName(b,sections[i]);
            b.Content=row;
            b.Margin=new Thickness(0,2,0,2);
            b.HorizontalContentAlignment=HorizontalAlignment.Left;
            b.Padding=new Thickness(13,12,8,12);
            menu.Children.Add(b);
        }
        var main=new DockPanel { Margin=new Thickness(26,20,26,20) };
        Grid.SetColumn(main,1);
        root.Children.Add(main);
        refresh=ActionButton("_Refresh",RefreshStatus);
        refresh.ToolTip="Read local status again (F5)";
        PreviewKeyDown+=(_,e)=>{ if(e.Key==Key.F5 && refresh.IsEnabled) { RefreshStatus(); e.Handled=true; } };
        AutomationProperties.SetLiveSetting(notice,AutomationLiveSetting.Polite);
        stamp.Margin=new Thickness(8,0,18,0);
        var header=Pair(title,Pair(stamp,refresh));
        var top=Stack(header,notice);
        top.Margin=new Thickness(0,0,0,17);
        DockPanel.SetDock(top,Dock.Top);
        main.Children.Add(top);
        scroll.Content=content;
        main.Children.Add(scroll);
        refresh.IsEnabled=false;
        notice.Text="Opening the local console...";
        Draw();
    }

    internal void RefreshStatus()=>Start(null);
    void Start(object? command)
    {
        if (!busy) pending=Update(command);
    }
    async Task Update(object? command)
    {
        busy=true;
        refresh.IsEnabled=content.IsEnabled=false;
        notice.Foreground=Ink(Muted);
        bool retainDraft=valid && page==4 && checkProfileRevision!=null;
        notice.Text=command==null ? "Reading local status..." : "Recording change...";
        try
        {
            bool configChanged=command is SaveProfile or ImportProfile;
            bool accepted=true;
            string? error=null;
            switch(command)
            {
                case SaveProfile edit:
                    error=await session.Configure("api/config",edit);
                    break;
                case ImportProfile import:
                    error=await session.Configure("api/config/import",import);
                    break;
                case PreviewProfile preview:
                    error=await session.Configure("api/config/preview",preview.Payload,preview.Display);
                    break;
                case ExportProfile export:
                    export.Write(await session.Export());
                    break;
                case not null:
                    accepted=await session.Apply(command);
                    break;
            }
            current=await session.Read();
            valid=true;
            hostLabel.Text=LocalName;
            hostLabel.ToolTip=machine;
            hostLabel.Foreground=Ink(LocalLeft?Purple:Mint);
            Title=ProfileNow.ServerTitle+"  /  Control Center  /  "+LocalName;
            Tick();
            notice.Text=error ?? (configChanged
                ? "Settings saved. Names and layout updated. Restart the MCP connection to use the new defaults."
                : accepted ? "" : "Change declined. Review the refreshed status before trying again.");
            if(retainDraft && (command is null or PreviewProfile or ExportProfile || error!=null)) checkProfileRevision?.Invoke();
            else Draw();
        }
        catch(Exception)
        {
            valid=false;
            stamp.Text="";
            notice.Text=command==null ? "Local status unavailable. Refresh or reopen the console." :
                "Change unconfirmed. Refresh to check the current state.";
            Draw();
        }
        finally
        {
            notice.Foreground=Ink(Amber);
            content.IsEnabled=refresh.IsEnabled=true;
            busy=false;
            System.Windows.Automation.Peers.UIElementAutomationPeer.CreatePeerForElement(notice)?.RaiseAutomationEvent(
                System.Windows.Automation.Peers.AutomationEvents.LiveRegionChanged);
        }
    }
    void Draw()
    {
        for(int i=0;i<nav.Length;i++)
        {
            nav[i].Background=i==page ? Fade("#15435D","#332D62") : Brushes.Transparent;
            nav[i].BorderBrush=i==page ? Ink("#748CE2") : Brushes.Transparent;
        }
        title.Text=setup && page==4 ? "Setup" : sections[page];
        content.Children.Clear();
        switches.Clear();
        checkProfileRevision=null;
        search=null;
        if(!valid) return;
        switch(page)
        {
            case 0: Overview(); break;
            case 1: Toolbox(); break;
            case 2: Activity(100); break;
            case 3: Incidents(); break;
            case 4: PreferencesPage(); break;
        }
    }
    void Add(UIElement element)=>content.Children.Add(element);
    void Heading(string text, Button? link=null)
    {
        var heading=Label(text,21,White,true);
        FrameworkElement line=link==null?heading:Pair(heading,link);
        line.Margin=new Thickness(0,21,0,4);
        Add(line);
    }
    static TextBlock Value(bool? status)=>Label(status switch { true=>"Healthy", false=>"Down", _=>"Unknown" },
        16,status switch { true=>Mint, false=>Amber, _=>Muted },true);
    Border Machine(string name,string accent,string tint,bool left)
    {
        bool local=LocalLeft==left;
        var ram=current.Memory;
        double used=100.0*(ram.TotalBytes-ram.AvailableBytes)/ram.TotalBytes;
        var uptime=TimeSpan.FromSeconds(current.UptimeSeconds);
        var details=Stack(Label(local?"LOCAL":"PEER",12,Muted,true),Label(name,20,accent,true),
            Label(local?$"RAM {used:F0}% used  /  {ram.TotalBytes/1073741824d:F1} GiB":"RAM unknown",15),
            Label(local?$"Uptime {uptime.Days}d {uptime.Hours}h {uptime.Minutes}m":"Uptime unknown",14,Muted));
        var tower=Tower(accent,!left);
        var flex=new DockPanel();
        flex.Children.Add(tower); flex.Children.Add(details);
        return new Border { Background=Fade(tint,"#0D1D2C"), CornerRadius=new CornerRadius(8),
            Margin=left?new Thickness(0,0,6,0):new Thickness(6,0,0,0),
            BorderBrush=Ink(accent), BorderThickness=new Thickness(1,1,1,1),
            Padding=new Thickness(9,14,9,14), Child=flex };
    }
    void Overview()
    {
        var h=current.Heart;
        if (h.IncidentId!=null)
        {
            var controls=new StackPanel { Orientation=Orientation.Horizontal };
            var view=ActionButton("View incident",()=>nav[3].RaiseEvent(new RoutedEventArgs(Button.ClickEvent)));
            controls.Children.Add(view);
            switches["viewIncident"]=view;
            if(!h.Held)
            {
                var take=ActionButton("Take over",()=>Start(new {
                    action="hold",incidentId=h.IncidentId,revision=h.Revision,operationId=Guid.NewGuid().ToString("N")
                }));
                take.Margin=new Thickness(10,0,0,0);
                take.ToolTip="Place this incident on operator hold";
                controls.Children.Add(take);
                switches["takeOver"]=take;
            }
            var warning=Pair(Label(LocalName+"   /   "+DisplayState(h.State),17,Amber,true),controls);
            Add(new Border { Child=warning, Padding=new Thickness(14,10,14,10), Background=Ink("#352710"),
                BorderBrush=Ink(Amber), BorderThickness=new Thickness(4,0,0,0), Margin=new Thickness(0,0,0,14) });
        }
        var left=LocalLeft?LocalName:ProfileNow.PeerName;
        var right=LocalLeft?ProfileNow.PeerName:LocalName;
        Add(Columns([4,2,4],Machine(left,Purple,"#30204A",true),PeerLink(),Machine(right,Mint,"#0A3538",false)));
        Heading("Service health");
        Add(Line(Columns([4,3,3],Label("Last observation",15,Muted),Label(left,17,Purple,true),Label(right,17,Mint,true))));
        void Row(string label, bool? value)=>Add(Line(Columns([4,3,3],Label(label),
            Value(LocalLeft?value:null),Value(LocalLeft?null:value))));
        Row("MCP service",h.Evidence.Service);
        Row("Internet",h.Evidence.Internet);
        Row("Peer reachability",h.Evidence.Peer);
        age.Margin=new Thickness(4,9,0,0);
        age.ToolTip=h.ObservedAt;
        Add(age);
        Heading("Recent activity",ActionButton("View all",()=>nav[2].RaiseEvent(new RoutedEventArgs(Button.ClickEvent))));
        Activity(3);
    }
    void Toolbox()
    {
        int enabled=current.Tools.Count(t=>t.Enabled && !t.Conflict);
        Add(Label($"{enabled} of {current.Tools.Length} tools enabled on {LocalName}",16,Muted));
        foreach(var t in current.Tools)
        {
            var change=ActionButton(t.Enabled?"Disable":"Enable",()=>Start(new {
                action=t.Enabled?"disable":"enable", id=t.Id, expectedRevision=t.Revision, operationId=Guid.NewGuid().ToString("N")
            }));
            change.Width=95;
            change.IsEnabled=!t.Conflict;
            AutomationProperties.SetName(change,change.Content+" "+t.Id);
            switches[t.Id]=change;
            var status=Label(t.Conflict?"Conflict":t.Enabled?"Enabled":"Disabled",15,t.Conflict?Amber:t.Enabled?Mint:Muted,true);
            status.Width=94;
            var details=Stack(Label(t.Title,17,White,true),Label(t.Id,14,Purple),Label(t.Description,14,Muted));
            details.Margin=new Thickness(0,0,15,0);
            Add(Line(Pair(details,Pair(status,change))));
        }
    }
    string filter="";
    TextBox? search;
    int shown;

    void Activity(int limit)
    {
        var list=new StackPanel();
        if(page==2)
        {
            var caption=Label("Filter activity",15,White,true);
            caption.Margin=new Thickness(0,0,16,0);
            var field=search=new TextBox { Text=filter, FontSize=16, Foreground=Ink(White), Background=Ink("#101F31"),
                BorderBrush=Ink("#7189A8"), Padding=new Thickness(10,7,10,7), CaretBrush=Ink(Mint), MaxLength=120 };
            AutomationProperties.SetLabeledBy(field,caption);
            field.GotKeyboardFocus+=(_,_)=>field.BorderBrush=Ink(Mint);
            field.LostKeyboardFocus+=(_,_)=>field.BorderBrush=Ink("#7189A8");
            field.TextChanged+=(_,_)=>{ filter=field.Text; Populate(); };
            var clear=ActionButton("Clear",()=>{field.Clear();field.Focus();});
            clear.Margin=new Thickness(10,0,0,0);
            var bar=new DockPanel { Margin=new Thickness(0,10,0,12) };
            DockPanel.SetDock(clear,Dock.Right);
            bar.Children.Add(caption);
            bar.Children.Add(clear);
            bar.Children.Add(field);
            Add(Label("Tool changes this session and the latest incident on "+LocalName+". Up to 100 events.",15,Muted));
            Add(bar);
        }
        Add(list);
        Populate();

        void Populate()
        {
            list.Children.Clear();
            string query=page==2 ? filter.Trim() : "";
            shown=0;
            foreach(var e in current.Activity.Where(e=>
                $"{e.At} {e.Action} {e.Detail} {DisplayState(e.Detail)} {LocalName} {machine}".Contains(query,StringComparison.OrdinalIgnoreCase)).Take(limit))
            {
                list.Children.Add(Line(Columns([4,3,4],Label(e.At,14,Muted),
                    Stack(Label(LocalName,14,LocalLeft?Purple:Mint,true),Label(e.Action,15,White,true)),
                    Label(DisplayState(e.Detail),15))));
                shown++;
            }
            if(shown==0) list.Children.Add(Line(Label(query.Length==0?"No activity recorded.":"No matching activity.",15,Muted)));
        }
    }
    void Incidents()
    {
        var h=current.Heart;
        Add(Label(LocalName+"   /   "+DisplayState(h.State),20,h.IncidentId==null?Muted:Amber,true));
        Add(Line(Label(h.ObservedAt==null ? "No local observations recorded." : "Last observed at "+h.ObservedAt,15,Muted)));
        if(h.IncidentId==null) { Heading("No active incident"); return; }
        Heading("Active incident");
        Add(Label(h.IncidentId+"   /   Revision "+h.Revision,15,Muted));
        Add(Line(Pair(Label("MCP service"),Value(h.Evidence.Service))));
        Add(Line(Pair(Label("Internet"),Value(h.Evidence.Internet))));
        Add(Line(Pair(Label("Peer reachability"),Value(h.Evidence.Peer))));
        Heading("Operator decision");
        Add(Label(h.Held?"On hold. Release to resume incident tracking.":
            h.Requested?"Assistance requested locally.":"Hold to take over or record a request for assistance.",16));
        Add(Label("Decisions are recorded locally. This console does not contact anyone or start repairs.",15,Muted));
        var actions=new StackPanel { Orientation=Orientation.Horizontal, Margin=new Thickness(0,16,0,0) };
        void Decision(string label,string action)
        {
            var b=ActionButton(label,()=>Start(new {action,incidentId=h.IncidentId,revision=h.Revision,operationId=Guid.NewGuid().ToString("N")}));
            b.Margin=new Thickness(0,0,12,0);
            actions.Children.Add(b);
            switches[action]=b;
        }
        if(h.Held) Decision("Release hold","release");
        else
        {
            Decision("Hold","hold");
            if(!h.Requested) Decision("Request assistance","help");
        }
        Add(actions);
        Heading("Pinned recovery procedure");
        if(h.RecoveryProcedure is PinnedRecovery procedure)
        {
            Add(Label("Procedure digest   "+procedure.Digest,14,Muted));
            var label=Label("Reviewed recovery instructions",15,Mint,true);
            Add(label);
            Add(Line(ReadOnlyDocument(label,procedure.Markdown)));
        }
        else Add(Label("No reviewed procedure is recorded for this incident.",15,Muted));
    }
}
