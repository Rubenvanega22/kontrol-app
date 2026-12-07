// Pruebas del WhatsApp de Meta — se ejecuta con: npm run probar-wa-meta
//
// NO llama a Meta ni a la base: Supabase y el bot van simulados.
//   1. Leer el webhook: texto, foto, audio, ubicación, botón, respuesta citada.
//   2. Solo el número de Kontrol: lo de otro número (Casa 50) se ignora.
//   3. Firma: sin firma o con firma mala se rechaza.
//   4. El webhook: verificación de Meta, mensaje repetido atendido una sola vez.

const assert = require('assert');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');

process.env.WA_PHONE_ID = '1436067562919215';
process.env.WA_APP_SECRET = 'secreto-de-prueba';
process.env.WA_VERIFY_TOKEN = 'token-de-prueba';

// ─── Simulados: Supabase, el bot y waitUntil ──────────────────
const vistos = new Set();
const salientes = [];
const supabase = {
  from(tabla) {
    return {
      insert: async (fila) => {
        if (tabla === 'whatsapp_entrantes') {
          if (vistos.has(fila.wamid)) return { error: { code: '23505', message: 'duplicado' } };
          vistos.add(fila.wamid); return { error: null };
        }
        if (tabla === 'whatsapp_salientes') { salientes.push(fila); return { error: null }; }
        return { error: null };
      },
      select: () => ({ eq: (_c, v) => ({ maybeSingle: async () => ({ data: salientes.find(s => s.wamid === v) || null, error: null }) }) })
    };
  }
};
const atendidos = [];
const pendientes = [];
const stub = (rel, exp) => { const p = require.resolve(path.join(__dirname, rel)); require.cache[p] = { id: p, filename: p, loaded: true, exports: exp }; };
stub('../lib/supabase.js', supabase);
stub('../api/whatsapp.js', { atenderMensaje: async (m) => { atendidos.push(m); } });
const fnPath = require.resolve('@vercel/functions');
require.cache[fnPath] = { id: fnPath, filename: fnPath, loaded: true, exports: { waitUntil: (p) => pendientes.push(p) } };

const Meta = require('../lib/wa-meta');
const handler = require('../api/wa-meta');

let ok = 0;
async function prueba(nombre, fn) {
  try { await fn(); ok++; console.log('  ✓', nombre); }
  catch (e) { console.error('  ✗', nombre, '\n   ', e.message); process.exitCode = 1; }
}

const webhook = (mensajes, phoneId = '1436067562919215', statuses) => ({
  object: 'whatsapp_business_account',
  entry: [{ id: 'WABA', changes: [{ field: 'messages', value: {
    messaging_product: 'whatsapp', metadata: { display_phone_number: '573017160646', phone_number_id: phoneId },
    contacts: [{ wa_id: '573001112233', profile: { name: 'Ana' } }], messages: mensajes, ...(statuses ? { statuses } : {})
  } }] }]
});
const msg = (extra) => ({ from: '573001112233', id: 'wamid.' + Math.random().toString(36).slice(2), timestamp: '1765000000', ...extra });

function peticion(metodo, { cuerpo, firma, query } = {}) {
  const crudo = cuerpo ? Buffer.from(JSON.stringify(cuerpo)) : Buffer.alloc(0);
  const req = Readable.from(cuerpo ? [crudo] : []);
  req.method = metodo; req.query = query || {};
  req.headers = firma === undefined
    ? { 'x-hub-signature-256': 'sha256=' + crypto.createHmac('sha256', 'secreto-de-prueba').update(crudo).digest('hex') }
    : (firma ? { 'x-hub-signature-256': firma } : {});
  const res = { code: null, body: null, setHeader() {}, status(c) { this.code = c; return this; }, send(b) { this.body = b; return this; }, end() { return this; } };
  return { req, res };
}
async function llamar(metodo, opciones) {
  const { req, res } = peticion(metodo, opciones);
  await handler(req, res);
  await Promise.all(pendientes.splice(0));
  return res;
}

