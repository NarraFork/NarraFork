package handlers

import (
	"os"
	"runtime"
)

// loginShell returns the shell + args to run a command string, mirroring the
// server's LocalBackend shell selection at a basic level. On Windows it uses
// PowerShell; elsewhere it uses $SHELL (or /bin/sh) with -c.
func loginShell(command string) (string, []string) {
	if runtime.GOOS == "windows" {
		shell := "powershell.exe"
		return shell, []string{"-NoProfile", "-NonInteractive", "-Command", command}
	}
	shell := os.Getenv("SHELL")
	if shell == "" {
		shell = "/bin/sh"
	}
	return shell, []string{"-c", command}
}

// commandEnv builds the environment for an exec. In fresh mode it keeps a
// minimal set; otherwise it inherits the executor process env. Extra overrides
// from params.env are applied last.
func commandEnv(freshEnv bool, params map[string]any) []string {
	var env []string
	if freshEnv {
		env = freshBaseEnv()
	} else {
		env = os.Environ()
	}
	if overrides, ok := params["env"].(map[string]any); ok {
		for k, v := range overrides {
			if s, ok := v.(string); ok {
				env = append(env, k+"="+s)
			}
		}
	}
	return env
}

// windowsBaseVars are kept in a fresh environment on Windows: without them
// many programs (PowerShell among them) cannot find the system, the user's
// profile or a temporary directory.
var windowsBaseVars = []string{
	"SYSTEMROOT", "WINDIR", "SYSTEMDRIVE", "COMSPEC", "PATHEXT", "PATH",
	"USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA",
	"PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "COMMONPROGRAMFILES",
	"TEMP", "TMP", "USERNAME", "USERDOMAIN", "COMPUTERNAME",
	"PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS", "OS",
}

// freshBaseEnv is the minimal environment of freshEnv mode.
func freshBaseEnv() []string {
	if runtime.GOOS == "windows" {
		env := []string{}
		for _, name := range windowsBaseVars {
			if v, ok := os.LookupEnv(name); ok {
				env = append(env, name+"="+v)
			}
		}
		return env
	}
	return []string{
		"HOME=" + os.Getenv("HOME"),
		"PATH=" + os.Getenv("PATH"),
		"TERM=" + orDefault(os.Getenv("TERM"), "xterm-256color"),
		"LANG=" + orDefault(os.Getenv("LANG"), "en_US.UTF-8"),
	}
}

// interactiveShell is the argv of a terminal's shell when the caller names
// none: a login shell, or PowerShell on Windows.
func interactiveShell() []string {
	if runtime.GOOS == "windows" {
		return []string{"powershell.exe", "-NoLogo"}
	}
	shell, _ := loginShell("")
	return []string{shell, "-l"}
}

// commandEnvWith is commandEnv for already-decoded params. With exact, the
// environment is only overrides: nothing the caller left out is filled in.
func commandEnvWith(freshEnv, exact bool, overrides map[string]string) []string {
	var env []string
	if !exact {
		env = commandEnv(freshEnv, nil)
	}
	for k, v := range overrides {
		env = append(env, k+"="+v)
	}
	return env
}

func orDefault(v, def string) string {
	if v == "" {
		return def
	}
	return v
}
