const { chromium } = require('playwright');
const { ImapFlow } = require('imapflow');
const { simpleParser } = require('mailparser');

// Convierte "1.249.055,00" -> 1249055.00
function parseNumVE(texto) {
  if (!texto) return 0;
  const limpio = texto.replace(/\./g, '').replace(',', '.').replace(/[^0-9.-]/g, '');
  return parseFloat(limpio) || 0;
}

// Calcula el lunes y domingo de la semana anterior en formato DD/MM/YYYY
function obtenerFechasSemana() {
  const hoy = new Date();
  const dia = hoy.getDay() || 7;
  const lunesPasado = new Date(hoy);
  lunesPasado.setDate(hoy.getDate() - dia - 6);
  const domingoPasado = new Date(lunesPasado);
  domingoPasado.setDate(lunesPasado.getDate() + 6);

  const fmt = (d) =>
    `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
  return { desde: fmt(lunesPasado), hasta: fmt(domingoPasado) };
}

// Lee el código de 6 dígitos enviado por BETM3 a Gmail
async function obtenerCodigoBetm3DeGmail(timestampInicio) {
  const client = new ImapFlow({
    host: 'imap.gmail.com',
    port: 993,
    secure: true,
    auth: {
      user: process.env.GMAIL_USER,
      pass: process.env.GMAIL_APP_PASS
    },
    logger: false
  });

  await client.connect();
  try {
for (let intento = 1; intento <= 18; intento++) {
      console.log(`📧 Buscando código de BETM3 en Gmail (intento ${intento}/18)...`);
      const lock = await client.getMailboxLock('INBOX');
      try {
        await client.noop(); // Fuerza a Gmail a refrescar los correos recién llegados
        const total = client.mailbox.exists;
        if (total > 0) {
          const inicio = Math.max(1, total - 9);
          const mensajes = [];
          for await (const msg of client.fetch(`${inicio}:*`, { envelope: true, source: true })) {
            mensajes.push(msg);
          }
          mensajes.reverse();

          for (const msg of mensajes) {
            const fechaMsg = msg.envelope?.date ? new Date(msg.envelope.date).getTime() : 0;
            const remitente = JSON.stringify(msg.envelope?.from || '').toLowerCase();
            const asunto = (msg.envelope?.subject || '').toLowerCase();

            const esReciente = fechaMsg >= timestampInicio - 300000; // Margen de 5 minutos
            const esDeBetm3 =
              remitente.includes('betm3') ||
              asunto.includes('betm3') ||
              asunto.includes('código') ||
              asunto.includes('codigo') ||
              asunto.includes('verificaci');

            if (esReciente && esDeBetm3) {
              const parsed = await simpleParser(msg.source);
              const textoLimpio =
                (parsed.text || '') + ' ' + (parsed.html ? parsed.html.replace(/<[^>]+>/g, ' ') : '');
              const match = textoLimpio.match(/\b(\d{6})\b/);
              if (match) {
                console.log('✅ Código de 6 dígitos encontrado en Gmail.');
                return match[1];
              }
            }
          }
        }
      } finally {
        lock.release();
      }
      await new Promise((r) => setTimeout(r, 5000));
    }
    throw new Error('No llegó ningún correo de BETM3 con código de 6 dígitos en 90 segundos.');
  } finally {
    await client.logout();
  }
}

(async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();

  try {
    page.on('dialog', async d => {
  console.log('🚨 ALERTA DE BETM3:', d.message());
  await d.accept();
});
    // 1. Iniciar sesión en BETM3
    console.log('1. Entrando a BETM3...');
    await page.setViewportSize({ width: 1366, height: 768 });
    await page.goto('https://betm3.com/', { waitUntil: 'networkidle' });

    await page.locator('input[type="text"]:visible').first().fill(process.env.BETM3_USER || '');
    await page.locator('input[type="password"]:visible').first().fill(process.env.BETM3_PASS || '');

    const momentoLogin = Date.now();
// Escuchar qué responde el servidor de BETM3 al enviar el login
page.on('response', async res => {
   if (res.request().method() === 'POST') {
     const body = await res.text().catch(() => '');
     console.log(`📡 POST ${res.status()} -> ${res.url()} | RESPUESTA:`, body.slice(0, 300));
   }
 });
    console.log('1b. Haciendo clic en Ingresar...');
    const btnIngresar = page.locator('input[value*="Ingresar" i]:visible, button:has-text("Ingresar"):visible, a:has-text("Ingresar"):visible').first();
    await btnIngresar.click();

    // Esperar cambio de URL; si no cambia en 5s, forzar envío del formulario
    await page.waitForURL(url => url.href !== 'https://betm3.com/', { timeout: 5000 }).catch(async () => {
      console.log('1c. Reintentando envío de formulario...');
      await page.locator('input[type="password"]:visible').first().press('Enter');
      await page.waitForURL(url => url.href !== 'https://betm3.com/', { timeout: 10000 }).catch(() => {});
    });

    await page.waitForLoadState('networkidle').catch(() => {});

    // 1c. Resolver verificación en dos pasos si BETM3 la solicita
    if (page.url().includes('seguridad')) {
      console.log('🔐 BETM3 pidió verificación en dos pasos. Leyendo código desde Gmail...');
      const codigo = await obtenerCodigoBetm3DeGmail(momentoLogin);

      const inputsCodigo = page.locator('input:visible:not([type="checkbox"]):not([type="submit"]):not([type="button"])');
      const cantidadInputs = await inputsCodigo.count();
      if (cantidadInputs >= 6) {
        for (let i = 0; i < 6; i++) await inputsCodigo.nth(i).fill(codigo[i]);
      } else {
        await inputsCodigo.first().fill(codigo);
      }

      await page.locator('button:has-text("Verificar"):visible, input[value*="Verificar" i]:visible, a:has-text("Verificar"):visible').first().click();
      await page.waitForURL('**/pages/admin/**', { timeout: 20000 });
    }

    if (!page.url().includes('/pages/admin')) {
      const avisos = await page.locator('.swal2-popup, .modal.show, .alert, .toast, [role="alert"]').allInnerTexts().catch(() => []);
      console.log('⚠️ AVISOS EN PANTALLA:', avisos.join(' | ') || 'Ningún modal visible');
      throw new Error(`No se pudo entrar al panel. URL actual: ${page.url()}`);
    }
    console.log('✅ 2. Login exitoso. URL actual:', page.url());

// 2. Esperar a que desaparezca la pantalla de carga (#loader-wrapper)
    console.log('2a. Esperando que cargue el panel...');
    await page.locator('#loader-wrapper').waitFor({ state: 'hidden', timeout: 15000 }).catch(() => {});
    await page.waitForTimeout(1500);

    // Abrir menú lateral (≡) si Reportes no está visible
    const btnReportes = page.getByText('Reportes', { exact: false }).first();
    if (!(await btnReportes.isVisible())) {
      console.log('2b. Abriendo menú lateral (≡)...');
      await page.locator('button:has(i.fa-bars), button:has(.fa-bars), .navbar-toggler, a:has(i.fa-bars)').first().click({ force: true });
      await page.waitForTimeout(1000);
    }

    console.log('3. Entrando a Reportes -> General de Ventas...');
    await page.getByText('Reportes', { exact: false }).first().click({ force: true });
    await page.waitForTimeout(1000);
    await page.getByText('General de Ventas', { exact: false }).first().click({ force: true });
    await page.waitForTimeout(2500);

// 3. Esperar a que cargue la pestaña "General de Ventas" y colocar fechas
    const { desde, hasta } = obtenerFechasSemana();
    const fechaDesde = process.env.FECHA_DESDE || desde;
    const fechaHasta = process.env.FECHA_HASTA || hasta;
    console.log(`4. Consultando fechas: ${fechaDesde} al ${fechaHasta}...`);

    // Esperar a que aparezca el botón "En Pantalla" (confirma que abrió General de Ventas)
    const btnEnPantalla = page.getByRole('button', { name: /En Pantalla/i }).first();
    await btnEnPantalla.waitFor({ state: 'visible', timeout: 15000 });

    // Ubicar exactamente las casillas junto a "Fecha desde:" y "Fecha hasta:"
    const inputDesde = page.locator('text=Fecha desde').locator('..').locator('input').first();
    const inputHasta = page.locator('text=Fecha hasta').locator('..').locator('input').first();

// Actualizar las fechas usando un objeto Date real para bootstrap-datepicker
    await page.evaluate(({ desde, hasta }) => {
      const aFechaObj = (str) => {
        const [d, m, y] = str.split('/').map(Number);
        return new Date(y, m - 1, d);
      };

      const setFecha = (selector, valor) => {
        const el = document.querySelector(selector);
        if (!el) return;
        el.removeAttribute('readonly');
        const fechaObj = aFechaObj(valor);
        if (window.jQuery) {
          const $el = window.jQuery(el);
          if (typeof $el.datepicker === 'function') {
            $el.datepicker('setDate', fechaObj);
            $el.datepicker('update', fechaObj);
          }
          $el.val(valor).trigger('change').trigger('changeDate');
        } else {
          el.value = valor;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }
      };

      setFecha('input[name="fechaDesde"], .fechaDesde', desde);
      setFecha('input[name="fechaHasta"], .fechaHasta', hasta);
    }, { desde: fechaDesde, hasta: fechaHasta });

// Cerrar cualquier ventana emergente (modal de novedades) que bloquee la pantalla
    await page.evaluate(() => {
      document.querySelectorAll('.modal, .modal-backdrop').forEach(el => el.remove());
      document.body.classList.remove('modal-open');
    });

    await btnEnPantalla.click({ force: true });
    await page.waitForTimeout(4000);

    // 4. Extraer datos de VES y USD
    const monedas = [
      { tab: 'Bolivar - VES', codigo: 'VES' },
      { tab: 'Dolar - USD', codigo: 'USD' }
    ];

    const resultados = [];

    for (const mon of monedas) {
      const tabBtn = page.getByText(mon.tab, { exact: false }).first();
      if (await tabBtn.isVisible()) {
        await tabBtn.click();
        await page.waitForTimeout(1500);

        const filas = await page.locator('table:visible tbody tr').all();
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

    console.log(`✅ 5. Extraídos ${resultados.length} registros de BETM3.`);

    // 5. Guardar en Firebase
    const url = `${process.env.FIREBASE_DB_URL}/sincronizacion_betm3.json?auth=${process.env.FIREBASE_SECRET}`;
    const resp = await fetch(url, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ultimaActualizacion: new Date().toISOString(),
        registros: resultados
      })
    });

    if (!resp.ok) {
      throw new Error(`Error al guardar en Firebase: HTTP ${resp.status}`);
    }

    console.log('🚀 6. Datos guardados exitosamente en Firebase (/sincronizacion_betm3).');
  } catch (err) {
    console.error('❌ Error en el robot BETM3:', err);
    process.exit(1);
  } finally {
    await browser.close();
  }
})();
