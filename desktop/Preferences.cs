using System;
using System.IO;
using System.Linq;
using System.Text.Json;
using System.Windows;
using Microsoft.Win32;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Markup;

namespace Sentionce;

internal sealed partial class Center
{
    TextBox? localField;
    CheckBox? rightField;
    TextBlock? profilePreview;
    Action<JsonElement>? importConfiguration;

    static JsonElement ReadPortableFile(string path)
    {
        const int maxBytes=64*1024;
        using var stream=File.OpenRead(path);
        byte[] buffer=new byte[maxBytes+1];
        int count=stream.ReadAtLeast(buffer,buffer.Length,false);
        if(count>maxBytes) throw new IOException();
        var bytes=buffer.AsMemory(0,count);
        if(bytes.Span.StartsWith(new byte[]{0xEF,0xBB,0xBF})) bytes=bytes[3..];
        using var document=JsonDocument.Parse(bytes);
        return document.RootElement.Clone();
    }
    Action? checkProfileRevision;

    static readonly ControlTemplate PreferenceChoiceTemplate=(ControlTemplate)XamlReader.Parse("""
        <ControlTemplate xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
                         xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
                         TargetType="{x:Type CheckBox}">
          <Border x:Name="FocusFrame" BorderThickness="2" BorderBrush="Transparent"
                  Background="Transparent" Padding="3">
            <DockPanel>
              <Border DockPanel.Dock="Left" Width="20" Height="20" VerticalAlignment="Center"
                      Margin="0,0,10,0" BorderThickness="2"
                      Background="{DynamicResource {x:Static SystemColors.WindowBrushKey}}"
                      BorderBrush="{DynamicResource {x:Static SystemColors.WindowTextBrushKey}}">
                <Path x:Name="Mark" Data="M 3,8 L 7,12 L 13,4" StrokeThickness="2.5"
                      Stroke="{DynamicResource {x:Static SystemColors.WindowTextBrushKey}}"
                      Visibility="Collapsed"/>
              </Border>
              <TextBlock Text="{TemplateBinding Content}" TextWrapping="Wrap"
                         VerticalAlignment="Center"/>
            </DockPanel>
          </Border>
          <ControlTemplate.Triggers>
            <Trigger Property="IsChecked" Value="True">
              <Setter TargetName="Mark" Property="Visibility" Value="Visible"/>
            </Trigger>
            <Trigger Property="IsKeyboardFocused" Value="True">
              <Setter TargetName="FocusFrame" Property="BorderBrush"
                      Value="{DynamicResource {x:Static SystemColors.HighlightBrushKey}}"/>
            </Trigger>
          </ControlTemplate.Triggers>
        </ControlTemplate>
        """);

