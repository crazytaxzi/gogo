using System;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Automation;

namespace Sentionce;

internal sealed partial class Center
{
    static Image Tower(string accent, bool flip)
    {
        var art=new DrawingGroup();
        using (var d=art.Open())
        {
            var light=Ink(accent);
            var edge=new Pen(light,1);
            var dark=Ink("#050914");
            var steel=new Pen(Ink("#8595B1"),1);
            var glow=new RadialGradientBrush(light.Color,Colors.Transparent);
            var pane=new SolidColorBrush(light.Color) { Opacity=.16 };
            d.PushOpacity(.42);
            d.DrawEllipse(glow,null,new Point(57,115),57,12);
            d.Pop();
            d.DrawGeometry(Fade("#272D44","#07091A"),steel,Geometry.Parse("M9,22 L65,3 103,15 103,110 65,118 9,106 Z"));
            d.DrawGeometry(dark,steel,Geometry.Parse("M65,3 L65,118 103,110 103,15 Z"));
            d.DrawGeometry(pane,edge,Geometry.Parse("M14,26 L60,12 60,111 14,102 Z"));
            d.DrawGeometry(dark,edge,Geometry.Parse("M18,68 L56,67 56,75 18,75 Z M33,40 L44,37 44,59 33,60 Z"));
            d.DrawGeometry(null,edge,Geometry.Parse("M48,32 V61 M51,31 V61 M54,30 V61 M18,81 L56,84 M16,30 L58,17 M32,48 Q45,16 51,23"));
            d.DrawGeometry(null,steel,Geometry.Parse("M9,22 L65,5 103,16 M68,9 V114 M11,104 L61,115"));
            void Fan(double x,double y,double r)
            {
                var center=new Point(x,y);
                d.DrawEllipse(glow,edge,center,r*.84,r);
                d.DrawEllipse(null,new Pen(light,2.2),center,r*.69,r*.82);
                d.DrawEllipse(null,new Pen(Brushes.White,.55),center,r*.61,r*.74);
                d.DrawEllipse(dark,edge,center,3,4);
            }
            Fan(24,50,10);
            foreach (var y in new[]{34,63,92}) Fan(84,y,13);
            d.DrawGeometry(new SolidColorBrush(Color.FromArgb(26,255,255,255)),null,
                Geometry.Parse("M14,26 L60,12 14,72 Z M14,82 L60,20 60,30 14,88 Z"));
        }
        art.Freeze();
        return new Image { Source=new DrawingImage(art), Width=85, Height=106, Margin=new Thickness(0,0,11,0),
            RenderTransformOrigin=new Point(.5,.5), RenderTransform=new ScaleTransform(flip?-1:1,1) };
    }

    FrameworkElement PeerLink()
    {
        var peer=current.Heart.Evidence.Peer;
        var readout=Label(peer switch { true=>"Peer reachable",false=>"Peer unreachable",_=>"Peer unknown" },
            14,peer switch { true=>Mint,false=>Amber,_=>Muted },true);
        readout.TextAlignment=TextAlignment.Center;
        var box=new DrawingGroup();
        using (var d=box.Open())
        {
            d.DrawGeometry(null,new Pen(Ink("#CFD8E6"),2),Geometry.Parse("M18,11 L18,5 36,5 36,11"));
            d.DrawRoundedRectangle(Fade("#D14A07","#FF9535"),new Pen(Ink("#FFC882"),1),new Rect(2,10,50,24),3,3);
            d.DrawGeometry(null,new Pen(Ink("#742B0D"),2),Geometry.Parse("M2,19 H52 M5,32 H49"));
            foreach(int x in new[]{9,39})
                d.DrawRoundedRectangle(Ink("#DDE5F0"),new Pen(Ink("#24293D"),1),new Rect(x,15,5,9),1,1);
        }
        var toolbox=ActionButton("",()=>nav[1].RaiseEvent(new RoutedEventArgs(Button.ClickEvent)));
        toolbox.Background=toolbox.BorderBrush=Brushes.Transparent;
        toolbox.Padding=new Thickness(6,4,6,4);
        var icon=new Image { Source=new DrawingImage(box), Width=43, Margin=new Thickness(0,0,7,0) };
        var row=Stack(icon,Label("Toolbox",14,White,true));
        row.Orientation=Orientation.Horizontal;
        toolbox.Content=row;
        toolbox.HorizontalAlignment=HorizontalAlignment.Center;
        AutomationProperties.SetName(toolbox,"Open local toolbox");
        switches["openTools"]=toolbox;
        var beam=new LinearGradientBrush(Ink(Purple).Color,Ink(Mint).Color,0);
        beam.GradientStops.Add(new GradientStop(Ink("#56E7FF").Color,.5));
        var path=new System.Windows.Shapes.Path { Data=Geometry.Parse("M0,7 H100"), Stretch=Stretch.Fill,
            Stroke=beam, StrokeThickness=3, Margin=new Thickness(7,12,7,12),Height=3 };
        if(peer!=true) path.StrokeDashArray=new DoubleCollection { 2,2 };
        return Stack(readout,path,toolbox);
    }
}
