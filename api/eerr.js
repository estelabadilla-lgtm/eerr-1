// Vercel serverless function: entrega el Libro Mayor agregado desde Softland
// para el EERR del dashboard. Corre en el servidor; la API key nunca llega al navegador.
//
// GET /api/eerr?anio=2026
// Devuelve una fila por cuenta + mes + centro de costo, con debe y haber.
// Mes 0 = comprobante de apertura (saldo anterior).
//
// GET /api/eerr?tipo=bancos&desde=2026-11-01&hasta=2026-11-30
// Devuelve movimientos del Libro Mayor de cuentas bancarias (10-01-02-*).

module.exports = async (req, res) => {
  const url = process.env.DASH_API_URL;
  const key = process.env.DASH_API_KEY;
  if (!url || !key) {
    res.status(500).json({ error: 'Faltan DASH_API_URL o DASH_API_KEY en Vercel' });
    return;
  }

  // Ruta alternativa: mayor de cuentas bancarias
  if (req.query && req.query.tipo === 'bancos') {
    return handleMayorBancos(req, res, url, key);
  }

  // Ruta costeo: procesa PDFs con Claude AI
  if (req.query && req.query.tipo === 'costeo') {
    return handleCosteo(req, res);
  }

  // Año: solo un número entre 2015 y 2100 (nunca texto libre dentro del SQL)
  const hoyCL = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Santiago' }));
  let anio = parseInt((req.query && req.query.anio) || hoyCL.getFullYear(), 10);
  if (!Number.isInteger(anio) || anio < 2015 || anio > 2100) {
    res.status(400).json({ error: 'anio inválido' });
    return;
  }

  // Mismo criterio que el informe "Libro Mayor" de Softland:
  // comprobantes vigentes (V), norma tributaria, todas las áreas.
  const sql = `
    SELECT m.PctCod AS cuenta,
           MAX(RTRIM(p.PCDESC)) AS nombre,
           CAST(m.CpbMes AS int) AS mes,
           m.CcCod AS cc,
           SUM(m.MovDebe) AS debe,
           SUM(m.MovHaber) AS haber,
           COUNT(*) AS n
    FROM GRANTT_DASH.src.cwmovim m
    JOIN GRANTT_DASH.src.cwcpbte c
      ON c.CpbAno = m.CpbAno AND c.CpbNum = m.CpbNum AND c.AreaCod = m.AreaCod
    LEFT JOIN GRANTT_DASH.src.cwpctas p ON p.PCCODI = m.PctCod
    WHERE m.CpbAno = '${anio}'
      AND c.CpbEst = 'V'
      AND c.CpbNormaTrib = 'S'
      AND m.CpbMes BETWEEN '00' AND '12'
    GROUP BY m.PctCod, m.CpbMes, m.CcCod`;

  try {
    const r = await fetch(`${url}/consulta`, {
      method: 'POST',
      headers: { 'X-API-Key': key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sql, max_filas: 50000 }),
    });
    if (!r.ok) {
      res.status(502).json({ error: `API ${r.status}` });
      return;
    }
    const data = await r.json();
    if (data.truncado) {
      res.status(502).json({ error: 'Respuesta truncada: demasiadas filas' });
      return;
    }
    // Softland se copia cada noche: guardar 15 min en el CDN es suficiente
    res.setHeader('Cache-Control', 's-maxage=900, stale-while-revalidate=3600');
    res.status(200).json({ anio, filas: data.filas, generado: new Date().toISOString() });
  } catch (err) {
    res.status(502).json({ error: 'No se pudo conectar con la API' });
  }
};

