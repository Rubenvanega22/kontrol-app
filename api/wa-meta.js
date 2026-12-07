// /api/wa-meta.js — Webhook de WhatsApp de Meta (Cloud API) para el número de Kontrol.
//
//   GET  → verificación de Meta al conectar el webhook (hub.verify_token = WA_VERIFY_TOKEN).
//   POST → mensajes y estados de entrega. Se rechaza lo que no traiga una firma válida
//          (X-Hub-Signature-256 con WA_APP_SECRET). Solo se atiende el número WA_PHONE_ID:
//          el portafolio Syspro tiene otros números (Casa 50) que no son de este bot.
//
// Meta reenvía lo que no se confirme rápido: se responde 200 de una vez y el bot sigue
// trabajando con waitUntil. whatsapp_entrantes evita atender dos veces el mismo mensaje.
const { waitUntil } = require('@vercel/functions');
const Meta = require('../lib/wa-meta');
const { atenderMensaje } = require('./whatsapp');
const supabase = require('../lib/supabase');
const { plantillaPara } = require('../lib/wa-plantillas');
const { pushDeAvisos } = require('../lib/push');

async function cuerpoCrudo(req) {
  const partes = [];
  for await (const parte of req) partes.push(Buffer.isBuffer(parte) ? parte : Buffer.from(parte));
  return Buffer.concat(partes);
}

async function procesar(mensajes, estados) {
  for (const m of mensajes) {
    if (!(await Meta.esNuevo(m.wamid))) { console.log('[wa-meta] repetido, se ignora'); continue; }
    try { await atenderMensaje(m); }
    catch (e) { console.error('[wa-meta] atender:', e.message, e.stack); }
  }
  for (const s of estados) {
    try { await atenderEstado(s); }
    catch (e) { console.error('[wa-meta] estado:', e.message); }
  }
}

// Estado de entrega de un mensaje del bot. Solo importan los avisos (whatsapp_alerts.twilio_sid
// guarda el id de Meta). Entregado/leído → 'entregado'. Fallido por estar fuera de las 24 h
// (131047) siendo mensaje normal → se reenvía como plantilla. Otro fallo → notificación.
async function atenderEstado(s) {
  if (!['delivered', 'read', 'failed'].includes(s.status) || !s.id) return;
  const buscar = () => supabase.from('whatsapp_alerts')
    .select('id, tipo, mensaje, items, grupo, telefono, estado, created_at').eq('twilio_sid', s.id);
  let { data: filas, error } = await buscar();
  // Un fallo puede llegar antes de que send-whatsapp guarde el id: se espera un momento.
  if (!error && !filas?.length && s.status === 'failed') {
    await new Promise(r => setTimeout(r, 1500));
    ({ data: filas, error } = await buscar());
  }
  if (error) { console.error('[wa-meta] buscar aviso:', error.message); return; }
  if (!filas?.length) return; // respuesta del bot, no un aviso

  if (s.status !== 'failed') {
    await supabase.from('whatsapp_alerts').update({ estado: 'entregado', enviado: true, error_code: null })
      .eq('twilio_sid', s.id).neq('estado', 'entregado');
    return;
  }

  const codigo = String((s.errors || [])[0]?.code || '');
  if (codigo === Meta.FUERA_DE_VENTANA) {
    const guardado = await Meta.saliente(s.id);
    if (guardado && !guardado.plantilla) {
      const texto = guardado.texto || filas[0].mensaje;
      const p = plantillaPara({ alertas: filas, grupo: filas[0].grupo }, texto);
      const r = await Meta.enviarPlantilla(filas[0].telefono, p, texto);
      if (r.id) {
        await supabase.from('whatsapp_alerts').update({ twilio_sid: r.id, estado: 'aceptado' }).eq('twilio_sid', s.id);
        console.log('[wa-meta] fuera de las 24 h: reenviado como', p.nombre);
        return;
      }
    }
  }
  await supabase.from('whatsapp_alerts').update({ estado: 'fallido', enviado: false, error_code: codigo || null }).eq('twilio_sid', s.id);
  const n = await pushDeAvisos(filas).catch(e => { console.error('[wa-meta] push:', e.message); return 0; });
  console.warn('[wa-meta] aviso no entregado, código', codigo, 'por push:', n);
}

async function handler(req, res) {
  if (req.method === 'GET') {
    const q = req.query || {};
    const token = process.env.WA_VERIFY_TOKEN;
    if (q['hub.mode'] === 'subscribe' && token && q['hub.verify_token'] === token) {
      res.setHeader('Content-Type', 'text/plain');
      return res.status(200).send(String(q['hub.challenge'] || ''));
    }
    return res.status(403).end();
  }
  if (req.method !== 'POST') return res.status(405).end();

  let crudo;
  try { crudo = await cuerpoCrudo(req); }
  catch (e) { console.error('[wa-meta] leer cuerpo:', e.message); return res.status(400).end(); }
  if (!Meta.firmaMetaValida(process.env.WA_APP_SECRET, req.headers['x-hub-signature-256'], crudo)) {
    console.warn('[wa-meta] firma inválida. trae firma=', !!req.headers['x-hub-signature-256'], 'bytes=', crudo.length);
    return res.status(403).end();
  }

  let cuerpo;
  try { cuerpo = JSON.parse(crudo.toString('utf8')); }
  catch { return res.status(400).end(); }

  const { mensajes, estados, ajenos } = Meta.leerWebhook(cuerpo);
  if (ajenos) console.log('[wa-meta] de otro número, se ignoran:', ajenos);
  if (mensajes.length || estados.length) waitUntil(procesar(mensajes, estados));
  return res.status(200).end();
}

module.exports = handler;
module.exports.atenderEstado = atenderEstado;
