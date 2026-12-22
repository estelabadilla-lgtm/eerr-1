# actualizar_costeos.ps1
# Lee todos los Excel COSTO*.xlsx de subcarpetas de "Agente costeos" y actualiza data/costeos.json
# Uso: .\scripts\actualizar_costeos.ps1

$SCRIPT_DIR  = Split-Path $MyInvocation.MyCommand.Path
$PROYECTO    = Split-Path $SCRIPT_DIR
$COSTEOS_DIR = "G:\.shortcut-targets-by-id\1fLpx5ytYyTIOdk2cXKJZftM921AlP6ZI\Agente costeos"
$OUTPUT      = Join-Path $PROYECTO "data\costeos.json"

if (-not (Test-Path $COSTEOS_DIR)) {
    Write-Error "No se encuentra la carpeta 'Agente costeos': $COSTEOS_DIR"
    exit 1
}

$excel = New-Object -ComObject Excel.Application
$excel.Visible = $false
$excel.DisplayAlerts = $false

function Get-CellValue($ws, $r, $c) { $ws.Cells.Item($r,$c).Value2 }
function Get-CellText($ws, $r, $c)  { $ws.Cells.Item($r,$c).Text }

function Find-Row($ws, $label, $col=1, $maxRow=90) {
    for ($r = 1; $r -le $maxRow; $r++) {
        if ((Get-CellText $ws $r $col) -match [regex]::Escape($label)) { return $r }
    }
    return -1
}

function Parse-Embarque($ws, $col, $fmt) {
    $prov = Get-CellText $ws 14 $col
    if (-not $prov) { return $null }

    $e = [ordered]@{
        proveedor      = $prov
        bl             = Get-CellText $ws 17 $col
        contenedor     = Get-CellText $ws 18 $col
        din            = Get-CellText $ws 19 $col
        factura_agente = Get-CellText $ws 21 $col
        tc             = Get-CellValue $ws 22 $col
        pct_fob        = Get-CellValue $ws 24 $col
        fob_usd        = Get-CellValue $ws 26 $col
        flete_usd      = Get-CellValue $ws 27 $col
        seguro_usd     = Get-CellValue $ws 28 $col
        cif_usd        = Get-CellValue $ws 29 $col
        fob_clp        = [long](Get-CellValue $ws 30 $col)
        flete_clp      = [long](Get-CellValue $ws 31 $col)
        seguro_clp     = [long](Get-CellValue $ws 32 $col)
        ad_valorem     = [long](Get-CellValue $ws 33 $col)
        otros_impuestos= [long](Get-CellValue $ws 34 $col)
        subtotal_impuestos = [long](Get-CellValue $ws 35 $col)
        iva_importacion = [long](Get-CellValue $ws 36 $col)
        cif_clp        = [long](Get-CellValue $ws 37 $col)
        apertura_gava  = [long](Get-CellValue $ws 39 $col)
        subtotal_c     = [long](Get-CellValue $ws 42 $col)
        iva_c          = [long](Get-CellValue $ws 43 $col)
        subtotal_d     = [long](Get-CellValue $ws 51 $col)
        iva_d          = [long](Get-CellValue $ws 52 $col)
        total_cd       = [long](Get-CellValue $ws 53 $col)
        subtotal_e     = [long](Get-CellValue $ws 66 $col)
        subtotal_f     = [long](Get-CellValue $ws 72 $col)
    }

    # Resultado: fila varía según formato de plantilla
    if ($fmt -eq "nuevo") {
        $e.cd_asignado  = [long](Get-CellValue $ws 75 $col)
        $e.costo        = [long](Get-CellValue $ws 80 $col)
        $e.factor       = [math]::Round((Get-CellValue $ws 81 $col), 6)
        $e.costo_por_usd = [long](Get-CellValue $ws 82 $col)
    } else {
        # Buscar COSTO IMPORTACIÓN dinámicamente
        $rCosto = Find-Row $ws "COSTO IMPORTACIÓN" 1 85
        if ($rCosto -gt 0) {
            $e.costo         = [long](Get-CellValue $ws $rCosto $col)
            $e.factor        = [math]::Round((Get-CellValue $ws ($rCosto+2) $col), 6)
            $e.costo_por_usd = [long](Get-CellValue $ws ($rCosto+3) $col)
        }
        $e.cd_asignado = $e.total_cd
    }

    return $e
}