    void PreferencesPage()
    {
        TextBox Field(string caption, string value, int maxLength=64, bool multiline=false)
        {
            var label=Label(caption);
            var input=new TextBox { Text=value, MaxLength=maxLength, AcceptsReturn=multiline,
                MinLines=multiline?4:1, MaxLines=multiline?8:1,
                VerticalScrollBarVisibility=multiline?ScrollBarVisibility.Auto:ScrollBarVisibility.Hidden,
                FontSize=16, Padding=new Thickness(9,5,9,5),
                Foreground=Ink(White), Background=Ink("#0A1422"), BorderBrush=Ink("#7189A8"),
                CaretBrush=Ink(Mint), IsUndoEnabled=true };
            AutomationProperties.SetLabeledBy(input,label);
            input.GotKeyboardFocus+=(_,_)=>input.BorderBrush=Ink(Mint);
            input.LostKeyboardFocus+=(_,_)=>input.BorderBrush=Ink("#7189A8");
            Add(Line(Columns([4,6],label,input)));
            return input;
        }
        CheckBox Choice(string caption,bool enabled,bool add=true)
        {
            var box=new CheckBox { Content=caption, IsChecked=enabled, Foreground=Ink(White),
                FontSize=16, Template=PreferenceChoiceTemplate };
            if(add) Add(Line(box));
            return box;
        }
        var saved=current.Settings;
        var profile=saved.Values;
        if(setup) Add(Label("Review the local configuration before starting the MCP connection.",16,Muted));
        Add(Label("Local routing ID   "+machine,16,Mint,true));
        Add(Label("Display names and placement leave existing work assigned to this installation.",15,Muted));
        var local=localField=Field("Local display name",profile.LocalName);
        var peer=Field("Peer display name",profile.PeerName);
        var right=rightField=Choice("Show this machine on the right in mint",!LocalLeft);
        Heading("New connections");
        Add(Label("Names and layout update on save. Restart the MCP connection to use the new defaults. The expected peer ID checks identity on an authenticated connection. Pairing is separate.",15,Muted));
        var peerId=Field("Expected peer ID (optional)",profile.PeerId);
        var titleField=Field("MCP server title",profile.ServerTitle);
        var limit=Field("Default search results (1–50)",profile.SearchLimit.ToString());
        var compact=Choice("Use the compact MCP interface by default",profile.Compact);
        var endpoint=Field("MCP endpoint (optional)",profile.Endpoint,2048);
        Add(Label("Use an HTTPS address. Leave it blank for local-only operation.",15,Muted));
        Heading("Provider references");
        Add(Label("Enter the names of local secure references. The service resolves references in its own context.",15,Muted));
        var tunnel=Field("Tunnel reference (optional)",profile.ProviderRefs.Tunnel,80);
        var oauth=Field("OAuth reference (optional)",profile.ProviderRefs.Oauth,80);
        Heading("Recovery procedure");
        Add(Label("Enter one step ID per line in the order they should appear. Open incidents keep their reviewed procedure.",15,Muted));
        Add(Label(string.Join("  /  ", new[]{"inspect-status","verify-local-service","verify-provider-route","verify-peer","confirm-recovery"}),14,Muted));
        var steps=Field("Recovery step IDs",string.Join(Environment.NewLine,profile.Recovery.Steps),512,true);
        var review=Choice("I reviewed the proposed recovery procedure",false,add:false);
        review.IsEnabled=false;
        JsonElement? importedDocument=null;
        foreach(var item in saved.Notices) Add(Label(item,15,Muted));
        var message=Label("",15,Amber);
        AutomationProperties.SetLiveSetting(message,AutomationLiveSetting.Polite);
        void Report(string text)
        {
            message.Text=text;
            System.Windows.Automation.Peers.UIElementAutomationPeer.CreatePeerForElement(message)?.RaiseAutomationEvent(System.Windows.Automation.Peers.AutomationEvents.LiveRegionChanged);
        }
        var heading=Label("",20,White,true);
        var leftName=Label("",16,Purple,true);
        var rightName=Label("",16,Mint,true);
        var details=Label("",15,Muted);
        var documents=new StackPanel();
        var preview=Stack(heading,Columns([1,1],leftName,rightName),details,documents,Line(review));
        preview.Visibility=Visibility.Collapsed;
        profilePreview=heading;

        void Preview()
        {
            heading.Text=string.IsNullOrWhiteSpace(titleField.Text)?"Server title required":titleField.Text.Trim();
            leftName.Text="Left: "+(right.IsChecked==true?peer.Text:local.Text);
            rightName.Text="Right: "+(right.IsChecked==true?local.Text:peer.Text);
            string expected=peerId.Text.Trim();
            details.Text=(compact.IsChecked==true?"Compact":"Standard")+" MCP interface / "+
                limit.Text+" default search results / Expected peer ID "+(expected.Length==0?"unset":expected);
        }
        void InvalidatePreview()
        {
            importedDocument=null;
            documents.Children.Clear();
            review.IsChecked=false;
            review.IsEnabled=false;
            Preview();
        }
        foreach(var field in new[]{local,peer,peerId,titleField,limit,endpoint,tunnel,oauth,steps})
            field.TextChanged+=(_,_)=>InvalidatePreview();
        foreach(var choice in new[]{right,compact})
        {
            choice.Checked+=(_,_)=>InvalidatePreview();
            choice.Unchecked+=(_,_)=>InvalidatePreview();
        }

        void Load(Profile values)
        {
            local.Text=values.LocalName;
            peer.Text=values.PeerName;
            peerId.Text=values.PeerId;
            titleField.Text=values.ServerTitle;
            right.IsChecked=values.LocalSide=="right";
            compact.IsChecked=values.Compact;
            limit.Text=values.SearchLimit.ToString();
            endpoint.Text=values.Endpoint;
            tunnel.Text=values.ProviderRefs.Tunnel;
            oauth.Text=values.ProviderRefs.Oauth;
            steps.Text=string.Join(Environment.NewLine,values.Recovery.Steps);
        }

        object? Draft()
        {
            if(importedDocument is JsonElement document)
                return new ImportProfile(saved.Revision,document,review.IsChecked==true);
            if(!int.TryParse(limit.Text,out var n) || n<1 || n>50)
            {
                Report("Choose a search limit from 1 to 50.");
                limit.Focus();
                return null;
            }
            var procedure=steps.Text.Split(['\r','\n'],StringSplitOptions.RemoveEmptyEntries |
                StringSplitOptions.TrimEntries);
            return new SaveProfile(saved.Revision,new Profile(2,local.Text,peer.Text,peerId.Text.Trim(),
                titleField.Text,right.IsChecked==true?"right":"left",compact.IsChecked==true,n,endpoint.Text.Trim(),
                new ProviderReferences(tunnel.Text.Trim(),oauth.Text.Trim()),new RecoveryProcedure(procedure)),
                review.IsChecked==true);
        }
        void ShowDocuments(Preferences candidate)
        {
            documents.Children.Clear();
            foreach(var (name, value) in candidate.Documents)
            {
                var label=Label(name,15,Mint,true);
                label.Margin=new Thickness(0,10,0,4);
                documents.Children.Add(label);
                documents.Children.Add(ReadOnlyDocument(label,value));
            }
            review.IsEnabled=!candidate.Values.Recovery.Steps.SequenceEqual(profile.Recovery.Steps);
            Report("Preview generated from the proposed configuration.");
        }
        void OpenPreview()
        {
            preview.Visibility=Visibility.Visible;
            switches["previewSettings"].Content="Hide _preview";
            Preview();
        }
        var save=ActionButton("_Save settings",()=>{
            if(Draft() is object draft) Start(draft);
        });
        save.Background=Ink("#1D544D");
        save.BorderBrush=Ink(Mint);
        var restore=ActionButton("Load previous values",()=>{
            if(saved.Previous is not Profile prior) return;
            Load(prior);
            Report("Previous values loaded. Preview the documents before restoring a changed recovery procedure.");
        });
        var view=ActionButton("_Preview",()=>{
            if(preview.Visibility==Visibility.Visible && documents.Children.Count>0)
            {
                preview.Visibility=Visibility.Collapsed;
                switches["previewSettings"].Content="_Preview";
                return;
            }
            if(Draft() is not object draft) return;
            OpenPreview();
            Start(new PreviewProfile(draft,ShowDocuments));
        });
        var cancel=ActionButton("_Cancel edits",()=>{
            Draw();
            notice.Text="Draft discarded. Showing saved values.";
            localField?.Focus();
        });
        void StageImport(JsonElement document)
        {
            var draft=new ImportProfile(saved.Revision,document);
            Start(new PreviewProfile(draft,candidate=>{
                Load(candidate.Values);
                importedDocument=document;
                OpenPreview();
                ShowDocuments(candidate);
                Report("Portable settings loaded for review. Save to apply them.");
            }));
        }
        importConfiguration=StageImport;
        var import=ActionButton("_Import portable settings",()=>{
            var dialog=new OpenFileDialog { Filter="Portable settings (*.json)|*.json", CheckFileExists=true };
            if(dialog.ShowDialog(this)!=true) return;
            try { StageImport(ReadPortableFile(dialog.FileName)); }
            catch(IOException) { Report("Could not read the portable settings file or its size exceeds 64 KB."); }
            catch(UnauthorizedAccessException) { Report("Access to the portable settings file was denied."); }
            catch(JsonException) { Report("Choose a valid portable JSON settings file."); }
        });
        var export=ActionButton("_Export saved settings",()=>{
            var dialog=new SaveFileDialog { Filter="Portable settings (*.json)|*.json",
                FileName="MCP-Settings.json", DefaultExt=".json", AddExtension=true };
            if(dialog.ShowDialog(this)!=true) return;
            Start(new ExportProfile(document=>{
                try
                {
                    File.WriteAllText(dialog.FileName,JsonSerializer.Serialize(document,new JsonSerializerOptions { WriteIndented=true }));
                    Report("Portable settings exported.");
                }
                catch(IOException) { Report("Could not write the portable settings file."); }
                catch(UnauthorizedAccessException) { Report("Access to the export location was denied."); }
            }));
        });
        checkProfileRevision=()=>{
            bool stale=saved.Revision!=current.Settings.Revision;
            save.IsEnabled=!stale;
            restore.IsEnabled=!stale && saved.Previous!=null;
            import.IsEnabled=view.IsEnabled=!stale;
            if(stale) Report("Settings changed elsewhere. Cancel edits to load the latest saved values before saving again.");
        };
        checkProfileRevision();
        var buttons=new WrapPanel { Margin=new Thickness(0,16,0,8) };
        foreach(var button in new[]{view,cancel,restore,import,export})
        {
            button.Margin=new Thickness(0,0,10,8);
            buttons.Children.Add(button);
        }
        Add(buttons);
        Add(message);
        Add(Line(preview));
        save.HorizontalAlignment=HorizontalAlignment.Left;
        save.Margin=new Thickness(0,14,0,0);
        Add(save);
        switches["saveSettings"]=save;
        switches["restoreSettings"]=restore;
        switches["previewSettings"]=view;
        switches["cancelSettings"]=cancel;
    }
}
