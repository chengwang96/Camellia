using System;
using System.IO;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Interop;

internal static class ComputerUseWpfFixture
{
    [STAThread]
    private static void Main(string[] args)
    {
        var output = args.Length > 0 ? args[0] : "wpf-hwnd.txt";
        var app = new Application();
        var window = new Window
        {
            Title = "Camellia WPF fixture",
            Width = 520,
            Height = 260,
            Left = 260,
            Top = 200,
        };
        var input = new TextBox { Text = "wpf input", AcceptsReturn = true };
        window.Content = input;
        window.Loaded += delegate
        {
            var hwnd = new WindowInteropHelper(window).Handle;
            File.WriteAllText(output, hwnd.ToInt64().ToString());
        };
        app.Run(window);
    }
}