async function handleMayorBancos(req, res, url, key) {
  const reDate = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/;
  const desde = (req.query && req.query.desde) || '';
  const hasta = (req.query && req.query.hasta) || '';
  if (!reDate.test(desde) || !reDate.test(hasta)) {
    res.status(400).json({ error: 'Parámetros desde y hasta requeridos (YYYY-MM-DD)' });
    return;
  }
  const anioDesde = desde.slice(0, 4);
  const anioHasta = hasta.slice(0, 4);

  const sql = `
    SELECT
      m.PctCod AS cuenta,
      MAX(RTRIM(p.PCDESC)) AS nombre,
      CONVERT(char(10), m.MovFe, 23) AS fecha,
      m.CpbNum AS comprobante,
      c.CpbTip AS tipo,
      m.TtdCod AS tipo_doc,
      m.NumDoc AS nro_doc,
      RTRIM(ISNULL(c.CpbGlo, '')) AS descripcion,
      SUM(m.MovDebe) AS debe,
      SUM(m.MovHaber) AS haber
    FROM GRANTT_DASH.src.cwmovim m
    JOIN GRANTT_DASH.src.cwcpbte c
      ON c.CpbAno = m.CpbAno AND c.CpbNum = m.CpbNum AND c.AreaCod = m.AreaCod
    LEFT JOIN GRANTT_DASH.src.cwpctas p ON p.PCCODI = m.PctCod
    WHERE m.PctCod LIKE '10-01-02-%'
      AND c.CpbEst = 'V'
      AND c.CpbNormaTrib = 'S'
      AND m.MovFe >= '${desde}'
      AND m.MovFe <= '${hasta}'
      AND m.CpbAno BETWEEN '${anioDesde}' AND '${anioHasta}'
    GROUP BY m.PctCod, m.MovFe, m.CpbNum, c.CpbTip, m.TtdCod, m.NumDoc, c.CpbGlo
    ORDER BY m.PctCod, m.MovFe, m.CpbNum`;

  const sqlSaldoAnt = `
    SELECT
      m.PctCod AS cuenta,
      SUM(m.MovDebe) AS debe_ant,
      SUM(m.MovHaber) AS haber_ant
    FROM GRANTT_DASH.src.cwmovim m
    JOIN GRANTT_DASH.src.cwcpbte c
      ON c.CpbAno = m.CpbAno AND c.CpbNum = m.CpbNum AND c.AreaCod = m.AreaCod
    WHERE m.PctCod LIKE '10-01-02-%'
      AND c.CpbEst = 'V'
      AND c.CpbNormaTrib = 'S'
      AND m.CpbAno <= '${anioDesde}'
      AND m.MovFe < '${desde}'
    GROUP BY m.PctCod`;

  try {
    const [rMov, rAnt] = await Promise.all([
      fetch(`${url}/consulta`, {
        method: 'POST',
        headers: { 'X-API-Key': key, 'Content-Type': 'application/json' },
        body: JSON.stringify({ sql, max_filas: 20000 }),
      }),
      fetch(`${url}/consulta`, {
        method: 'POST',
        headers: { 'X-API-Key': key, 'Content-Type': 'application/json' },
        body: JSON.stringify({ sql: sqlSaldoAnt, max_filas: 100 }),
      }),
    ]);
    if (!rMov.ok || !rAnt.ok) {
      const errText = await (rMov.ok ? rAnt : rMov).text().catch(() => '');
      res.status(502).json({ error: `API ${rMov.ok ? rAnt.status : rMov.status}`, detalle: errText });
      return;
    }
    const dataMov = await rMov.json();
    const dataAnt = await rAnt.json();
    if (dataMov.truncado) {
      res.status(502).json({ error: 'Respuesta truncada: demasiadas filas' });
      return;
    }
    res.setHeader('Cache-Control', 's-maxage=900, stale-while-revalidate=3600');
    res.status(200).json({
      desde, hasta,
      saldos_anteriores: dataAnt.filas || [],
      movimientos: dataMov.filas || [],
      generado: new Date().toISOString(),
    });
  } catch (err) {
    res.status(502).json({ error: 'No se pudo conectar con la API' });
  }
}

