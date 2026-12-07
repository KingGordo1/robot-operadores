const { chromium } = require('playwright');

// Convierte "1.249.055,00" -> 1249055.00
function parseNumVE(texto) {
  if (!texto) return 0;
  const limpio = texto.replace(/\./g, '').replace(',', '.').replace(/[^0-9.-]/g, '');
  return parseFloat(limpio) || 0;
}

// Calcula el lunes y domingo de la semana anterior en formato DD/MM/YYYY
function obtenerFechasSemana() {
  const hoy = new Date();
  const dia = hoy.getDay() || 7; // 1=Lun ... 7=Dom
  const lunesPasado = new Date(hoy);
  lunesPasado.setDate(hoy.getDate() - dia - 6);
  const domingoPasado = new Date(lunesPasado);
  domingoPasado.setDate(lunesPasado.getDate() + 6);

  const fmt = (d) =>
    `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
  return { desde: fmt(lunesPasado), hasta: fmt(domingoPasado) };
}

(async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();

  try {
// Capturar cualquier alerta emergente (alert) de BETM3
    page.on('dialog', async dialog => {
      console.log('🚨 ALERTA DE BETM3:', dialog.message());
      await dialog.dismiss();
    });

    // Verificar que los secretos existan (sin mostrar las claves)
    console.log('Credenciales cargadas:', {
      usuario: Boolean(process.env.BETM3_USER),
      clave: Boolean(process.env.BETM3_PASS)
    });

    // 1. Iniciar sesión en BETM3
    console.log('1. Entrando a BETM3...');
    await page.setViewportSize({ width: 1366, height: 768 });
    await page.goto('https://betm3.com/', { waitUntil: 'networkidle' });

    await page.locator('input[type="text"]:visible').first().fill(process.env.BETM3_USER || '');
    await page.locator('input[type="password"]:visible').first().fill(process.env.BETM3_PASS || '');

    // Escuchar la respuesta del servidor al hacer clic en Ingresar
    page.on('response', async res => {
      if (res.request().method() === 'POST') {
        try {
          const txt = await res.text();
          console.log(`📡 RESPUESTA POST (${res.status()}) ${res.url()}:`, txt.slice(0, 300));
        } catch {}
      }
    });

    console.log('1b. Haciendo clic en Ingresar...');
    const btnIngresar = page.locator('input[value*="Ingresar" i]:visible, button:has-text("Ingresar"):visible, a:has-text("Ingresar"):visible').first();
    await btnIngresar.click();

    await page.waitForTimeout(5000);
    console.log('URL real después de Ingresar:', page.url());

if (!page.url().includes('/pages/admin')) {
   const textoSeguridad = await page.locator('body').innerText();
   console.log('⚠️ TEXTO EN /pages/seguridad/:\n', textoSeguridad.trim().slice(0, 1000));
   process.exit(1);
 }
    console.log('✅ 2. Login exitoso. URL actual:', page.url());

    // 2. Abrir menú lateral si Reportes no está visible e ir a General de Ventas
    const btnReportes = page.getByText('Reportes', { exact: false }).first();
    if (!(await btnReportes.isVisible())) {
      console.log('2b. Abriendo menú lateral (≡)...');
      await page.locator('button:has(i.fa-bars), .navbar-toggler, button:has(.fa-bars), [class*="menu"]').first().click();
      await page.waitForTimeout(1000);
    }

    console.log('3. Entrando a Reportes -> General de Ventas...');
    await page.getByText('Reportes', { exact: false }).first().click();
    await page.waitForTimeout(800);
    await page.getByText('General de Ventas', { exact: false }).first().click();
    await page.waitForTimeout(1500);
    
    // 3. Colocar fechas y consultar "En Pantalla"
    const { desde, hasta } = obtenerFechasSemana();
    const fechaDesde = process.env.FECHA_DESDE || desde;
    const fechaHasta = process.env.FECHA_HASTA || hasta;

    const inputsFecha = page.locator('input[type="text"]');
    await inputsFecha.nth(0).fill(fechaDesde);
    await inputsFecha.nth(1).fill(fechaHasta);

    await page.getByRole('button', { name: /En Pantalla/i }).click();
    await page.waitForTimeout(3000);

    // 4. Extraer datos de VES y USD
    const monedas = [
      { tab: 'Bolivar - VES', codigo: 'VES' },
      { tab: 'Dolar - USD', codigo: 'USD' }
    ];

    const resultados = [];

    for (const mon of monedas) {
      const tabBtn = page.getByText(mon.tab, { exact: false });
      if (await tabBtn.isVisible()) {
        await tabBtn.click();
        await page.waitForTimeout(1500);

        const filas = await page.locator('table tbody tr').all();
        for (const fila of filas) {
          const celdas = await fila.locator('td').allInnerTexts();
          if (celdas.length >= 6) {
            const nombre = celdas[0].trim();
            if (!nombre || nombre.toUpperCase().includes('TOTAL')) continue;

            resultados.push({
              operador: 'BETM3',
              agenciaNombre: nombre,
              moneda: mon.codigo,
              montoVenta: parseNumVE(celdas[1]),
              montoComision: parseNumVE(celdas[2]),
              montoPremio: parseNumVE(celdas[3]),
              montoParticipacion: parseNumVE(celdas[4]),
              fechaDesde,
              fechaHasta
            });
          }
        }
      }
    }

    console.log(`✅ Extraídos ${resultados.length} registros de BETM3.`);

    // 5. Enviar a un nodo temporal en Firebase para verificar antes de mezclar con 'ventas'
    const url = `${process.env.FIREBASE_DB_URL}/sincronizacion_betm3.json?auth=${process.env.FIREBASE_SECRET}`;
    await fetch(url, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ultimaActualizacion: new Date().toISOString(),
        registros: resultados
      })
    });

    console.log('🚀 Datos guardados en Firebase (/sincronizacion_betm3).');
  } catch (err) {
    console.error('❌ Error en el robot BETM3:', err);
    process.exit(1);
  } finally {
    await browser.close();
  }
})();
