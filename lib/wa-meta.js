// /lib/wa-meta.js — WhatsApp por la API de Meta (Cloud API), número de Kontrol.
//
// El portafolio Syspro tiene otros números (el bot de Casa 50): todo lo que no sea de
// WA_PHONE_ID se ignora. Los mensajes entran a /api/wa-meta, que los convierte a la misma
// forma que los de Twilio y se los pasa al bot de api/whatsapp.js.
//
// Diferencias con Twilio que se resuelven aquí:
//   • La foto o el audio llegan como un id de Meta, no como enlace. Se guardan como
//     "meta:<id>" (sirve unos 30 días) y se bajan cuando se necesitan.
//   • Meta no deja volver a leer un mensaje enviado: el texto de cada mensaje del bot se
//     guarda en whatsapp_salientes para reconocer la respuesta citada.
//   • Meta reenvía un mensaje si la respuesta tarda: whatsapp_entrantes evita atenderlo dos veces.
const crypto = require('crypto');
const supabase = require('./supabase');
const P = require('./wa-plantillas');

const PREFIJO = 'meta:';
const PHONE_ID = () => process.env.WA_PHONE_ID || '1436067562919215';
const GRAPH = () => `https://graph.facebook.com/${process.env.WA_GRAPH_VERSION || 'v24.0'}`;
const MAX_TEXTO = 4000; // Meta acepta 4096
const VENTANA_MS = 24 * 3600 * 1000;
const MARGEN_VENTANA_MS = 10 * 60 * 1000; // el aviso puede tardar en salir
// Error de Meta: mensaje normal fuera de las 24 h (solo plantilla).
const FUERA_DE_VENTANA = '131047';

// Meta lleva los avisos solo si está configurado y no se volvió a Twilio a propósito.
const metaActivo = () => !!process.env.WA_TOKEN && process.env.WA_PROVEEDOR !== 'twilio';
// ¿Le escribió al número de Meta hace menos de 24 h? (profiles.whatsapp_meta_entrante_at)
function ventanaAbierta(entranteAt, ahora = Date.now()) {
  const t = entranteAt ? new Date(entranteAt).getTime() : NaN;
  return Number.isFinite(t) && ahora - t < VENTANA_MS - MARGEN_VENTANA_MS;
}

// ─── Firma: X-Hub-Signature-256 = sha256=HMAC(app secret, cuerpo crudo) ───
function firmaMetaValida(secreto, cabecera, crudo) {
  if (!secreto || !cabecera || !crudo) return false;
  const esperada = Buffer.from('sha256=' + crypto.createHmac('sha256', secreto).update(crudo).digest('hex'));
  const recibida = Buffer.from(String(cabecera));
  return esperada.length === recibida.length && crypto.timingSafeEqual(esperada, recibida);
}

// "573001234567" → "+573001234567"
const conMas = (n) => { const d = String(n || '').replace(/\D/g, ''); return d ? '+' + d : ''; };

// Un mensaje de Meta con la forma que el bot ya conoce de Twilio.
// from lleva "meta:" para que la respuesta salga por el mismo canal.
function aFormaBot(msg) {
  const m = {
    wamid: msg.id, from: PREFIJO + conMas(msg.from), text: '', numMedia: 0, mediaUrl: '', mediaCt: '',
    messageType: msg.type || '', lat: '', lng: '', address: '', label: '', citadoSid: msg.context?.id || '',
    botonPayload: msg.button?.payload || msg.interactive?.button_reply?.id || ''
  };
  switch (msg.type) {
    case 'text': m.text = msg.text?.body || ''; break;
    case 'image':
    case 'audio': {
      const media = msg[msg.type] || {};
      m.numMedia = media.id ? 1 : 0;
      m.mediaUrl = media.id ? PREFIJO + media.id : '';
      m.mediaCt = media.mime_type || (msg.type === 'audio' ? 'audio/ogg' : 'image/jpeg');
      m.text = media.caption || '';
      break;
    }
    case 'location':
      m.lat = msg.location?.latitude ?? ''; m.lng = msg.location?.longitude ?? '';
      m.address = msg.location?.address || ''; m.label = msg.location?.name || '';
      break;
    // Botón de una plantilla ("Ver avisos") o de un mensaje interactivo: cuenta como texto.
    case 'button': m.text = msg.button?.text || msg.button?.payload || ''; break;
    case 'interactive':
      m.text = msg.interactive?.button_reply?.title || msg.interactive?.list_reply?.title || ''; break;
  }
  m.text = String(m.text).trim();
  return m;
}

// Del cuerpo del webhook: los mensajes y los estados de entrega de nuestro número.
// Una reacción (👍 a un mensaje) no es un pedido: se descarta.
function leerWebhook(cuerpo, phoneId = PHONE_ID()) {
  const mensajes = [], estados = [];
  let ajenos = 0;
  if (cuerpo?.object !== 'whatsapp_business_account') return { mensajes, estados, ajenos };
  for (const entrada of cuerpo.entry || []) {
    for (const cambio of entrada.changes || []) {
      if (cambio.field !== 'messages') continue;
      const v = cambio.value || {};
      if (String(v.metadata?.phone_number_id || '') !== String(phoneId)) { ajenos++; continue; }
      for (const msg of v.messages || []) {
        if (msg.type === 'reaction' || !msg.id || !msg.from) continue;
        mensajes.push(aFormaBot(msg));
      }
      for (const s of v.statuses || []) estados.push(s);
    }
  }
  return { mensajes, estados, ajenos };
}

// true la primera vez que se ve el mensaje; false si Meta lo está reenviando.
async function esNuevo(wamid) {
  const { error } = await supabase.from('whatsapp_entrantes').insert({ wamid });
  if (!error) return true;
  if (error.code === '23505') return false;
  // Si la tabla falla, mejor responder dos veces que no responder.
  console.error('[wa-meta] registrar entrante:', error.message);
  return true;
}

