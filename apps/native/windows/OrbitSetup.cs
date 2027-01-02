using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Windows.Forms;
using Microsoft.Win32;

internal static class OrbitSetup
{
    private static readonly string[] Files = {
        "Orbit.exe", "Microsoft.Web.WebView2.Core.dll", "Microsoft.Web.WebView2.WinForms.dll", "WebView2Loader.dll",
        "WebView2-License.txt", "WebView2-Notice.txt", "zxing.dll", "Orbit-Third-Party.txt"
    };

    [STAThread]
    private static int Main(string[] args)
    {
        bool quiet = Array.IndexOf(args, "--quiet") >= 0;
        try
        {
            var program = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", "Orbit");
            var launcher = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), "Orbit.lnk");
            const string uninstall = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\Orbit";
            if (Array.IndexOf(args, "--uninstall") >= 0)
            {
                // The launcher and binaries belong to Setup. The vault profile is retained.
                foreach (string file in Files) File.Delete(Path.Combine(program, file));
                File.Delete(launcher);
                Registry.CurrentUser.DeleteSubKeyTree(@"Software\Classes\orbit-direct", false);
                Registry.CurrentUser.DeleteSubKey(uninstall, false);
                return 0;
            }
            if (!quiet && MessageBox.Show("Install Orbit for this Windows account?", "Orbit Setup",
                MessageBoxButtons.OKCancel, MessageBoxIcon.Question) != DialogResult.OK) return 0;
            Directory.CreateDirectory(program);
            foreach (string file in Files)
            {
                using (var payload = Assembly.GetExecutingAssembly().GetManifestResourceStream(file))
                using (var output = File.Create(Path.Combine(program, file)))
                    payload.CopyTo(output);
            }
            var executable = Path.Combine(program, "Orbit.exe");
            using (var protocol = Registry.CurrentUser.CreateSubKey(@"Software\Classes\orbit-direct"))
            {
                protocol.SetValue("", "URL:Orbit Direct");
                protocol.SetValue("URL Protocol", "");
                using (var command = protocol.CreateSubKey(@"shell\open\command"))
                    command.SetValue("", "\""+executable+"\" \"%1\"");
            }
            string setup = Path.Combine(program, "OrbitSetup.exe");
            if (!String.Equals(Assembly.GetExecutingAssembly().Location, setup, StringComparison.OrdinalIgnoreCase))
                File.Copy(Assembly.GetExecutingAssembly().Location, setup, true);
            dynamic shell = Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell"));
            dynamic shortcut = shell.CreateShortcut(launcher);
            shortcut.TargetPath = executable;
            shortcut.WorkingDirectory = program;
            shortcut.Save();
            using (var entry = Registry.CurrentUser.CreateSubKey(uninstall))
            {
                entry.SetValue("DisplayName", "Orbit");
                entry.SetValue("DisplayVersion", "1.0.0");
                entry.SetValue("Publisher", "Orbit");
                entry.SetValue("UninstallString", "\"" + setup + "\" --uninstall");
            }
            if (Array.IndexOf(args, "--no-launch") < 0)
                Process.Start(new ProcessStartInfo(executable) { WorkingDirectory = program });
            return 0;
        }
        catch (Exception error)
        {
            if (!quiet) MessageBox.Show(error.Message, "Orbit Setup", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
    }
}
