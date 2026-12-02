' Apex Dialer shortcut target: start the local server hidden if needed,
' then open http://127.0.0.1:8787 in Google Chrome.
' Nothing here places a call or sends a text.

Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
pyw = dir & "\.venv\Scripts\pythonw.exe"
script = dir & "\launch.pyw"
url = "http://127.0.0.1:8787"


Sub WriteLaunchLog(msg)
  On Error Resume Next
  Dim fsoL, dirL, ts, logf
  Set fsoL = CreateObject("Scripting.FileSystemObject")
  dirL = fsoL.GetParentFolderName(WScript.ScriptFullName)
  If Not fsoL.FolderExists(dirL & "\data") Then fsoL.CreateFolder dirL & "\data"
  logf = dirL & "\data\launcher.log"
  Set ts = fsoL.OpenTextFile(logf, 8, True)
  ts.WriteLine Now & " " & msg
  ts.Close
  On Error GoTo 0
End Sub


If Not fso.FileExists(pyw) Then
  MsgBox "The Apex Dialer Python environment is missing. Tell Grok Bot and I'll reinstall it.", 16, "Apex Dialer"
  WScript.Quit 1
End If

sh.CurrentDirectory = dir
' launch.pyw starts (or reuses) the hidden server. --no-browser so this
' script is the one that opens Chrome after the server is up.
WriteLaunchLog "starting server helper"
sh.Run """" & pyw & """ """ & script & """ --no-browser", 0, False

ready = False
On Error Resume Next
For i = 1 To 50
  Err.Clear
  Set http = CreateObject("MSXML2.XMLHTTP")
  http.Open "GET", url & "/health", False
  http.Send
  If Err.Number = 0 Then
    If http.Status = 200 Then
      ready = True
      Exit For
    End If
  End If
  WScript.Sleep 400
Next
On Error GoTo 0

If Not ready Then
  WriteLaunchLog "health=FAILED"
  MsgBox "The dialer did not start. The log is in the ApexDialer\data folder. You can also tell Grok Bot and I'll take a look.", 16, "Apex Dialer"
  WScript.Quit 1
End If
WriteLaunchLog "health=ok"

chrome = FindChrome()
If chrome <> "" Then
  WriteLaunchLog "chrome=" & chrome
  sh.Run """" & chrome & """ """ & url & """", 1, False
  WriteLaunchLog "opened_chrome " & url
Else
  WriteLaunchLog "chrome=NOT_FOUND fallback=default_browser"
  sh.Run """" & url & """", 1, False
  WriteLaunchLog "opened_default " & url
End If
WScript.Quit 0

Function FindChrome()
  Dim sh2, fso2, paths(6), i, v
  Set sh2 = CreateObject("WScript.Shell")
  Set fso2 = CreateObject("Scripting.FileSystemObject")

  On Error Resume Next
  v = sh2.RegRead("HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe\")
  If Err.Number = 0 And v <> "" Then
    If fso2.FileExists(v) Then
      FindChrome = v
      On Error GoTo 0
      Exit Function
    End If
  End If
  Err.Clear
  v = sh2.RegRead("HKLM\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe\")
  If Err.Number = 0 And v <> "" Then
    If fso2.FileExists(v) Then
      FindChrome = v
      On Error GoTo 0
      Exit Function
    End If
  End If
  Err.Clear
  v = sh2.RegRead("HKCU\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe\")
  If Err.Number = 0 And v <> "" Then
    If fso2.FileExists(v) Then
      FindChrome = v
      On Error GoTo 0
      Exit Function
    End If
  End If
  On Error GoTo 0

  paths(0) = sh2.ExpandEnvironmentStrings("%ProgramFiles%") & "\Google\Chrome\Application\chrome.exe"
  paths(1) = sh2.ExpandEnvironmentStrings("%ProgramFiles(x86)%") & "\Google\Chrome\Application\chrome.exe"
  paths(2) = sh2.ExpandEnvironmentStrings("%LOCALAPPDATA%") & "\Google\Chrome\Application\chrome.exe"
  For i = 0 To 2
    If fso2.FileExists(paths(i)) Then
      FindChrome = paths(i)
      Exit Function
    End If
  Next
  FindChrome = ""
End Function
