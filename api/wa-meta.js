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
  // Por ahora solo se registran los fallos; los avisos los atiende la fase 2.
  for (const s of estados) {
    if (s.status === 'failed') {
      const err = (s.errors || [])[0] || {};
      console.warn('[wa-meta] no entregado, código', err.code, err.title || '');
    }
  }
}

module.exports = async function handler(req, res) {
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
};
