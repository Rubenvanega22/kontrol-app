// Pruebas de las plantillas de WhatsApp (fase 2) — se ejecuta con: npm run probar-plantillas
//
// NO llama a Meta ni a la base: Meta y Supabase van simulados.
//   1. Cada aviso lleva su plantilla, con los textos reales que arma el cron.
//   2. Los datos van en una sola línea (Meta no acepta saltos de línea).
//   3. Dentro de 24 h mensaje normal; fuera, plantilla; si Meta dice "fuera de la ventana", plantilla.
//   4. Estados de Meta: entregado, reintento con plantilla (131047) y notificación si falla.

const assert = require('assert');
const path = require('path');

// ─── Supabase simulado: solo whatsapp_alerts, con eq/neq/select/update ───
const alertas = [];
function consulta(tabla) {
  const filtros = [];
  let cambios = null;
  const q = {
    select() { return q; },
    update(c) { cambios = c; return q; },
    eq(c, v) { filtros.push(f => f[c] === v); return q; },
    neq(c, v) { filtros.push(f => f[c] !== v); return q; },
    then(ok, mal) {
      const filas = (tabla === 'whatsapp_alerts' ? alertas : []).filter(f => filtros.every(fn => fn(f)));
      if (cambios) filas.forEach(f => Object.assign(f, cambios));
      return Promise.resolve({ data: filas.map(f => ({ ...f })), error: null }).then(ok, mal);
    }
  };
  return q;
}
const stub = (rel, exp) => { const p = require.resolve(path.join(__dirname, rel)); require.cache[p] = { id: p, filename: p, loaded: true, exports: exp }; };
stub('../lib/supabase.js', { from: consulta });

// ─── Meta simulado ────────────────────────────────────────────
const enviados = [];
let respuestaTexto = { id: 'wamid.TEXTO', codigo: null };
const salientes = {};
const MetaReal = { FUERA_DE_VENTANA: '131047' };
const ventanaAbierta = (t, ahora = Date.now()) => !!t && ahora - new Date(t).getTime() < 24 * 3600 * 1000 - 10 * 60 * 1000;
stub('../lib/wa-meta.js', {
  ...MetaReal, ventanaAbierta, metaActivo: () => true, PREFIJO: 'meta:',
  enviarTexto: async (tel, texto) => { enviados.push({ tipo: 'texto', tel, texto }); return respuestaTexto; },
  enviarPlantilla: async (tel, p, texto) => { enviados.push({ tipo: 'plantilla', tel, p, texto }); return { id: 'wamid.PLANTILLA', codigo: null }; },
  saliente: async (id) => salientes[id] || null
});
const pushes = [];
stub('../lib/push.js', { pushDeAvisos: async (filas) => { pushes.push(...filas); return filas.length; } });
stub('../api/whatsapp.js', { atenderMensaje: async () => {} });
stub('../lib/auth.js', { esSistema: () => true });
stub('../lib/whatsapp-estado.js', { STATUS_URL: 'x', MAX_INTENTOS: 3 });
stub('../lib/avisos-flujo.js', { armarEnvios: async () => [] });
const fnPath = require.resolve('@vercel/functions');
require.cache[fnPath] = { id: fnPath, filename: fnPath, loaded: true, exports: { waitUntil: () => {} } };

const P = require('../lib/wa-plantillas');
const { enviarPorMeta } = require('../api/send-whatsapp');
const { atenderEstado } = require('../api/wa-meta');

let ok = 0;
async function prueba(nombre, fn) {
  try { await fn(); ok++; console.log('  ✓', nombre); }
  catch (e) { console.error('  ✗', nombre, '\n   ', e.message); process.exitCode = 1; }
}
const sinSaltos = (p) => p.datos.forEach(d => { assert.ok(!/[\n\t]/.test(d), 'dato con salto: ' + d); assert.ok(!/ {4,}/.test(d)); });
const envio = (a, extra = {}) => ({ alertas: [a], texto: null, grupo: null, ...extra });

