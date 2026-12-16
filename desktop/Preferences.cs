using System;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Markup;

namespace Sentionce;

internal sealed partial class Center
{
    TextBox? localField;
    CheckBox? rightField;
    TextBlock? profilePreview;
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
        TextBox Field(string caption, string value)
        {
            var label=Label(caption);
            var input=new TextBox { Text=value, MaxLength=64, FontSize=16, Padding=new Thickness(9,5,9,5),
                Foreground=Ink(White), Background=Ink("#0A1422"), BorderBrush=Ink("#7189A8"),
                CaretBrush=Ink(Mint), IsUndoEnabled=true };
            AutomationProperties.SetLabeledBy(input,label);
            input.GotKeyboardFocus+=(_,_)=>input.BorderBrush=Ink(Mint);
            input.LostKeyboardFocus+=(_,_)=>input.BorderBrush=Ink("#7189A8");
            Add(Line(Columns([4,6],label,input)));
            return input;
        }
        CheckBox Choice(string caption,bool enabled)
        {
            var box=new CheckBox { Content=caption, IsChecked=enabled, Foreground=Ink(White),
                FontSize=16, Template=PreferenceChoiceTemplate };
            Add(Line(box));
            return box;
        }
        var saved=current.Settings;
        var profile=saved.Values;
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
        var preview=Stack(heading,Columns([1,1],leftName,rightName),details);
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
        foreach(var field in new[]{local,peer,peerId,titleField,limit})
            field.TextChanged+=(_,_)=>Preview();
        foreach(var choice in new[]{right,compact})
        {
            choice.Checked+=(_,_)=>Preview();
            choice.Unchecked+=(_,_)=>Preview();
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
        }

        var save=ActionButton("_Save settings",()=>{
            if(!int.TryParse(limit.Text,out var n) || n<1 || n>50)
            {
                Report("Choose a search limit from 1 to 50.");
                limit.Focus();
                return;
            }
            Start(new SaveProfile(saved.Revision,new Profile(1,local.Text,peer.Text,peerId.Text.Trim(),
                titleField.Text,right.IsChecked==true?"right":"left",compact.IsChecked==true,n)));
        });
        save.Background=Ink("#1D544D");
        save.BorderBrush=Ink(Mint);
        var restore=ActionButton("Load previous values",()=>{
            if(saved.Previous is not Profile prior) return;
            Load(prior);
            Report("Previous values loaded for review. Save to restore them.");
        });
        var view=ActionButton("_Preview",()=>{
            bool open=preview.Visibility!=Visibility.Visible;
            preview.Visibility=open?Visibility.Visible:Visibility.Collapsed;
            switches["previewSettings"].Content=open?"Hide _preview":"_Preview";
            if(open) Preview();
        });
        var cancel=ActionButton("_Cancel edits",()=>{
            Draw();
            notice.Text="Draft discarded. Showing saved values.";
            localField?.Focus();
        });
        checkProfileRevision=()=>{
            bool stale=saved.Revision!=current.Settings.Revision;
            save.IsEnabled=!stale;
            restore.IsEnabled=!stale && saved.Previous!=null;
            if(stale) Report("Settings changed elsewhere. Cancel edits to load the latest saved values before saving again.");
        };
        checkProfileRevision();
        var buttons=new WrapPanel { Margin=new Thickness(0,16,0,8) };
        foreach(var button in new[]{view,cancel,restore,save})
        {
            button.Margin=new Thickness(0,0,10,8);
            buttons.Children.Add(button);
        }
        Add(buttons);
        Add(message);
        Add(Line(preview));
        switches["saveSettings"]=save;
        switches["restoreSettings"]=restore;
        switches["previewSettings"]=view;
        switches["cancelSettings"]=cancel;
    }
}