// ── COSTEO: procesa PDFs con Claude AI y devuelve estructura de costeo ──────
async function handleCosteo(req, res) {
  const anthropicKey = process.env.ANTHROPIC_API_KEY;
  if (!anthropicKey) {
    res.status(500).json({ error: 'Falta ANTHROPIC_API_KEY en Vercel' });
    return;
  }
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Método no permitido' });
    return;
  }

  try {
    // Leer body (Vercel lo entrega como buffer en req.body cuando bodyParser está desactivado)
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
    const { ip, transporte, agente, documentos } = body;
    // documentos: array de { tipo: 'DIN'|'FL'|'DC'|'INVOICE', nombre, base64, mimeType }

    if (!documentos || !Array.isArray(documentos) || documentos.length === 0) {
      res.status(400).json({ error: 'Se requiere al menos un documento' });
      return;
    }

    // Construir mensaje para Claude con los documentos
    const content = [];

    // Instrucción principal
    content.push({
      type: 'text',
      text: `Eres un experto en costeo de importaciones para Representaciones Grantt Ltda. (Chile).
Analiza los documentos adjuntos y extrae los datos para armar el costeo de importación ${ip || ''}.

REGLAS:
- DIN: extrae FOB US$, flete US$, seguro US$ (valor declarado DIN, no factura aseguradora), T/C aduanero, N° DIN, BL/contenedor, IVA importación (cód 178 o 91)
- Factura agente (FL Pollmann): GAVA neto, honorarios neto, despacho neto, EDI neto, reajuste neto, documental neto, "Valor a pagar" total
- Nota de débito (DC Pollmann): total neto para gastos generales (bloque E)
- Invoice proveedor: total FOB y descuento si lo hay
- Todos los montos en NETO (sin IVA). IVA es crédito fiscal, NO es costo.
- Ad valorem normalmente 0 (TLC Chile-China); registrar lo que diga la DIN.

Responde SOLO con un JSON válido con esta estructura exacta:
{
  "encabezado": {
    "ip": "",
    "transporte": "",
    "agente": "",
    "proveedor": "",
    "fecha_ingreso": "",
    "tc": 0
  },
  "embarques": [{
    "proveedor": "",
    "bl": "",
    "contenedor": "",
    "din": "",
    "factura_agente": "",
    "tc": 0,
    "fob_usd": 0,
    "flete_usd": 0,
    "seguro_usd": 0,
    "fob_clp": 0,
    "flete_clp": 0,
    "seguro_clp": 0,
    "ad_valorem": 0,
    "otros_impuestos": 0,
    "iva_importacion": 0,
    "cif_clp": 0,
    "gava_neto": 0,
    "honorarios_neto": 0,
    "despacho_neto": 0,
    "edi_neto": 0,
    "reajuste_neto": 0,
    "documental_neto": 0,
    "valor_pagar_agente": 0,
    "gastos_generales_neto": 0,
    "costo_total": 0,
    "factor": 0,
    "costo_por_usd": 0
  }],
  "pendientes": [],
  "observaciones": ""
}`
    });

    // Agregar cada documento como imagen/PDF
    for (const doc of documentos) {
      content.push({
        type: 'text',
        text: `\n--- DOCUMENTO: ${doc.tipo} (${doc.nombre}) ---`
      });
      content.push({
        type: 'image',
        source: {
          type: 'base64',
          media_type: doc.mimeType || 'application/pdf',
          data: doc.base64
        }
      });
    }

    // Llamar a Claude
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': anthropicKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-5',
        max_tokens: 4096,
        messages: [{ role: 'user', content }]
      })
    });

    if (!r.ok) {
      const err = await r.text();
      res.status(502).json({ error: `Claude API error: ${r.status}`, detalle: err });
      return;
    }

    const claude = await r.json();
    const texto = claude.content?.[0]?.text || '';

    // Extraer JSON de la respuesta
    const match = texto.match(/\{[\s\S]*\}/);
    if (!match) {
      res.status(502).json({ error: 'Claude no devolvió JSON válido', raw: texto.slice(0, 500) });
      return;
    }

    const costeo = JSON.parse(match[0]);
    // Enriquecer con datos del form
    if (ip) costeo.encabezado.ip = ip;
    if (transporte) costeo.encabezado.transporte = transporte;
    if (agente) costeo.encabezado.agente = agente;

    res.status(200).json({ ok: true, costeo });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}
