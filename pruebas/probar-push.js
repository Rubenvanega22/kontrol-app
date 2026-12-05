// Pruebas de las notificaciones push y la ventana de 24 h — se ejecuta con: npm run probar-push
//
// NO llama a Twilio, a la base ni a los navegadores: Supabase y web-push van simulados.
//   1. El token de los botones: firmado, de un solo aviso y con vencimiento.
//   2. Qué dice cada notificación (rutina, pago, cita, mensaje programado, proyecto).
//   3. Respaldo: lo que WhatsApp no entregó sale por push una sola vez y no se reenvía.
//   4. El botón "Hecho" de la notificación marca la rutina.
//   5. La hora del "Responde cualquier cosa…" (22 h después, nunca de noche).

const assert = require('assert');
const path = require('path');
process.env.CRON_SECRET = 'secreto-de-prueba';
process.env.VAPID_PUBLIC_KEY = 'BPpub';
process.env.VAPID_PRIVATE_KEY = 'priv';

// ─── Supabase simulado ────────────────────────────────────────
const tablas = {};
const vaciar = () => Object.assign(tablas, { profiles: [], whatsapp_alerts: [], push_suscripciones: [], rutina_dias: [], rutinas: [], payments: [], events: [] });
vaciar();
function consulta(tabla) {
  const filtros = [];
  let op = 'select', datos = null, uno = false;
  const filas = () => tablas[tabla].filter(f => filtros.every(fn => fn(f)));
  const ejecutar = () => {
    let data;
    if (op === 'update') { data = filas(); data.forEach(f => Object.assign(f, datos)); }
    else if (op === 'delete') { data = filas(); tablas[tabla] = tablas[tabla].filter(f => !data.includes(f)); }
    else data = filas().map(f => (tabla === 'rutina_dias' ? { ...f, rutinas: tablas.rutinas.find(r => r.id === f.rutina_id) } : { ...f }));
    data = JSON.parse(JSON.stringify(data));
    return { data: uno ? data[0] || null : data, error: null };
  };
  const q = {
    select() { return q; }, update(d) { op = 'update'; datos = d; return q; }, delete() { op = 'delete'; return q; },
    eq(c, v) { filtros.push(f => f[c] === v); return q; }, neq(c, v) { filtros.push(f => f[c] !== v); return q; },
    is(c, v) { filtros.push(f => (f[c] ?? null) === v); return q; }, in(c, v) { filtros.push(f => v.includes(f[c])); return q; },
    order() { return q; }, limit() { return q; }, single() { uno = true; return q; }, maybeSingle() { uno = true; return q; },
    then(ok, mal) { return Promise.resolve(ejecutar()).then(ok, mal); }
  };
  return q;
}
const simular = (ruta, exports) => { const r = require.resolve(path.join(__dirname, '..', ruta)); require.cache[r] = { id: r, filename: r, loaded: true, exports }; };
simular('lib/supabase', { from: consulta, rpc: async () => ({ data: 0, error: null }) });

// ─── web-push simulado ────────────────────────────────────────
const enviadas = [];
let fallaCon = null;
const rutaWp = require.resolve('web-push');
require.cache[rutaWp] = { id: rutaWp, filename: rutaWp, loaded: true, exports: {
  setVapidDetails() {},
  async sendNotification(sub, cuerpo) {
    if (fallaCon) { const e = new Error('falla'); e.statusCode = fallaCon; throw e; }
    enviadas.push({ endpoint: sub.endpoint, ...JSON.parse(cuerpo) });
  }
} };

const P = require('../lib/push');
const { horaDelAvisoVentana } = require('../api/reminders-cron');

let pasadas = 0;
const prueba = async (nombre, fn) => {
  try { await fn(); pasadas++; console.log('  ✓', nombre); }
  catch (e) { console.error('  ✗', nombre, '\n', e.message); process.exitCode = 1; }
};

const U = 'u1', TEL = '+573000000000';
const HOY = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Bogota' });
function sembrar() {
  vaciar(); enviadas.length = 0; fallaCon = null;
  tablas.profiles.push({ id: U, telefono: TEL });
  tablas.push_suscripciones.push({ id: 1, user_id: U, endpoint: 'https://push.ejemplo/abc', p256dh: 'k', auth: 'a' });
  tablas.rutinas.push({ id: 7, user_id: U, nombre: 'Gimnasio', tipo: 'rutina' });
  tablas.rutina_dias.push({ rutina_id: 7, user_id: U, fecha: HOY, toma: 1, estado: null });
}
const itemGym = () => ({ tipo: 'rutina', rutina_id: 7, toma: 1, fecha: HOY, nombre: 'Gimnasio' });

