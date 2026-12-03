' run-task-hidden.vbs
' Hidden launcher for run-task.cmd.
'
' History:
'   v1 (2026-11-24) called run-task.cmd directly with sh.Run(path, 0, True).
'   That goes through ShellExecute, and ShellExecute on a .cmd raises the
'   "Open File - Security Warning / 无法验证发布者" prompt, which blocks the
'   whole task until somebody clicks a button.
'   v2 (2026-11-28) launches cmd.exe and lets IT run the script, so the file
'   being started is the signed system binary and no warning appears.
'
' IMPORTANT: keep this file pure ASCII. VBScript reads a BOM-less file as
' ANSI, so any non-ASCII comment would be mangled on this machine.
Option Explicit

Dim sh, fso, scriptDir, rootDir, cmdPath, rc

Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
rootDir = fso.GetParentFolderName(scriptDir)
cmdPath = fso.BuildPath(scriptDir, "run-task.cmd")

If Not fso.FileExists(cmdPath) Then
  WScript.Quit 9009
End If

sh.CurrentDirectory = rootDir

' 0 = hidden window, True = wait for completion and return the exit code.
' cmd /c propagates the script's own "exit /b %RC%" back to us.
rc = sh.Run("cmd.exe /c """ & cmdPath & """", 0, True)

WScript.Quit rc