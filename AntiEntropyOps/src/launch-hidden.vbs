' Silent launcher for AntiEntropyOps (no console window flash on Windows logon)
Set WshShell = CreateObject("WScript.Shell")
WshShell.CurrentDirectory = "f:\W\AAA\AntiEntropyOps"
WshShell.Run """C:\Program Files\nodejs\node.exe"" ""f:\W\AAA\AntiEntropyOps\src\server.mjs""", 0, False
