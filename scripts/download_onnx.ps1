$ErrorActionPreference = "Stop"
$onnxVersion = "1.23.0"
$ghUrl = "https://github.com/microsoft/onnxruntime/releases/download/v$onnxVersion/onnxruntime-win-x64-$onnxVersion.zip"
$nugetUrl = "https://api.nuget.org/v3-flatcontainer/microsoft.ml.onnxruntime/$onnxVersion/microsoft.ml.onnxruntime.$onnxVersion.nupkg"
$zipPath = "onnx.zip"
$extractPath = "onnx_extracted"
$targetDllPath = "src-tauri\target\debug\onnxruntime.dll"

# Check if we are on Windows
if ($IsWindows -eq $false -and $PSVersionTable.Platform -ne "Win32NT") {
    Write-Host "Not on Windows. Skipping ONNX DLL download."
    exit 0
}

# Ensure target directories exist
$targetDir = Split-Path $targetDllPath
if (-not (Test-Path $targetDir)) {
    New-Item -ItemType Directory -Force -Path $targetDir | Out-Null
}

$needsDownload = (-not (Test-Path $targetDllPath)) -or ((Get-Item $targetDllPath).Length -lt 1000000)

if ($needsDownload) {
    if (Test-Path $zipPath) { Remove-Item $zipPath -Force }
    if (Test-Path $extractPath) { Remove-Item $extractPath -Recurse -Force }

    Write-Host "Downloading ONNX Runtime v$onnxVersion..."
    try {
        Invoke-WebRequest -Uri $ghUrl -OutFile $zipPath
    } catch {
        Write-Warning "GitHub download failed ($($_.Exception.Message)). Falling back to official Microsoft NuGet package..."
        if (Test-Path $zipPath) { Remove-Item $zipPath -Force }
        Invoke-WebRequest -Uri $nugetUrl -OutFile $zipPath
    }
    
    Write-Host "Extracting onnxruntime.dll..."
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $resolvedZip = (Resolve-Path $zipPath).Path
    $resolvedDebugDll = (Resolve-Path $targetDir).Path + "\onnxruntime.dll"

    $zip = [System.IO.Compression.ZipFile]::OpenRead($resolvedZip)
    try {
        $entry = $zip.Entries | Where-Object {
            $_.FullName -eq "onnxruntime-win-x64-$onnxVersion/lib/onnxruntime.dll" -or
            $_.FullName -eq "runtimes/win-x64/native/onnxruntime.dll"
        } | Select-Object -First 1
        if (-not $entry) { throw "onnxruntime.dll not found in downloaded archive!" }
        [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $resolvedDebugDll, $true)
    } finally {
        $zip.Dispose()
    }
    
    Write-Host "Copying DLL to target directories..."
    # Ensure release dir exists and copy there too
    $releaseDir = "src-tauri\target\release"
    if (-not (Test-Path $releaseDir)) { New-Item -ItemType Directory -Force -Path $releaseDir | Out-Null }
    Copy-Item $resolvedDebugDll -Destination "$releaseDir\onnxruntime.dll" -Force
    Copy-Item $resolvedDebugDll -Destination "src-tauri\onnxruntime.dll" -Force
    
    Write-Host "Cleaning up..."
    Remove-Item $zipPath -Force
    
    Write-Host "ONNX Runtime DLL downloaded and setup successfully."
} else {
    Write-Host "ONNX Runtime DLL already exists. Skipping download."
}