(async () => {
  console.log('1. Leer el webhook');
  await prueba('texto, con el número con + y canal meta', () => {
    const { mensajes } = Meta.leerWebhook(webhook([msg({ type: 'text', text: { body: '  hola  ' } })]));
    assert.strictEqual(mensajes.length, 1);
    assert.strictEqual(mensajes[0].from, 'meta:+573001112233');
    assert.strictEqual(mensajes[0].text, 'hola');
    assert.strictEqual(mensajes[0].numMedia, 0);
  });
  await prueba('foto con texto: id de Meta como referencia', () => {
    const [m] = Meta.leerWebhook(webhook([msg({ type: 'image', image: { id: '999', mime_type: 'image/jpeg', caption: 'dónde compro esto' } })])).mensajes;
    assert.strictEqual(m.numMedia, 1);
    assert.strictEqual(m.mediaUrl, 'meta:999');
    assert.strictEqual(m.mediaCt, 'image/jpeg');
    assert.strictEqual(m.text, 'dónde compro esto');
  });
  await prueba('nota de voz', () => {
    const [m] = Meta.leerWebhook(webhook([msg({ type: 'audio', audio: { id: '555', mime_type: 'audio/ogg; codecs=opus', voice: true } })])).mensajes;
    assert.strictEqual(m.mediaUrl, 'meta:555');
    assert.ok(m.mediaCt.startsWith('audio/'));
  });
  await prueba('ubicación con nombre y dirección', () => {
    const [m] = Meta.leerWebhook(webhook([msg({ type: 'location', location: { latitude: 4.65, longitude: -74.05, name: 'Parque', address: 'Cra 7' } })])).mensajes;
    assert.strictEqual(m.messageType, 'location');
    assert.strictEqual(m.lat, 4.65); assert.strictEqual(m.lng, -74.05);
    assert.strictEqual(m.label, 'Parque'); assert.strictEqual(m.address, 'Cra 7');
  });
  await prueba('respuesta citada trae el id del mensaje citado', () => {
    const [m] = Meta.leerWebhook(webhook([msg({ type: 'text', text: { body: '1' }, context: { from: '573017160646', id: 'wamid.CITADO' } })])).mensajes;
    assert.strictEqual(m.citadoSid, 'wamid.CITADO');
  });
  await prueba('botón de plantilla cuenta como texto', () => {
    const [m] = Meta.leerWebhook(webhook([msg({ type: 'button', button: { text: 'Ver avisos', payload: 'ver' } })])).mensajes;
    assert.strictEqual(m.text, 'Ver avisos');
  });
  await prueba('una reacción se descarta', () => {
    const { mensajes } = Meta.leerWebhook(webhook([msg({ type: 'reaction', reaction: { message_id: 'x', emoji: '👍' } })]));
    assert.strictEqual(mensajes.length, 0);
  });

  console.log('2. Solo el número de Kontrol');
  await prueba('lo de otro número (Casa 50) se ignora', () => {
    const r = Meta.leerWebhook(webhook([msg({ type: 'text', text: { body: 'hola' } })], '111111111111111'));
    assert.strictEqual(r.mensajes.length, 0);
    assert.strictEqual(r.ajenos, 1);
  });
  await prueba('el webhook no atiende mensajes de otro número', async () => {
    atendidos.length = 0;
    const res = await llamar('POST', { cuerpo: webhook([msg({ type: 'text', text: { body: 'hola' } })], '111111111111111') });
    assert.strictEqual(res.code, 200);
    assert.strictEqual(atendidos.length, 0);
  });

  console.log('3. Firma');
  await prueba('sin firma → 403', async () => {
    const res = await llamar('POST', { cuerpo: webhook([msg({ type: 'text', text: { body: 'hola' } })]), firma: null });
    assert.strictEqual(res.code, 403);
  });
  await prueba('firma de otro secreto → 403', async () => {
    const res = await llamar('POST', { cuerpo: webhook([msg({ type: 'text', text: { body: 'hola' } })]), firma: 'sha256=' + 'a'.repeat(64) });
    assert.strictEqual(res.code, 403);
  });

  console.log('4. Webhook');
  await prueba('verificación de Meta devuelve el challenge', async () => {
    const res = await llamar('GET', { query: { 'hub.mode': 'subscribe', 'hub.verify_token': 'token-de-prueba', 'hub.challenge': '12345' } });
    assert.strictEqual(res.code, 200); assert.strictEqual(res.body, '12345');
  });
  await prueba('verificación con token malo → 403', async () => {
    const res = await llamar('GET', { query: { 'hub.mode': 'subscribe', 'hub.verify_token': 'otro', 'hub.challenge': '1' } });
    assert.strictEqual(res.code, 403);
  });
  await prueba('mensaje válido se atiende; repetido por Meta, una sola vez', async () => {
    atendidos.length = 0;
    const cuerpo = webhook([msg({ id: 'wamid.UNO', type: 'text', text: { body: 'hola' } })]);
    assert.strictEqual((await llamar('POST', { cuerpo })).code, 200);
    assert.strictEqual((await llamar('POST', { cuerpo })).code, 200);
    assert.strictEqual(atendidos.length, 1);
    assert.strictEqual(atendidos[0].from, 'meta:+573001112233');
  });
  await prueba('texto citado sale de lo guardado al enviar', async () => {
    salientes.push({ wamid: 'wamid.BOT', telefono: '+573001112233', texto: '¿Es por Gimnasio?' });
    assert.strictEqual(await Meta.textoSaliente('wamid.BOT'), '¿Es por Gimnasio?');
  });

  console.log(`\n${ok} pruebas bien${process.exitCode ? ', con fallas' : ''}`);
})();
