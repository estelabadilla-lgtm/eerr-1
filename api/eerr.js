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
      m.NumInt AS nro_interno,
      m.TtdCod AS tipo_doc,
      m.NumDoc AS nro_doc,
      RTRIM(ISNULL(m.MovGlo, '')) AS descripcion,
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
    GROUP BY m.PctCod, m.MovFe, m.CpbNum, c.CpbTip, m.NumInt, m.TtdCod, m.NumDoc, m.MovGlo
    ORDER BY m.PctCod, m.MovFe, m.CpbNum, m.NumInt`;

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