async function llamarGraph(ruta, opciones = {}) {
  const token = process.env.WA_TOKEN;
  if (!token) throw new Error('WA_TOKEN no configurado');
  const r = await fetch(`${GRAPH()}/${ruta}`, {
    ...opciones,
    headers: { Authorization: `Bearer ${token}`, ...(opciones.body ? { 'Content-Type': 'application/json' } : {}), ...(opciones.headers || {}) }
  });
  const datos = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, datos };
}

async function guardarSaliente(wamid, telefono, texto, plantilla = null) {
  const { error } = await supabase.from('whatsapp_salientes').insert({ wamid, telefono, texto, plantilla });
  if (error) console.warn('[wa-meta] guardar saliente:', error.message);
}

// Envía un mensaje normal (solo sirve dentro de las 24 h). Devuelve el id de Meta o null.
// Con detalle=true devuelve { id, codigo } para saber por qué falló.
async function enviarTexto(telefono, texto, { detalle = false } = {}) {
  const cuerpo = String(texto).slice(0, MAX_TEXTO);
  let id = null, codigo = null;
  try {
    const { ok, datos } = await llamarGraph(`${PHONE_ID()}/messages`, {
      method: 'POST',
      body: JSON.stringify({
        messaging_product: 'whatsapp', recipient_type: 'individual', to: conMas(telefono).slice(1),
        type: 'text', text: { body: cuerpo, preview_url: false }
      })
    });
    id = ok ? datos.messages?.[0]?.id || null : null;
    if (!id) {
      codigo = datos.error?.code ? String(datos.error.code) : 'sin_id';
      console.error('[wa-meta] envío rechazado, código', codigo, datos.error?.message || '');
    }
  } catch (e) {
    codigo = 'red';
    console.error('[wa-meta] envío falló:', e.message);
  }
  if (id) await guardarSaliente(id, conMas(telefono), cuerpo);
  return detalle ? { id, codigo } : id;
}

// Baja una foto o un audio: primero se pide el enlace (dura 5 min), luego el archivo.
async function bajarMedia(mediaId) {
  const { ok, status, datos } = await llamarGraph(encodeURIComponent(mediaId));
  if (!ok || !datos.url) throw new Error(`Meta media ${status}: ${datos.error?.message || 'sin url'}`);
  const r = await fetch(datos.url, { headers: { Authorization: `Bearer ${process.env.WA_TOKEN}` } });
  if (!r.ok) throw new Error(`Meta media descarga ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
}

// Envía una plantilla. texto: el aviso completo, que se guarda para "Ver avisos" y la respuesta
// citada. Devuelve { id, codigo }.
async function enviarPlantilla(telefono, p, texto) {
  let id = null, codigo = null;
  try {
    const { ok, datos } = await llamarGraph(`${PHONE_ID()}/messages`, {
      method: 'POST',
      body: JSON.stringify({
        messaging_product: 'whatsapp', recipient_type: 'individual', to: conMas(telefono).slice(1), type: 'template',
        template: { name: p.nombre, language: { code: P.IDIOMA }, components: P.componentesDeEnvio(p) }
      })
    });
    id = ok ? datos.messages?.[0]?.id || null : null;
    if (!id) {
      codigo = datos.error?.code ? String(datos.error.code) : 'sin_id';
      console.error('[wa-meta] plantilla rechazada', p.nombre, 'código', codigo, datos.error?.error_data?.details || datos.error?.message || '');
    }
  } catch (e) {
    codigo = 'red';
    console.error('[wa-meta] plantilla falló:', e.message);
  }
  if (id) await guardarSaliente(id, conMas(telefono), String(texto || '').slice(0, MAX_TEXTO), p.nombre);
  return { id, codigo };
}

// Lo guardado de un mensaje del bot: { texto, plantilla, telefono }.
async function saliente(wamid) {
  if (!wamid) return null;
  const { data, error } = await supabase.from('whatsapp_salientes').select('texto, plantilla, telefono').eq('wamid', wamid).maybeSingle();
  if (error) { console.warn('[wa-meta] saliente:', error.message); return null; }
  return data || null;
}
// La última plantilla con "Ver avisos" que se le mandó (si tocó el botón sin cita).
async function ultimaConVer(telefono) {
  const { data, error } = await supabase.from('whatsapp_salientes').select('wamid, texto')
    .eq('telefono', conMas(telefono)).eq('plantilla', 'kontrol_avisos_pendientes')
    .gte('created_at', new Date(Date.now() - 7 * VENTANA_MS).toISOString())
    .order('created_at', { ascending: false }).limit(1);
  if (error) { console.warn('[wa-meta] última con ver:', error.message); return null; }
  return (data && data[0]) || null;
}

// El texto de un mensaje del bot por su id de Meta (respuesta citada).
async function textoSaliente(wamid) {
  if (!wamid) return null;
  const { data, error } = await supabase.from('whatsapp_salientes').select('texto').eq('wamid', wamid).maybeSingle();
  if (error) { console.warn('[wa-meta] texto saliente:', error.message); return null; }
  return data?.texto || null;
}

const esRefMeta = (ref) => String(ref || '').startsWith(PREFIJO);
const sinPrefijo = (ref) => String(ref).slice(PREFIJO.length);

module.exports = {
  PREFIJO, PHONE_ID, FUERA_DE_VENTANA, firmaMetaValida, leerWebhook, aFormaBot, esNuevo, metaActivo, ventanaAbierta,
  enviarTexto, enviarPlantilla, saliente, ultimaConVer, bajarMedia, textoSaliente, esRefMeta, sinPrefijo, conMas, llamarGraph
};