(async () => {
  console.log('1. Cada aviso con su plantilla');
  await prueba('rutina: el nombre de la rutina', () => {
    const p = P.plantillaPara(envio({ tipo: 'rutina_aviso', mensaje: '⏰ Es hora de *Gimnasio*', items: [{ tipo: 'rutina', nombre: 'Gimnasio' }] }));
    assert.deepStrictEqual(p, { nombre: 'kontrol_rutina', datos: ['Gimnasio'] });
  });
  await prueba('pago: nombre, valor y cuándo (vence hoy y vencido)', () => {
    const hoy = P.plantillaPara(envio({ tipo: 'pago_recordatorio', mensaje: '🔔 *Internet* por $ 95.000 vence hoy.\n📝 Nota: Claro\n\n¿Lo pagaste?\n\n1️⃣ Sí, ya está pagado\n2️⃣ No, lo aplazaré' }));
    assert.strictEqual(hoy.nombre, 'kontrol_pago');
    assert.deepStrictEqual(hoy.datos, ['Internet', '$ 95.000', 'vence hoy']);
    const viejo = P.plantillaPara(envio({ tipo: 'pago_recordatorio', mensaje: '🔔 *Arriendo* por $ 1.200.000 venció el 2026-12-01 y sigue pendiente.\n\n¿Lo pagaste?' }));
    assert.deepStrictEqual(viejo.datos, ['Arriendo', '$ 1.200.000', 'venció el 2026-12-01 y sigue pendiente']);
  });
  await prueba('cita: 15 min, 1 hora con su pregunta y resumen de las 8 am en una línea', () => {
    const quince = P.plantillaPara(envio({ tipo: 'recordatorio_15min', mensaje: '🕐 *Faltan 15 min:* 3:00 p. m. Cita médica' }));
    assert.strictEqual(quince.nombre, 'kontrol_cita');
    assert.strictEqual(quince.datos[0], '*Faltan 15 min:* 3:00 p. m. Cita médica');
    const hora = P.plantillaPara(envio({ tipo: 'recordatorio_1h', mensaje: '⏰ *Falta 1 hora:* 4:00 p. m. Reunión\n\n¿Necesitas recordatorio de salida?\n1. Sí, avísame 15 min antes\n2. No es necesario' }));
    sinSaltos(hora);
    assert.ok(hora.datos[0].includes('1. Sí, avísame 15 min antes · 2. No es necesario'));
    const agenda = P.plantillaPara(envio({ tipo: 'recordatorio_agenda', mensaje: 'Hola Ana, aquí tus recordatorios de Kontrol:\n\n📅 *Hoy:*\n• 9:00 a. m. Gimnasio\n• 2:00 p. m. Médico' }));
    sinSaltos(agenda);
    assert.ok(agenda.datos[0].includes('9:00 a. m. Gimnasio · 2:00 p. m. Médico'));
  });
  await prueba('mensaje programado: contacto y enlace en el botón', () => {
    const p = P.plantillaPara(envio({ tipo: 'mensaje_programado', mensaje: '⏰ *Hora de escribirle a Mamá*\n«Feliz día»\n\nToca para abrir su chat con el mensaje listo:\nhttps://wa.me/573001112233?text=Feliz%20d%C3%ADa' }));
    assert.strictEqual(p.nombre, 'kontrol_mensaje_programado');
    assert.deepStrictEqual(p.datos, ['Mamá']);
    assert.strictEqual(p.url, '573001112233?text=Feliz%20d%C3%ADa');
  });
  await prueba('mensaje programado sin número del contacto → recordatorio con el aviso completo', () => {
    const p = P.plantillaPara(envio({ tipo: 'mensaje_programado', mensaje: '⏰ *Hora de escribirle a Mamá*\n\nYa no tengo su número.' }));
    assert.strictEqual(p.nombre, 'kontrol_recordatorio');
    assert.deepStrictEqual(p.datos, ['*Hora de escribirle a Mamá* · Ya no tengo su número.']);
  });
  await prueba('resumen de las 8 pm en una línea', () => {
    const p = P.plantillaPara(envio({ tipo: 'rutina_resumen', mensaje: '🌙 Te falta marcar hoy:\n• Gimnasio\n• Leer\n\nResponde de una vez, por ejemplo: A1 B2' }));
    assert.strictEqual(p.nombre, 'kontrol_resumen_noche');
    sinSaltos(p);
    assert.strictEqual(p.datos[0], 'Te falta marcar hoy: Gimnasio · Leer · Responde de una vez, por ejemplo: A1 B2');
  });
  await prueba('varios avisos juntos o atrasados → recordatorio con el texto completo y sus letras', () => {
    const texto = '🔔 Tenías 2 avisos pendientes:\nA. Gimnasio\nB. Internet por $ 95.000, vence hoy\n\nResponde con la letra y el número, por ejemplo: A1 B2';
    const p = P.plantillaPara({ alertas: [{ tipo: 'rutina_aviso' }, { tipo: 'pago_recordatorio' }], grupo: [{ nombre: 'Gimnasio' }, { nombre: 'Internet' }] }, texto);
    assert.strictEqual(p.nombre, 'kontrol_recordatorio');
    sinSaltos(p);
    assert.strictEqual(p.datos[0], 'Tenías 2 avisos pendientes: A. Gimnasio · B. Internet por $ 95.000, vence hoy · Responde con la letra y el número, por ejemplo: A1 B2');
  });
  await prueba('otro tipo (límite de pago) → recordatorio con el aviso, sin el emoji inicial', () => {
    const p = P.plantillaPara(envio({ tipo: 'limite_pago', mensaje: '⚠️ *Llevas el 80 % de tu límite* de tarjeta\nDetalle' }));
    assert.deepStrictEqual(p, { nombre: 'kontrol_recordatorio', datos: ['*Llevas el 80 % de tu límite* de tarjeta · Detalle'] });
  });
  await prueba('sin texto no manda un dato vacío (Meta lo rechaza)', () => {
    assert.deepStrictEqual(P.plantillaPara({ alertas: [{}, {}] }).datos, ['tienes un aviso pendiente']);
  });

  console.log('2. Datos y definiciones');
  await prueba('un dato largo se corta y no lleva saltos', () => {
    const d = P.aplanar('a\n'.repeat(1000));
    assert.ok(d.length <= 700 && !d.includes('\n'));
  });
  await prueba('las 6 plantillas, utilidad, español, sin kontrol_ventana', () => {
    const nombres = Object.keys(P.PLANTILLAS);
    assert.strictEqual(nombres.length, 6);
    assert.ok(!nombres.includes('kontrol_ventana'));
    for (const n of nombres) {
      const d = P.definicion(n);
      assert.strictEqual(d.category, 'UTILITY'); assert.strictEqual(d.language, 'es');
      const cuerpo = d.components[0].text;
      // Meta cuenta "{{1}}." como terminar en variable: la puntuación no basta.
      const sinPuntuacion = cuerpo.replace(/[\s.,;:!?¡¿]+$/, '').replace(/^[\s¡¿]+/, '');
      assert.ok(!sinPuntuacion.startsWith('{{') && !sinPuntuacion.endsWith('}}'), n + ': empieza o termina en variable');
      const vars = (cuerpo.match(/\{\{\d\}\}/g) || []).length;
      assert.strictEqual(d.components[0].example.body_text[0].length, vars, n + ': ejemplos');
    }
  });
  await prueba('envío: botón de enlace; sin botón cuando no lleva enlace', () => {
    const url = P.componentesDeEnvio({ datos: ['Mamá'], url: '57300?text=Hola' });
    assert.deepStrictEqual(url[1], { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: '57300?text=Hola' }] });
    assert.strictEqual(P.componentesDeEnvio({ datos: ['Gimnasio'] }).length, 1);
  });
  await prueba('ninguna plantilla anuncia avisos para ir a verlos (Meta lo clasifica como marketing)', () => {
    for (const [n, p] of Object.entries(P.PLANTILLAS)) assert.ok(!/ver avisos|sin revisar/i.test(p.cuerpo) && !p.botonRespuesta, n);
  });

  await prueba('botón del mensaje programado: enlace de Kontrol, no wa.me (Meta lo prohíbe)', () => {
    const b = P.definicion('kontrol_mensaje_programado').components[1].buttons[0];
    assert.strictEqual(b.url, 'https://kontrol-app-eight.vercel.app/m/{{1}}');
    assert.ok(!b.example[0].includes('wa.me'));
  });
  await prueba('/m/ redirige al chat con el mensaje; número inválido → 400', () => {
    const abrir = require('../api/abrir-chat');
    const res = () => ({ statusCode: 0, h: {}, setHeader(k, v) { this.h[k] = v; }, end() {} });
    const r1 = res(); abrir({ query: { n: '573001112233', text: 'Feliz día' } }, r1);
    assert.strictEqual(r1.statusCode, 302);
    assert.strictEqual(r1.h.Location, 'https://wa.me/573001112233?text=Feliz%20d%C3%ADa');
    const r2 = res(); abrir({ query: { n: 'evil.com' } }, r2);
    assert.strictEqual(r2.statusCode, 400);
  });

  console.log('3. Normal o plantilla');
  const aviso = { tipo: 'rutina_aviso', mensaje: '⏰ Es hora de *Gimnasio*', items: [{ tipo: 'rutina', nombre: 'Gimnasio' }] };
  await prueba('escribió hace 2 h → mensaje normal', async () => {
    enviados.length = 0; respuestaTexto = { id: 'wamid.TEXTO', codigo: null };
    const id = await enviarPorMeta(envio(aviso), 'texto completo', '+573001112233', new Date(Date.now() - 2 * 3600e3).toISOString());
    assert.strictEqual(id, 'wamid.TEXTO');
    assert.deepStrictEqual(enviados.map(e => e.tipo), ['texto']);
  });
  await prueba('escribió hace 30 h → plantilla directa', async () => {
    enviados.length = 0;
    const id = await enviarPorMeta(envio(aviso), 'texto completo', '+573001112233', new Date(Date.now() - 30 * 3600e3).toISOString());
    assert.strictEqual(id, 'wamid.PLANTILLA');
    assert.deepStrictEqual(enviados.map(e => e.tipo), ['plantilla']);
    assert.strictEqual(enviados[0].p.nombre, 'kontrol_rutina');
    assert.strictEqual(enviados[0].texto, 'texto completo');
  });
  await prueba('23 h 55 min → ya cuenta como cerrada (margen) → plantilla', async () => {
    enviados.length = 0;
    await enviarPorMeta(envio(aviso), 't', '+573001112233', new Date(Date.now() - (24 * 60 - 5) * 60e3).toISOString());
    assert.deepStrictEqual(enviados.map(e => e.tipo), ['plantilla']);
  });
  await prueba('Meta rechaza el normal por la ventana (131047) → reintenta con plantilla', async () => {
    enviados.length = 0; respuestaTexto = { id: null, codigo: '131047' };
    const id = await enviarPorMeta(envio(aviso), 't', '+573001112233', new Date(Date.now() - 3600e3).toISOString());
    assert.strictEqual(id, 'wamid.PLANTILLA');
    assert.deepStrictEqual(enviados.map(e => e.tipo), ['texto', 'plantilla']);
  });
  await prueba('otro error en el normal → no gasta plantilla (reintenta la cola)', async () => {
    enviados.length = 0; respuestaTexto = { id: null, codigo: '131000' };
    const id = await enviarPorMeta(envio(aviso), 't', '+573001112233', new Date(Date.now() - 3600e3).toISOString());
    assert.strictEqual(id, null);
    assert.deepStrictEqual(enviados.map(e => e.tipo), ['texto']);
  });

  console.log('4. Estados de Meta');
  await prueba('entregado → el aviso queda entregado', async () => {
    alertas.length = 0;
    alertas.push({ id: 1, twilio_sid: 'wamid.A', estado: 'aceptado', tipo: 'rutina_aviso', mensaje: 'x', telefono: '+57300' });
    await atenderEstado({ id: 'wamid.A', status: 'delivered' });
    assert.strictEqual(alertas[0].estado, 'entregado');
  });
  await prueba('falló 131047 siendo normal → sale como plantilla y apunta al nuevo id', async () => {
    alertas.length = 0; enviados.length = 0; pushes.length = 0;
    alertas.push({ id: 2, twilio_sid: 'wamid.B', estado: 'aceptado', tipo: 'rutina_aviso', mensaje: '⏰ Es hora de *Leer*', items: [{ tipo: 'rutina', nombre: 'Leer' }], telefono: '+57300' });
    salientes['wamid.B'] = { texto: '⏰ Es hora de *Leer*', plantilla: null };
    await atenderEstado({ id: 'wamid.B', status: 'failed', errors: [{ code: 131047 }] });
    assert.strictEqual(enviados[0].p.nombre, 'kontrol_rutina');
    assert.strictEqual(alertas[0].twilio_sid, 'wamid.PLANTILLA');
    assert.strictEqual(pushes.length, 0);
  });
  await prueba('falló una plantilla → fallido y notificación de respaldo', async () => {
    alertas.length = 0; enviados.length = 0; pushes.length = 0;
    alertas.push({ id: 3, twilio_sid: 'wamid.C', estado: 'aceptado', tipo: 'pago_recordatorio', mensaje: 'x', telefono: '+57300' });
    salientes['wamid.C'] = { texto: 'x', plantilla: 'kontrol_pago' };
    await atenderEstado({ id: 'wamid.C', status: 'failed', errors: [{ code: 131026 }] });
    assert.strictEqual(alertas[0].estado, 'fallido');
    assert.strictEqual(pushes.length, 1);
    assert.strictEqual(enviados.length, 0);
  });
  await prueba('estado de una respuesta del bot (no es aviso) → no hace nada', async () => {
    alertas.length = 0; pushes.length = 0;
    await atenderEstado({ id: 'wamid.Z', status: 'delivered' });
    assert.strictEqual(pushes.length, 0);
  });

  console.log(`\n${ok} pruebas bien${process.exitCode ? ', con fallas' : ''}`);
})();