function Parse-Partidas($ws, $startRow, $endRow, $labelCol=1, $fuenteCol=2, $estadoCol=3) {
    $result = @()
    for ($r = $startRow; $r -le $endRow; $r++) {
        $lbl    = Get-CellText $ws $r $labelCol
        $fuente = Get-CellText $ws $r $fuenteCol
        $estado = Get-CellText $ws $r $estadoCol
        $val5   = Get-CellValue $ws $r 5
        if ($lbl -and $val5 -and $lbl -notmatch "^(Subtotal|IVA|Total|TOTAL|Honorarios|Gastos despacho|EDI|Reajuste|Gasto docum)" ) {
            $result += [ordered]@{ label=$lbl; fuente=$fuente; key=($lbl -replace '[^a-zA-Z0-9]','_').ToLower() }
        }
    }
    return ,$result
}

$costeos = @()

$subcarpetas = Get-ChildItem $COSTEOS_DIR -Directory | Where-Object { $_.Name -notlike "skill*" }

foreach ($carpeta in $subcarpetas) {
    $xls = Get-ChildItem $carpeta.FullName -Filter "COSTO*.xlsx" |
           Where-Object { $_.Name -notlike "*antiguo*" -and $_.Name -notlike "*~$*" } |
           Sort-Object LastWriteTime -Descending |
           Select-Object -First 1

    if (-not $xls) {
        Write-Warning "Sin Excel en: $($carpeta.Name)"
        continue
    }

    Write-Host "Procesando: $($xls.Name)" -ForegroundColor Cyan
    try {
        $wb = $excel.Workbooks.Open($xls.FullName)
        $ws = $wb.Sheets.Item("Costeo")

        # Detectar formato por estructura de RESULTADO
        $rCostoImp = Find-Row $ws "COSTO IMPORTACIÓN" 1 85
        $fmt = if ($rCostoImp -eq 80) { "nuevo" } else { "antiguo" }

        $cos = [ordered]@{
            ip             = Get-CellText $ws 3 2
            proveedor      = Get-CellText $ws 14 8
            transporte     = Get-CellText $ws 4 2
            agente         = Get-CellText $ws 5 2
            fecha_ingreso  = Get-CellText $ws 6 2
            fecha_costeo   = Get-CellText $ws 7 2
            preparado_por  = Get-CellText $ws 8 2
            revisado_por   = Get-CellText $ws 9 2
            metodo_factor  = Get-CellText $ws 10 2
        }

        # Embarques
        $embs = @()
        foreach ($col in @(8, 9)) {
            $e = Parse-Embarque $ws $col $fmt
            if ($e) { $embs += $e }
        }
        $cos.embarques = $embs

        # Costo total (col 5)
        if ($fmt -eq "nuevo") {
            $cos.costo_total = [long](Get-CellValue $ws 80 5)
        } else {
            $cos.costo_total = [long](Get-CellValue $ws $rCostoImp 5)
        }

        # Pendientes: estado "Provisionado" en col 3
        $pend = @()
        for ($r = 38; $r -le 72; $r++) {
            $estado = Get-CellText $ws $r 3
            if ($estado -match "Provisionado") {
                $lbl = Get-CellText $ws $r 1
                $val = Get-CellValue $ws $r 5
                if ($lbl -and $val) {
                    $pend += "$lbl – provisionado ($([string][long]$val))"
                }
            }
        }
        $cos.pendientes = $pend
        $cos.partidas_c = @()
        $cos.partidas_d = @()
        $cos.partidas_e = @()
        $cos.partidas_f = @()

        $costeos += $cos
        $wb.Close($false)
        Write-Host "  OK: $($cos.ip) | costo_total: $($cos.costo_total)" -ForegroundColor Green
    } catch {
        Write-Warning "Error en $($xls.Name): $_"
        try { $wb.Close($false) } catch {}
    }
}

$excel.Quit()
[System.Runtime.Interopservices.Marshal]::ReleaseComObject($excel) | Out-Null

# Ordenar por fecha ingreso desc
$costeos = $costeos | Sort-Object { $_.fecha_ingreso } -Descending

$json = $costeos | ConvertTo-Json -Depth 10 -Compress:$false
$json | Set-Content -Path $OUTPUT -Encoding UTF8

Write-Host "`n✅ costeos.json actualizado: $OUTPUT ($($costeos.Count) importaciones)" -ForegroundColor Green
