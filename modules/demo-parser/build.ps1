$ErrorActionPreference = 'Stop'

Push-Location $PSScriptRoot
try {
    cargo build --release --target wasm32-unknown-unknown
    if ($LASTEXITCODE -ne 0) { throw 'Rust WASM build failed.' }

    $wasm = Join-Path $PSScriptRoot 'target\wasm32-unknown-unknown\release\cs2_demo_parser_wasm.wasm'
    $out = Join-Path $PSScriptRoot '..\app\parser'
    wasm-bindgen $wasm --target web --out-name demo_parser --out-dir $out
    if ($LASTEXITCODE -ne 0) { throw 'wasm-bindgen failed.' }
} finally {
    Pop-Location
}