(async () => {
  console.log('\n1. Token de los botones');
  await prueba('firmado: se lee igual y no se puede cambiar', async () => {
    const t = P.firmar({ u: U, a: 5, i: itemGym() });
    assert.deepStrictEqual(P.verificar(t).i, itemGym());
    const [cuerpo, sello] = t.split('.');
    const otro = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(cuerpo, 'base64url')), u: 'otro' })).toString('base64url');
    assert.strictEqual(P.verificar(`${otro}.${sello}`), null, 'otro usuario con la misma firma');
    assert.strictEqual(P.verificar('basura'), null);
    assert.strictEqual(P.verificar(''), null);
  });
  await prueba('vence a los 3 días', async () => {
    const t = P.firmar({ u: U });
    const real = Date.now;
    Date.now = () => real() + 3 * 24 * 3600 * 1000 + 1000;
    try { assert.strictEqual(P.verificar(t), null); } finally { Date.now = real; }
  });

  console.log('\n2. Qué dice cada notificación');
  await prueba('rutina, pago y cita traen sus botones y su pantalla', async () => {
    const [r] = P.notificacionesDe({ id: 1, tipo: 'rutina_aviso', items: [itemGym()] }, U);
    assert.strictEqual(r.titulo, '⏰ Gimnasio');
    assert.deepStrictEqual(r.acciones.map(a => a.title), ['✅ Hecho', '✖️ No hecho']);
    assert.strictEqual(r.url, '/?abrir=rutina');
    const [p] = P.notificacionesDe({ id: 2, tipo: 'pago_recordatorio', items: [{ tipo: 'pago', id: 9, nombre: 'Luz', detalle: '$ 80.000, vence hoy' }] }, U);
    assert.deepStrictEqual([p.titulo, p.cuerpo, p.url], ['🔔 Pago Luz', '$ 80.000, vence hoy. ¿Lo pagaste?', '/?abrir=pagos']);
    const [c] = P.notificacionesDe({ id: 3, tipo: 'recordatorio_1h', items: [{ tipo: 'actividad', id: 4, nombre: 'Masaje', detalle: 'a las 9:00 am' }] }, U);
    assert.strictEqual(c.url, '/?abrir=agenda');
    assert.strictEqual(c.acciones.length, 2);
  });
  await prueba('varios avisos juntos: una notificación por cada uno', async () => {
    const n = P.notificacionesDe({ id: 1, tipo: 'rutina_aviso', items: [itemGym(), { ...itemGym(), rutina_id: 8, nombre: 'Creatina' }] }, U);
    assert.deepStrictEqual(n.map(x => x.titulo), ['⏰ Gimnasio', '⏰ Creatina']);
    assert.notStrictEqual(n[0].tag, n[1].tag);
  });
  await prueba('mensaje programado: botón para abrir el chat; sin items, el texto del aviso', async () => {
    const [m] = P.notificacionesDe({ id: 5, tipo: 'mensaje_programado', mensaje: '⏰ *Hora de escribirle a Paola*\n«ya voy»\n\nToca para abrir su chat con el mensaje listo:\nhttps://wa.me/573001112233?text=ya%20voy' }, U);
    assert.deepStrictEqual([m.titulo, m.enlace, m.acciones[0].action], ['⏰ Hora de escribirle a Paola', 'https://wa.me/573001112233?text=ya%20voy', 'abrir']);
    assert.ok(!m.cuerpo.includes('wa.me'));
    const [a] = P.notificacionesDe({ id: 6, tipo: 'recordatorio_15min', mensaje: '🕐 *En 15 min:* Masaje a las 9:00 am' }, U);
    assert.deepStrictEqual([a.titulo, a.url, a.acciones], ['🕐 En 15 min: Masaje a las 9:00 am', '/?abrir=agenda', undefined]);
  });

  console.log('\n3. Respaldo de WhatsApp');
  await prueba('63016: sale por push una vez y queda "por_push" (no se reenvía por WhatsApp)', async () => {
    sembrar();
    const a = { id: 50, tipo: 'rutina_aviso', telefono: TEL, items: [itemGym()], mensaje: 'x', estado: 'fallido', push_at: null };
    tablas.whatsapp_alerts.push(a);
    assert.strictEqual(await P.pushDeAvisos([a]), 1);
    assert.strictEqual(enviadas.length, 1);
    assert.strictEqual(tablas.whatsapp_alerts[0].estado, 'por_push');
    assert.strictEqual(await P.pushDeAvisos([a]), 0, 'Twilio avisa el fallo dos veces: no se repite');
    assert.strictEqual(enviadas.length, 1);
  });
  await prueba('push siempre: el aviso entregado por WhatsApp sigue como estaba', async () => {
    sembrar();
    const a = { id: 51, tipo: 'pago_recordatorio', telefono: TEL, items: [{ tipo: 'pago', id: 9, nombre: 'Luz' }], estado: 'aceptado', push_at: null };
    tablas.whatsapp_alerts.push(a);
    assert.strictEqual(await P.pushDeAvisos([a], { porFallo: false }), 1);
    assert.strictEqual(tablas.whatsapp_alerts[0].estado, 'aceptado');
  });
  await prueba('sin aparato o con el permiso quitado (410) no se marca, y la suscripción se borra', async () => {
    sembrar();
    fallaCon = 410;
    const a = { id: 52, tipo: 'rutina_aviso', telefono: TEL, items: [itemGym()], estado: 'fallido', push_at: null };
    tablas.whatsapp_alerts.push(a);
    assert.strictEqual(await P.pushDeAvisos([a]), 0);
    assert.strictEqual(tablas.push_suscripciones.length, 0);
    assert.strictEqual(tablas.whatsapp_alerts[0].estado, 'fallido', 'queda para reenviarse por WhatsApp');
    assert.strictEqual(tablas.whatsapp_alerts[0].push_at, null);
  });
  await prueba('el "Responde cualquier cosa" y la renovación nunca salen por push', async () => {
    sembrar();
    const a = { id: 53, tipo: 'ventana_recordatorio', telefono: TEL, mensaje: 'x', estado: 'fallido', push_at: null };
    tablas.whatsapp_alerts.push(a);
    assert.strictEqual(await P.pushDeAvisos([a]), 0);
    assert.strictEqual(enviadas.length, 0);
  });

  console.log('\n4. Botón de la notificación');
  await prueba('"Hecho" marca la rutina; repetirlo no cambia nada', async () => {
    sembrar();
    tablas.whatsapp_alerts.push({ id: 60, respondidos: [] });
    const api = require('../api/push');
    const llamar = async body => {
      let status = 200, json = null;
      await api({ method: 'POST', body, headers: {} }, { status(s) { status = s; return this; }, json(j) { json = j; return this; } });
      return { status, json };
    };
    const token = P.firmar({ u: U, a: 60, i: itemGym() });
    let r = await llamar({ accion: 'responder', token, r: '1' });
    assert.ok(r.json.texto.startsWith('✅ Gimnasio hecho'), JSON.stringify(r));
    assert.strictEqual(tablas.rutina_dias[0].estado, 'hecha');
    r = await llamar({ accion: 'responder', token, r: '2' });
    assert.strictEqual(r.json.texto, 'Gimnasio: ya estaba respondido.');
    assert.strictEqual(tablas.rutina_dias[0].estado, 'hecha');
    r = await llamar({ accion: 'responder', token: token + 'x', r: '1' });
    assert.strictEqual(r.status, 400);
    r = await llamar({ accion: 'estado' });
    assert.strictEqual(r.status, 401, 'sin sesión solo se puede responder con token');
  });

  console.log('\n5. Hora del "Responde cualquier cosa…"');
  const col = s => new Date(`${s}-05:00`).getTime();
  const enCol = ms => new Date(ms - 5 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ');
  await prueba('22 h después del último mensaje', async () => {
    assert.strictEqual(enCol(horaDelAvisoVentana(col('2026-12-05T10:00:00'))), '2026-12-06 08:00');
    assert.strictEqual(enCol(horaDelAvisoVentana(col('2026-12-05T20:30:00'))), '2026-12-06 18:30');
  });
  await prueba('si caería de noche, sale antes a las 9:30 pm', async () => {
    assert.strictEqual(enCol(horaDelAvisoVentana(col('2026-12-05T05:00:00'))), '2026-12-05 21:30', '3 am → 9:30 pm');
    assert.strictEqual(enCol(horaDelAvisoVentana(col('2026-12-05T01:00:00'))), '2026-12-05 21:30', '11 pm → 9:30 pm');
    assert.strictEqual(enCol(horaDelAvisoVentana(col('2026-12-05T08:30:00'))), '2026-12-06 06:30');
  });

  console.log(`\n${pasadas} pruebas pasaron${process.exitCode ? ' (HAY FALLOS)' : ''}.`);
})();
