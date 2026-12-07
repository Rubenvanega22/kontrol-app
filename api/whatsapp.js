// /api/whatsapp.js — El bot de WhatsApp. Webhook entrante de Twilio (sandbox, respaldo) y
// atenderMensaje(), que también usa /api/wa-meta para el número de Meta (lib/wa-meta.js).
// Cada respuesta sale por el canal del que vino el mensaje: `from` empieza con
// "whatsapp:" (Twilio) o "meta:" (Meta).
//
// Twilio envía POST x-www-form-urlencoded con:
//   From="whatsapp:+57...", Body="texto", NumMedia="0|1",
//   MediaUrl0=<url>, MediaContentType0="image/jpeg" | "audio/ogg" | ...
//
// Flujo:
//   1. Identificar usuario por profiles.telefono (E.164, sin "whatsapp:")
//   2. Branch por tipo:
//        - Audio → /api/transcribe (Groq Whisper) → ai-chat
//        - Imagen → solo lectura: una lista crea un listado o se agrega a uno; una factura
//          pregunta y crea el pago si responden sí
//        - Texto → /api/ai-chat (mismo Claude/Mem0/acciones que el chat web)
//   3. Responder vía Twilio REST API (no TwiML — evita el timeout de 5s)
//
// Rechaza con 403 lo que no traiga una X-Twilio-Signature válida: identificar por
// From no basta, porque sin firma cualquiera podría suplantar un número.

const supabase = require('../lib/supabase');
const { colombiaDateString } = require('../lib/datetime');
const { firmaValida, urlDelWebhook } = require('../lib/twilio-signature');
const { STATUS_URL } = require('../lib/whatsapp-estado');
const { esPreguntaDeAgenda } = require('../lib/evento-completo');
const { fechasDelTexto } = require('../lib/fechas-habladas');
const { PREGUNTA_MEDIO, medioDelTexto, avisosDeLimite } = require('../lib/medio-pago');
const { NOMBRE_MEDIO_ING, lineaDeTope } = require('../lib/ingresos');
const { MEDIO_PAGO_DE, clasificarComprobante, pagosParecidos, norm } = require('../lib/comprobante');
const { leerListaDeImagen, leerFotoDeImagen, interpretarLectura, interpretarFoto, destinoDelTexto, elegirLista } = require('../lib/lista-foto');
const { guardarUbicacionActual, tomarPendiente, buscarCerca, ubicacionReciente, dejarPendiente, topeDeHoy } = require('../lib/lugares');
const DC = require('../lib/donde-compro');
const { detectarBusquedaCerca } = require('../lib/busqueda-cerca');
const { detectarMensajeProgramado, mencionaMensajeAOtro } = require('../lib/mensaje-programado');
const {
  ESPERA: MENSAJE_ESPERA, iniciarMensajeProgramado, responderMensajeProgramado,
  entenderMensajeConHaiku, niegaEnviarMensajes, COMO_PEDIRLO
} = require('../lib/mensaje-programado-flujo');
const { responderRutina, crearRutina, ESPERAS: RUTINA_ESPERAS, ESPERA_HORA: RUTINA_HORA } = require('../lib/rutinas-flujo');
const Avisos = require('../lib/avisos-flujo');
const Meta = require('../lib/wa-meta');
const { BOTON_VER, PLANTILLA_VER } = require('../lib/wa-plantillas');

const TWILIO_SID = process.env.TWILIO_ACCOUNT_SID;
const TWILIO_TOKEN = process.env.TWILIO_AUTH_TOKEN;
const TWILIO_NUM = process.env.TWILIO_WHATSAPP_NUMBER;
const ANTHROPIC_KEY = process.env.ANTHROPIC_API_KEY;

function baseUrl() {
  // Why hardcoded: VERCEL_URL inyectado en runtime suele ser la URL específica
  // del deployment (kontrol-app-<hash>-<team>.vercel.app), que en planes con
  // Deployment Protection devuelve 401 + HTML para fetches sin bypass token.
  // El alias público kontrol-app-eight.vercel.app no tiene esa protección.
  // (Mismo patrón que api/reminders-cron.js.)
  return process.env.VERCEL_PUBLIC_URL || 'https://kontrol-app-eight.vercel.app';
}

// Twilio parsea la respuesta del webhook como TwiML; si recibe texto plano
// ("OK") dispara error 12200 "Content is not allowed in prolog" y, acumulado,
// marca el número como Offline. La reply al usuario sale por sendTwilio
// (REST API), así que el body TwiML va vacío — solo ack.
function twimlOk(res, status = 200) {
  res.setHeader('Content-Type', 'text/xml; charset=utf-8');
  return res.status(status).send('<?xml version="1.0" encoding="UTF-8"?><Response></Response>');
}

// ─── Twilio: enviar mensaje saliente ──────────────────────────
async function sendTwilio(to, body) {
  if (!TWILIO_SID || !TWILIO_TOKEN || !TWILIO_NUM) {
    console.error('[whatsapp] Twilio no configurado (SID/TOKEN/NUMBER faltan)');
    return false;
  }
  const auth = Buffer.from(`${TWILIO_SID}:${TWILIO_TOKEN}`).toString('base64');
  const r = await fetch(
    `https://api.twilio.com/2010-04-01/Accounts/${TWILIO_SID}/Messages.json`,
    {
      method: 'POST',
      headers: {
        'Authorization': `Basic ${auth}`,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: new URLSearchParams({
        From: `whatsapp:${TWILIO_NUM}`,
        To: to.startsWith('whatsapp:') ? to : `whatsapp:${to}`,
        // Twilio limita a 1600 chars por mensaje WhatsApp.
        Body: String(body).slice(0, 1500),
        StatusCallback: STATUS_URL
      })
    }
  );
  const data = await r.json();
  if (!data.sid) console.error('[whatsapp] Twilio send error, code=', data.code, 'status=', data.status);
  // El sid sirve para reconocer la respuesta citada a una pregunta del bot.
  return data.sid || null;
}

// ─── Descargar media de Twilio (requiere basic auth) ──────────
async function fetchTwilioMedia(url) {
  const auth = Buffer.from(`${TWILIO_SID}:${TWILIO_TOKEN}`).toString('base64');
  const r = await fetch(url, { headers: { 'Authorization': `Basic ${auth}` } });
  if (!r.ok) throw new Error(`Twilio media ${r.status}: ${await r.text()}`);
  return Buffer.from(await r.arrayBuffer());
}

// ─── Canal: Twilio o Meta, según de dónde vino el mensaje ─────
const esCanalMeta = (from) => String(from || '').startsWith(Meta.PREFIJO);
// Devuelve el id del mensaje enviado (sid de Twilio o id de Meta), o null.
async function enviarWa(to, body) {
  if (esCanalMeta(to)) return Meta.enviarTexto(Meta.sinPrefijo(to), body);
  return sendTwilio(to, body);
}
// La foto o el audio: enlace de Twilio o "meta:<id>" de Meta (así queda guardado en los estados).
async function bajarMedia(ref) {
  if (Meta.esRefMeta(ref)) return Meta.bajarMedia(Meta.sinPrefijo(ref));
  return fetchTwilioMedia(ref);
}

// ─── Resolver usuario por número de WhatsApp ──────────────────
// Twilio a veces entrega From con "+" literal en el body URL-encoded; el
// parser de form-urlencoded lo decodifica como espacio, así que recibimos
// "whatsapp: 573024087608" en vez de "whatsapp:+573024087608". Re-prefijamos
// "+" si falta para que el match contra profiles.telefono (E.164) no falle.
function normalizePhone(rawFrom) {
  let phone = rawFrom.replace(/^(whatsapp|meta):/, '').trim();
  if (phone && !phone.startsWith('+')) phone = '+' + phone;
  return phone;
}

async function findUserByPhone(rawFrom) {
  const phone = normalizePhone(rawFrom);
  const { data, error } = await supabase
    .from('profiles')
    .select('id, telefono, whatsapp_ultimo_entrante_at')
    .eq('telefono', phone)
    .maybeSingle();
  if (error) console.error('[whatsapp] findUserByPhone error:', error.message);
  if (data) return data;

  // Respaldo: teléfonos guardados sin +57 o con otro formato. Solo si hay una única
  // coincidencia, para no confundir a una persona con otra.
  const ultimos10 = phone.replace(/\D/g, '').slice(-10);
  if (ultimos10.length === 10) {
    const { data: parecidos, error: e2 } = await supabase
      .from('profiles').select('id, telefono, whatsapp_ultimo_entrante_at').like('telefono', `%${ultimos10}`).limit(2);
    if (e2) console.error('[whatsapp] findUserByPhone respaldo error:', e2.message);
    if (parecidos && parecidos.length === 1) return parecidos[0];
  }
  // Sin el número completo en los logs: los últimos 4 bastan para diagnosticar.
  console.warn('[whatsapp] número sin perfil, termina en', phone.slice(-4));
  return null;
}

// ─── Estado conversacional (multi-turno) ──────────────────────
const FACTURA_ESPERA = 'factura_confirmar';
const FACTURA_VENCIDA = 'factura_vencida';
const FACTURA_ATENDIDA = 'factura_atendida';
// Pago recién marcado sin medio: la siguiente respuesta ("tarjeta", "con Nequi") es el medio.
const PAGO_MEDIO = 'pago_medio';
const PAGO_MEDIO_TTL_MIN = 60;
// Lo que sobra de "sí, con tarjeta" al quitar el medio: así se reconoce el "sí".
const PALABRAS_MEDIO = /\b(con|en|por|la|el|de|mi)\b|\b(efectivo|cash|billetes?|tarjeta|tc|cr[eé]dito|d[eé]bito|dat[aá]fono|nequi)\b/gi;
const sinElMedio = t => t.replace(PALABRAS_MEDIO, ' ').replace(/[\s,.!]+/g, ' ').trim();
const textoMedio = m => (m === 'nequi' ? 'Nequi' : m);

// Agrega a la respuesta los avisos de límite que toquen (cada uno sale una vez al mes).
async function conAvisosLimite(userId, respuesta) {
  const avisos = await avisosDeLimite(userId);
  return avisos.length ? `${respuesta}\n\n${avisos.map(a => a.texto).join('\n')}` : respuesta;
}

// Deja a WhatsApp esperando el medio, sin perder una factura que estuviera pendiente.
async function esperarMedio(phone, userId, pago, factura) {
  return saveState(phone, userId, PAGO_MEDIO,
    { payment_id: pago.id, nombre: pago.nombre, ...(factura ? { factura } : {}) }, PAGO_MEDIO_TTL_MIN);
}
// Tabla whatsapp_state: phone (PK), user_id, awaiting, context jsonb, expires_at.
// Solo se usa para flujos multi-turno (date-postpone, photo-match).
// El SI/NO/1/2 simple se resuelve sin estado consultando payments.
async function loadState(phone) {
  const { data, error } = await supabase
    .from('whatsapp_state')
    .select('*')
    .eq('phone', phone)
    .maybeSingle();
  if (error) { console.warn('[whatsapp] loadState error:', error.message); return null; }
  if (!data) return null;
  if (new Date(data.expires_at) < new Date()) {
    await clearState(phone);
    // Un "sí" tardío a una factura no debe marcar como pagado otro pago.
    if (data.awaiting === FACTURA_ESPERA) return { awaiting: FACTURA_VENCIDA, context: data.context };
    // Un comprobante vencido tampoco deja que su "sí" caiga en un aviso de pago.
    if (data.awaiting === 'comprobante_confirmar') return { awaiting: FACTURA_VENCIDA, context: { nombre: 'tu comprobante' } };
    return null;
  }
  return data;
}
async function saveState(phone, userId, awaiting, context, ttlMin = 30) {
  const expires_at = new Date(Date.now() + ttlMin * 60 * 1000).toISOString();
  // created_at se escribe siempre: las rutinas comparan si la pregunta es más nueva que su aviso.
  const { error } = await supabase.from('whatsapp_state').upsert(
    { phone, user_id: userId, awaiting, context, expires_at, created_at: new Date().toISOString() },
    { onConflict: 'phone' }
  );
  if (error) console.warn('[whatsapp] saveState error:', error.message);
  return !error;
}
async function clearState(phone) {
  await supabase.from('whatsapp_state').delete().eq('phone', phone);
}

// ─── Pago activo para un usuario (espera SI/NO) ───────────────
// Devuelve el pago más reciente que ya recibió alerta y sigue pendiente.
async function pagoEnEspera(userId) {
  const { data, error } = await supabase
    .from('payments').select('*')
    .eq('user_id', userId)
    .neq('status', 'pagado')
    .or('notificado_pago.eq.true,notificado_6pm.eq.true')
    .order('notificado_6pm', { ascending: false })
    .order('fecha_limite', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) { console.warn('[whatsapp] pagoEnEspera error:', error.message); return null; }
  return data;
}

// ─── ¿Ana acaba de preguntar algo de un evento? ───────────────
// Si es así y no ha llegado un aviso de pago después, la respuesta corta es para ella.
const ESPERA_PREGUNTA_AGENDA_MS = 60 * 60 * 1000;

// esPregunta: qué cuenta como pregunta (para los pagos, solo las de la agenda).
async function anaEsperaRespuesta(phone, esPregunta = esPreguntaDeAgenda) {
  const { data: ultimo, error } = await supabase
    .from('whatsapp_conversations').select('role, content, created_at')
    .eq('phone', phone)
    .order('id', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) { console.warn('[whatsapp] anaEsperaRespuesta error:', error.message); return false; }
  if (!ultimo || ultimo.role !== 'assistant' || !esPregunta(ultimo.content)) return false;
  if (Date.now() - new Date(ultimo.created_at).getTime() > ESPERA_PREGUNTA_AGENDA_MS) return false;
  const { data: avisos } = await supabase
    .from('whatsapp_alerts').select('id')
    .eq('telefono', phone).in('tipo', ['pago_recordatorio', 'rutina_aviso', 'rutina_resumen'])
    .gt('created_at', ultimo.created_at)
    .limit(1);
  return !avisos?.length;
}

// ─── Parser de fechas en español ───
// El código calcula lo que entiende; Claude solo lee las formas que no ("en dos semanas").
async function parsearFechaEspanol(texto) {
  const hoy = colombiaDateString();
  const dichas = fechasDelTexto(texto, hoy);
  if (dichas.some(f => f.duda)) return null;
  if (dichas.length === 1) return dichas[0].fecha;
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': ANTHROPIC_KEY,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model: 'claude-haiku-4-5',
        max_tokens: 40,
        system: `Eres un parser de fechas en español colombiano. HOY es ${hoy}. ` +
          `Responde SOLO con la fecha en formato YYYY-MM-DD. Si no es interpretable, responde "NULL".`,
        messages: [{ role: 'user', content: texto }]
      })
    });
    const data = await r.json();
    const out = (data.content?.[0]?.text || '').trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(out)) return out;
    return null;
  } catch (e) {
    console.error('[whatsapp] parsearFechaEspanol error:', e.message);
    return null;
  }
}

// ─── Procesar texto vía ai-chat (reutiliza prompts + acciones + Mem0) ──
// Mantiene contexto conversacional cargando los últimos 8 turnos desde
// whatsapp_conversations (phone como clave) y persistiendo ambos lados
// tras la respuesta. Sin esto cada mensaje se procesa aislado y la IA
// "olvida" lo que se acaba de decir.
async function procesarConIA(userId, phone, message) {
  // Cargar últimos 8 turnos (más reciente primero) y revertir a orden cronológico
  let history = [];
  try {
    const { data: prev, error } = await supabase
      .from('whatsapp_conversations')
      .select('role, content')
      .eq('phone', phone)
      // Por id: cada par usuario/asistente se guarda con el mismo created_at, y
      // ordenar solo por fecha podía invertir los turnos que recibe la IA.
      .order('id', { ascending: false })
      .limit(8);
    if (error) console.warn('[whatsapp] load history error:', error.message);
    else if (prev) history = prev.reverse().map(m => ({ role: m.role, content: m.content }));
  } catch (e) {
    console.warn('[whatsapp] load history excepción:', e.message);
  }

  const url = `${baseUrl()}/api/ai-chat`;
  console.log('[whatsapp] → ai-chat', url, 'history.len=', history.length);
  let r, raw;
  try {
    r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${process.env.CRON_SECRET}` },
      body: JSON.stringify({ message, user_id: userId, history })
    });
    raw = await r.text();
  } catch (e) {
    console.error('[whatsapp] ai-chat fetch falló:', e.message);
    return 'No pude conectar con el motor de IA.';
  }
  let data;
  try { data = JSON.parse(raw); }
  catch (e) {
    console.error('[whatsapp] ai-chat respuesta no-JSON. status=', r.status);
    return 'El motor de IA devolvió una respuesta inesperada.';
  }
  if (!r.ok) {
    console.error('[whatsapp] ai-chat HTTP', r.status);
    return data.error ? `Error IA: ${data.error}` : 'No pude procesar tu mensaje.';
  }
  let respuesta = data.respuesta || 'No tengo respuesta para eso.';

  // "No puedo enviar mensajes a otras personas": falso con los mensajes programados. Se
  // descarta esa respuesta y se arma el mensaje (o se explica cómo pedirlo).
  if (niegaEnviarMensajes(respuesta) && !(data.acciones || []).length) {
    console.warn('[whatsapp] la IA dijo que no envía mensajes; se intenta el mensaje programado');
    const r = await intentarMensajeProgramado(userId, phone, message, { forzar: true });
    if (r) respuesta = r;
  }

  // "Ya pagué la luz" sin medio: se pregunta. Con medio, se revisan los límites.
  if (data.pago_sin_medio?.id) {
    const anterior = await loadState(phone);
    const factura = anterior?.awaiting === FACTURA_ESPERA ? anterior.context : null;
    if (await esperarMedio(phone, userId, data.pago_sin_medio, factura)) respuesta += `\n\n${PREGUNTA_MEDIO}`;
  } else if ((data.acciones || []).some(a => a.accion === 'marcar_pago_pagado' && a.id)) {
    respuesta = await conAvisosLimite(userId, respuesta);
  }

  // Persistir ambos turnos. Fire-and-forget para no añadir latencia al envío
  // por Twilio — si falla, lo loggeamos pero igual respondemos.
  supabase.from('whatsapp_conversations').insert([
    { user_id: userId, phone, role: 'user', content: message },
    { user_id: userId, phone, role: 'assistant', content: respuesta }
  ]).then(({ error }) => {
    if (error) console.warn('[whatsapp] save history error:', error.message);
  });

  return respuesta;
}

// ─── Transcribir audio (Groq Whisper vía /api/transcribe) ──────
// userId: para que Whisper reciba los nombres de sus contactos.
async function transcribirAudio(buf, contentType, userId) {
  const url = `${baseUrl()}/api/transcribe`;
  let r, raw;
  try {
    r = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': contentType || 'audio/ogg',
        'Authorization': `Bearer ${process.env.CRON_SECRET}`,
        ...(userId ? { 'x-kontrol-usuario': userId } : {})
      },
      body: buf
    });
    raw = await r.text();
  } catch (e) {
    console.error('[whatsapp] transcribe fetch falló:', e.message);
    return '';
  }
  let data;
  try { data = JSON.parse(raw); }
  catch (e) {
    console.error('[whatsapp] transcribe respuesta no-JSON. status=', r.status);
    return '';
  }
  if (!r.ok) {
    console.error('[whatsapp] transcribe HTTP', r.status);
    return '';
  }
  return data.texto || '';
}

// ─── Fotos: listas y facturas ─────────────────────────────────
// Usa los lectores de la app: solo leen. Ni la foto ni su texto pasan por el asistente,
// así que no pueden ejecutar acciones; el texto solo elige la lista destino.
const FACTURA_TTL_MIN = 24 * 60;
const FOTO_TIPOS = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
const FOTO_MAX_BYTES = 3.7 * 1024 * 1024; // en base64 queda bajo el límite de 5 MB del lector
const SIN_LISTA = '🔍 No encontré ninguna lista en esa foto. Prueba con más luz y de cerca.';
const NI_FACTURA_NI_LISTA = '🔍 Esa foto no parece una factura, un comprobante ni una lista. Prueba con más luz y de cerca, o escríbeme lo que necesitas.\n\nSi es un producto y quieres saber dónde lo venden, escríbeme "¿dónde compro esto?".';
const cuentaItems = (n) => `${n} ${n === 1 ? 'ítem' : 'ítems'}`;

// El lector se elige afuera: con destino se lee como lista; sin destino, se clasifica.
async function leerFoto(mediaUrl, mediaCt, lector) {
  const tipo = String(mediaCt).split(';')[0].trim().toLowerCase();
  if (!FOTO_TIPOS.includes(tipo)) return { error: 'No pude abrir ese tipo de imagen. Mándala como foto normal de WhatsApp.' };
  let buf;
  try { buf = await bajarMedia(mediaUrl); }
  catch (e) {
    console.error('[whatsapp] foto: descarga falló:', e.message);
    return { error: 'No pude descargar la foto. Intenta de nuevo.' };
  }
  if (buf.length > FOTO_MAX_BYTES) return { error: 'Esa foto es muy pesada. Mándala otra vez como foto normal, no como documento.' };
  try {
    return await lector(buf.toString('base64'), tipo);
  } catch (e) {
    console.error('[whatsapp] foto: lectura falló:', e.message);
    return { error: 'No pude leer la foto. Intenta de nuevo.' };
  }
}

async function crearListaDeFoto(userId, titulo, items) {
  const { data, error } = await supabase.from('reminders').insert({
    user_id: userId, tipo: 'listado', titulo, content: { items: items.map((text) => ({ text, done: false })) },
    fecha: colombiaDateString()
  }).select('id').single();
  if (error || !data) {
    console.error('[whatsapp] foto: no se creó la lista:', error?.message);
    return '❌ Leí la lista, pero no pude guardarla. Intenta de nuevo.';
  }
  return `📋 Listo, creé la lista ${titulo} con ${cuentaItems(items.length)}.`;
}

async function agregarAListaDeFoto(userId, lista, items) {
  const falla = '❌ Leí los ítems, pero no pude guardarlos en la lista. Intenta de nuevo.';
  // Se relee justo antes de escribir: la lectura de la foto tarda varios segundos.
  const { data: actual, error: e1 } = await supabase.from('reminders').select('content')
    .eq('id', lista.id).eq('user_id', userId).maybeSingle();
  if (e1 || !actual) {
    console.error('[whatsapp] foto: no se releyó la lista:', e1?.message);
    return falla;
  }
  const content = actual.content || {};
  const existentes = Array.isArray(content.items) ? content.items : [];
  const nuevos = items.map((text) => ({ text, done: false }));
  const { data, error } = await supabase.from('reminders').update({ content: { ...content, items: [...existentes, ...nuevos] } })
    .eq('id', lista.id).eq('user_id', userId).select('id');
  if (error || !data?.length) {
    console.error('[whatsapp] foto: no se agregó a la lista:', error?.message);
    return falla;
  }
  return `📋 Listo, agregué ${cuentaItems(items.length)} a la lista ${lista.titulo}.`;
}

async function responderFoto(userId, phone, mediaUrl, mediaCt, caption) {
  // "¿Dónde compro esto?" va antes que listas y facturas: esa foto no se lee como ninguna.
  if (DC.detectarDondeCompro(caption)) return dondeComproConFoto(userId, phone, mediaUrl, mediaCt);
  const destino = destinoDelTexto(caption);
  // Un texto que no es claramente de lista ni de factura ("sonde compro esto", "cuánto vale y
  // quién lo vende"): Haiku decide la intención antes de leer la foto como factura o lista.
  if (!destino && String(caption || '').trim() && !DC.textoEsDeListaOFactura(caption)) {
    let intencion = 'otro';
    try { intencion = await DC.intencionDeFoto(caption); }
    catch (e) { console.error('[whatsapp] foto: intención falló:', e.message); }
    console.log('[whatsapp] foto: intención del texto=', intencion);
    if (intencion === 'comprar') return dondeComproConFoto(userId, phone, mediaUrl, mediaCt);
  }
  let lista = null;
  // La lista se resuelve antes de leer: si hay que preguntar, no se gasta la lectura.
  if (destino) {
    if (!destino.nombre) return '¿A cuál lista lo agrego? Mándame la foto otra vez con el nombre, por ejemplo: "a la lista de mercado".';
    const { data: listas, error } = await supabase.from('reminders').select('id, titulo')
      .eq('user_id', userId).in('tipo', ['listado', 'lista']);
    if (error) {
      console.error('[whatsapp] foto: no se cargaron las listas:', error.message);
      return '❌ No pude revisar tus listas. Intenta de nuevo.';
    }
    const opciones = elegirLista(listas || [], destino.nombre);
    if (opciones.length > 1) {
      return `Tengo varias listas con "${destino.nombre}":\n${opciones.slice(0, 8).map((l) => `• ${l.titulo}`).join('\n')}\n\nMándame la foto otra vez con el nombre completo.`;
    }
    if (!opciones.length) {
      const nombres = (listas || []).slice(0, 8).map((l) => `• ${l.titulo}`).join('\n');
      return `No encontré la lista "${destino.nombre}" y no agregué nada.${nombres ? `\n\nTus listas:\n${nombres}` : ''}\n\nMándame la foto otra vez con el nombre exacto, o sin texto para crear una lista nueva.`;
    }
    lista = opciones[0];
  }
  if (lista) {
    const leida = await leerFoto(mediaUrl, mediaCt, async (b64, tipo) => interpretarLectura(await leerListaDeImagen(b64, tipo)));
    if (leida.error) return leida.error;
    if (!leida.items.length) return SIN_LISTA;
    console.log('[whatsapp] foto: ítems agregados=', leida.items.length);
    return agregarAListaDeFoto(userId, lista, leida.items);
  }
  const foto = await leerFoto(mediaUrl, mediaCt, async (b64, tipo) => interpretarFoto(await leerFotoDeImagen(b64, colombiaDateString(), tipo)));
  if (foto.error) return foto.error;
  console.log('[whatsapp] foto: tipo=', foto.tipo);
  if (foto.tipo === 'lista') return crearListaDeFoto(userId, foto.titulo, foto.items);
  if (foto.tipo === 'factura') return prepararFactura(userId, phone, foto, mediaUrl, mediaCt);
  if (foto.tipo === 'comprobante') return prepararComprobante(userId, phone, foto, mediaUrl, mediaCt);
  return NI_FACTURA_NI_LISTA;
}

// ─── Factura: pregunta y solo crea el pago si responden sí ─────
// Mientras espera se guarda la dirección de la foto en Twilio, no el archivo: con "no" no
// queda nada. "sí" y "no" son de la factura; 1 y 2 siguen siendo de los avisos de pago.
const FACTURA_SI = /^(s[ií]|sip|dale|ok|okay|claro|de una|gu[aá]rdalo)(?:[\s,]+(?:gu[aá]rdalo|por favor|porfa|gracias|claro|dale))*\s*[.!]*$/i;
const FACTURA_NO = /^(no|nop|nope|cancela|cancelar|d[eé]jalo|ol[vb][ií]dalo)(?:[\s,]+(?:lo guardes|gracias|por favor|porfa))*\s*[.!]*$/i;
const RESPUESTA_AVISO = /^(1|1️⃣|2|2️⃣|listo|pagu[eé]|ya\s+pagu[eé]|aplazar|despu[eé]s)\s*[.,!]?\s*$/i;
const fmtPesos = (n) => '$' + Math.round(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.');
function fmtDiaCorto(iso) {
  const [a, m, d] = iso.split('-').map(Number);
  const mes = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'][m - 1];
  return `${d} ${mes}${a === Number(colombiaDateString().slice(0, 4)) ? '' : ' ' + a}`;
}
function resumenFactura(f) {
  const vence = f.fecha < colombiaDateString() ? 'venció' : 'vence';
  return `${f.nombre} · ${fmtPesos(f.valor)} · ${vence} ${fmtDiaCorto(f.fecha)}`;
}

async function prepararFactura(userId, phone, f, mediaUrl, mediaCt) {
  const faltan = [!f.nombre && 'quién cobra', !f.valor && 'el valor', !f.fecha && 'la fecha límite'].filter(Boolean);
  if (faltan.length) {
    const leido = [f.nombre, f.valor && fmtPesos(f.valor), f.fecha && `vence ${fmtDiaCorto(f.fecha)}`].filter(Boolean).join(' · ');
    return `🧾 ${leido ? `Leí: ${leido}. ` : ''}No encontré ${faltan.join(' ni ')}, así que no guardé nada. Mándala con más luz o créala en la app: Pagos → Desde factura.`;
  }
  const anterior = await loadState(phone);
  // Sin el estado guardado no se pregunta: un "sí" caería en los avisos de pago y podría
  // marcar otro pago como pagado.
  const ok = await saveState(phone, userId, FACTURA_ESPERA, { nombre: f.nombre, valor: f.valor, fecha: f.fecha, media_url: mediaUrl, media_ct: mediaCt }, FACTURA_TTL_MIN);
  if (!ok) return '⚠️ Leí la factura, pero no pude dejarla pendiente. Mándala otra vez.';
  const aviso = anterior?.awaiting === FACTURA_ESPERA ? `Dejé sin guardar la factura anterior (${anterior.context?.nombre || 'sin nombre'}).\n\n` : '';
  return `${aviso}🧾 ${resumenFactura(f)}. ¿Lo guardo? Responde sí o no`;
}

// Baja la foto de Twilio y la agrega a los soportes de un pago o de un ingreso.
// soportes guarda rutas, no URLs: el bucket es privado.
async function adjuntarFoto(userId, tabla, id, ctx) {
  try {
    const buf = await bajarMedia(ctx.media_url);
    const tipo = String(ctx.media_ct).split(';')[0].trim().toLowerCase();
    const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }[tipo];
    if (!ext) throw new Error('tipo no admitido: ' + tipo);
    const ruta = `${userId}/${tabla === 'ingresos' ? 'ingreso-' : ''}${id}-${Date.now()}.${ext}`;
    const { error: e1 } = await supabase.storage.from('facturas').upload(ruta, buf, { contentType: tipo });
    if (e1) throw new Error(e1.message);
    const { data: fila } = await supabase.from(tabla).select('soportes').eq('id', id).eq('user_id', userId).maybeSingle();
    const { error: e2 } = await supabase.from(tabla).update({ soportes: [...(fila?.soportes || []), ruta] }).eq('id', id).eq('user_id', userId);
    if (e2) {
      await supabase.storage.from('facturas').remove([ruta]);
      throw new Error(e2.message);
    }
    return true;
  } catch (e) {
    console.error(`[whatsapp] ${tabla}: no se adjuntó la foto:`, e.message);
    return false;
  }
}
const adjuntarFactura = (userId, pagoId, ctx) => adjuntarFoto(userId, 'payments', pagoId, ctx);

// ─── Comprobante: ingreso, pago propio o duda. Siempre pregunta antes de guardar ───
// Como la factura, mientras espera solo guarda la dirección de la foto en Twilio.
const COMPROBANTE_ESPERA = 'comprobante_confirmar';
// Sin \b al final: en JavaScript \b no funciona después de una tilde ("me entró" no pasaba).
const ME_ENTRO = /^(me\s+entr[oó]|entr[oó]|ingreso|es\s+(un\s+)?ingreso|me\s+(lo\s+)?pagaron|recib[ií]|a\s+m[ií])(?![a-zñáéíóú])/i;
const LO_PAGUE = /^(lo\s+pagu[eé]|pagu[eé]|es\s+(un\s+)?pago|pago|lo\s+pagu[eé]\s+yo)(?![a-zñáéíóú])/i;

function resumenComprobante(c) {
  return [fmtPesos(c.valor), c.medio && NOMBRE_MEDIO_ING[c.medio], c.fecha && fmtDiaCorto(c.fecha)].filter(Boolean).join(' · ');
}

// Arma la pregunta de un pago propio según los pendientes que se le parecen.
async function preguntaPagoComprobante(userId, phone, ctx) {
  const candidatos = await pagosParecidos(userId, ctx.c).catch(() => []);
  const a = ctx.c.para ? ` a ${ctx.c.para}` : '';
  const base = `🧾 Leí: *${resumenComprobante(ctx.c)}*\nLo pagaste tú${a}: parece un pago, no un ingreso.`;
  let paso = 'pago', pago = null, pregunta;
  if (candidatos.length === 1) {
    pago = candidatos[0];
    pregunta = `Coincide con tu pago pendiente *${pago.nombre}* (${fmtPesos(pago.monto)}). ¿Lo marco como pagado? Responde sí o no`;
  } else if (candidatos.length > 1) {
    paso = 'elegir_pago';
    const nombres = candidatos.slice(0, 5).map(p => p.nombre);
    pregunta = `¿Cuál de tus pagos pendientes es: ${nombres.slice(0, -1).join(', ')} o ${nombres[nombres.length - 1]}? Responde con el nombre, o "nuevo" si no es ninguno.`;
  } else {
    pregunta = '¿Lo registro como pago? Responde sí o no';
  }
  const ok = await saveState(phone, userId, COMPROBANTE_ESPERA, { ...ctx, paso, pago, candidatos: candidatos.slice(0, 5) }, FACTURA_TTL_MIN);
  return ok ? `${base}\n${pregunta}` : '⚠️ Leí el comprobante, pero no pude dejarlo pendiente. Mándalo otra vez.';
}

async function prepararComprobante(userId, phone, c, mediaUrl, mediaCt) {
  if (!c.valor) return '🧾 Parece un comprobante, pero no pude leer el valor, así que no guardé nada. Mándalo con más luz o regístralo en la app.';
  const ctx = { c, media_url: mediaUrl, media_ct: mediaCt };
  const clase = await clasificarComprobante(userId, c).catch(() => 'duda');
  if (clase === 'pago') return preguntaPagoComprobante(userId, phone, ctx);
  const leido = `🧾 Leí: *${resumenComprobante(c)}*`;
  if (clase === 'ingreso') {
    const ok = await saveState(phone, userId, COMPROBANTE_ESPERA, { ...ctx, paso: 'ingreso' }, FACTURA_TTL_MIN);
    if (!ok) return '⚠️ Leí el comprobante, pero no pude dejarlo pendiente. Mándalo otra vez.';
    return `${leido}\n${c.de ? `De ${c.de} para ti.` : 'Es para ti.'}\n¿Lo registro como ingreso? Responde sí o no`;
  }
  const ok = await saveState(phone, userId, COMPROBANTE_ESPERA, { ...ctx, paso: 'duda' }, FACTURA_TTL_MIN);
  if (!ok) return '⚠️ Leí el comprobante, pero no pude dejarlo pendiente. Mándalo otra vez.';
  const quien = c.de || c.para ? `\n${[c.de && `De: ${c.de}`, c.para && `Para: ${c.para}`].filter(Boolean).join(' · ')}` : '';
  return `${leido}${quien}\nNo sé si te entró a ti o lo pagaste tú. Responde "me entró" o "lo pagué".`;
}

async function guardarIngresoComprobante(userId, ctx) {
  const { c } = ctx;
  const hoy = colombiaDateString();
  const { data: ing, error } = await supabase.from('ingresos').insert({
    user_id: userId, monto: c.valor, medio: c.medio, de_quien: c.de ? c.de.slice(0, 120) : null,
    fecha: c.fecha && c.fecha <= hoy ? c.fecha : hoy
  }).select('id').single();
  if (error || !ing) {
    console.error('[whatsapp] comprobante: no se creó el ingreso:', error?.message);
    return null;
  }
  const conFoto = await adjuntarFoto(userId, 'ingresos', ing.id, ctx);
  const donde = c.medio ? ` en ${NOMBRE_MEDIO_ING[c.medio]}` : '';
  const tope = await lineaDeTope(userId, c.medio);
  return `✅ Registré +${fmtPesos(c.valor)}${donde}${conFoto ? ', con su comprobante' : ', pero no pude guardar la foto'}.${tope ? `\n${tope}` : ''}`;
}

// Pago propio: marca el pendiente elegido o crea uno ya pagado. Banco cuenta como Tarjeta.
async function guardarPagoComprobante(userId, phone, ctx, pago) {
  const { c } = ctx;
  const hoy = colombiaDateString();
  const fecha = c.fecha && c.fecha <= hoy ? c.fecha : hoy;
  const medio = MEDIO_PAGO_DE[c.medio] || null;
  let id = pago?.id, nombre = pago?.nombre;
  if (id) {
    const { data, error } = await supabase.from('payments')
      .update({ status: 'pagado', fecha_pago: fecha, ...(medio ? { medio_pago: medio } : {}) })
      .eq('id', id).eq('user_id', userId).neq('status', 'pagado').select('id');
    if (error) { console.error('[whatsapp] comprobante: no se marcó el pago:', error.message); return null; }
    if (!data?.length) return `*${nombre}* ya estaba pagado. No cambié nada.`;
  } else {
    nombre = (c.para || 'Pago').slice(0, 80);
    const { data, error } = await supabase.from('payments').insert({
      user_id: userId, nombre, monto: c.valor, fecha_limite: fecha, status: 'pagado', fecha_pago: fecha, medio_pago: medio
    }).select('id').single();
    if (error || !data) { console.error('[whatsapp] comprobante: no se creó el pago:', error?.message); return null; }
    id = data.id;
  }
  const conFoto = await adjuntarFoto(userId, 'payments', id, ctx);
  const foto = conFoto ? ', con su comprobante' : ', pero no pude guardar la foto';
  if (!medio) {
    const ok = await esperarMedio(phone, userId, { id, nombre }, null);
    return `✅ *${nombre}* · ${fmtPesos(c.valor)} quedó pagado${foto}.${ok ? `\n\n${PREGUNTA_MEDIO}` : ''}`;
  }
  return conAvisosLimite(userId, `✅ *${nombre}* · ${fmtPesos(c.valor)} quedó pagado con ${textoMedio(medio)}${foto}.`);
}

// Respuesta mientras un comprobante espera. null = el mensaje no era para él.
async function responderComprobante(userId, phone, text, ctx) {
  const t = text.trim();
  if (FACTURA_NO.test(t)) { await clearState(phone); return '👍 Listo, no guardé nada.'; }
  // Se reclama borrando el estado: dos "sí" seguidos no guardan dos veces.
  const reclamar = async () => {
    const { data } = await supabase.from('whatsapp_state').delete()
      .eq('phone', phone).eq('awaiting', COMPROBANTE_ESPERA).select('phone');
    return !!data?.length;
  };
  const fallo = async () => { await saveState(phone, userId, COMPROBANTE_ESPERA, ctx, FACTURA_TTL_MIN); return '❌ No pude guardarlo. Responde otra vez.'; };
  if (ctx.paso === 'duda') {
    if (ME_ENTRO.test(t)) {
      if (!(await reclamar())) return 'Ese comprobante ya lo atendí.';
      return (await guardarIngresoComprobante(userId, ctx)) || fallo();
    }
    if (LO_PAGUE.test(t)) return preguntaPagoComprobante(userId, phone, ctx);
    return null;
  }
  if (ctx.paso === 'elegir_pago') {
    if (/^nuevo\b/i.test(t)) {
      if (!(await reclamar())) return 'Ese comprobante ya lo atendí.';
      return (await guardarPagoComprobante(userId, phone, ctx, null)) || fallo();
    }
    const dicho = norm(t);
    const elegidos = (ctx.candidatos || []).filter(p => dicho.length >= 3 && (norm(p.nombre).includes(dicho) || dicho.includes(norm(p.nombre))));
    if (elegidos.length !== 1) {
      return FACTURA_SI.test(t) || elegidos.length > 1
        ? `¿Cuál es: ${(ctx.candidatos || []).map(p => p.nombre).join(', ')}? Responde con el nombre, o "nuevo".`
        : null;
    }
    if (!(await reclamar())) return 'Ese comprobante ya lo atendí.';
    return (await guardarPagoComprobante(userId, phone, ctx, elegidos[0])) || fallo();
  }
  if (!FACTURA_SI.test(t)) return null;
  if (!(await reclamar())) return 'Ese comprobante ya lo atendí.';
  const r = ctx.paso === 'ingreso'
    ? await guardarIngresoComprobante(userId, ctx)
    : await guardarPagoComprobante(userId, phone, ctx, ctx.pago);
  return r || fallo();
}

async function confirmarFactura(userId, phone, ctx) {
  // Se reclama borrando el estado: dos "sí" seguidos no crean dos pagos.
  const { data: reclamado, error: e0 } = await supabase.from('whatsapp_state').delete()
    .eq('phone', phone).eq('awaiting', FACTURA_ESPERA).select('phone');
  if (e0) {
    console.error('[whatsapp] factura: no se reclamó el estado:', e0.message);
    return '❌ No pude guardar el pago. Responde sí otra vez.';
  }
  if (!reclamado?.length) return 'Esa factura ya la atendí.';
  const { data: pago, error } = await supabase.from('payments').insert({
    user_id: userId, nombre: ctx.nombre, monto: ctx.valor, fecha_limite: ctx.fecha, status: 'pendiente'
  }).select('id').single();
  if (error || !pago) {
    console.error('[whatsapp] factura: no se creó el pago:', error?.message);
    await saveState(phone, userId, FACTURA_ESPERA, ctx, FACTURA_TTL_MIN);
    return '❌ No pude guardar el pago. Responde sí otra vez.';
  }
  // Un segundo "sí" seguido no debe caer en los avisos y marcar otro pago como pagado.
  await saveState(phone, userId, FACTURA_ATENDIDA, { nombre: ctx.nombre }, 2);
  const conFoto = await adjuntarFactura(userId, pago.id, ctx);
  return conFoto
    ? `✅ Guardé ${resumenFactura(ctx)}, con su factura.`
    : `✅ Guardé ${resumenFactura(ctx)}, pero no pude guardar la foto. Agrégala en la app, en el detalle del pago.`;
}

async function guardarTurno(userId, phone, entrada, respuesta) {
  const { error } = await supabase.from('whatsapp_conversations').insert([
    { user_id: userId, phone, role: 'user', content: entrada },
    { user_id: userId, phone, role: 'assistant', content: respuesta }
  ]);
  if (error) console.warn('[whatsapp] save history error:', error.message);
}

async function procesarFoto(userId, phone, mediaUrl, mediaCt, caption) {
  // Por si después pregunta "¿dónde compro esto?" con un audio o un texto aparte.
  await guardarUltimaFoto(userId, mediaUrl, mediaCt);
  const respuesta = await responderFoto(userId, phone, mediaUrl, mediaCt, caption);
  // Para que el bot sepa de qué se habla si le escriben justo después.
  await guardarTurno(userId, phone, caption ? `[Foto] ${caption}` : '[Foto]', respuesta);
  return respuesta;
}

// ─── ¿Dónde compro esto? (foto de un producto) ────────────────
// Haiku dice qué producto es y en qué tipo de tienda se vende; las tiendas salen solo de
// Google Places (buscarCerca), con los mismos topes de lugares cercanos.
const DONDE_COMPRO_QUE = 'donde_compro_que';
const FOTO_RECIENTE_MS = 10 * 60 * 1000;

async function guardarUltimaFoto(userId, mediaUrl, mediaCt) {
  const { error } = await supabase.from('profiles')
    .update({ ultima_foto: { url: mediaUrl, ct: mediaCt, at: new Date().toISOString() } }).eq('id', userId);
  if (error) console.warn('[whatsapp] guardar última foto error:', error.message);
}
async function ultimaFotoReciente(userId) {
  const { data, error } = await supabase.from('profiles').select('ultima_foto').eq('id', userId).maybeSingle();
  if (error) { console.warn('[whatsapp] leer última foto error:', error.message); return null; }
  const f = data?.ultima_foto;
  if (!f?.url || !f.at || Date.now() - new Date(f.at).getTime() > FOTO_RECIENTE_MS) return null;
  return f;
}

// Con el producto ya reconocido: busca con la ubicación reciente o la pide y deja pendiente.
async function buscarDondeComprar(userId, p) {
  const opciones = DC.opcionesDeBusqueda(p);
  const origen = await ubicacionReciente(userId);
  if (!origen) {
    await dejarPendiente(userId, opciones.consulta, '', { encabezado: opciones.encabezado, pie: opciones.pie, nada: opciones.nada, compra: opciones.compra });
    return DC.pedirUbicacion(p);
  }
  return buscarCerca(userId, origen, opciones);
}

async function dondeComproConFoto(userId, phone, mediaUrl, mediaCt) {
  // El tope se revisa antes de mirar la foto: si no se puede buscar, no se gasta la lectura.
  const tope = await topeDeHoy(userId);
  if (tope) return tope;
  const p = await leerFoto(mediaUrl, mediaCt, (b64, tipo) => DC.identificarProductoEnFoto(b64, tipo));
  if (p.error) return p.error;
  console.log('[whatsapp] dónde compro: reconocido=', p.reconocido);
  if (!p.reconocido) {
    const ok = await saveState(phone, userId, DONDE_COMPRO_QUE, {}, 10);
    return ok ? DC.PREGUNTA_QUE : '🤔 No reconocí el producto de la foto. Escríbeme "¿dónde compro…?" con el nombre del producto.';
  }
  return buscarDondeComprar(userId, p);
}

async function dondeComproDeTexto(userId, texto) {
  const tope = await topeDeHoy(userId);
  if (tope) return tope;
  let p;
  try { p = await DC.identificarProductoDeTexto(texto); }
  catch (e) { console.error('[whatsapp] dónde compro (texto):', e.message); return 'No pude buscar en este momento. Intenta de nuevo en un rato.'; }
  if (!p.reconocido) return 'No entendí qué producto buscas. Dime el nombre, por ejemplo "un taladro".';
  return buscarDondeComprar(userId, p);
}

// Texto o audio sin foto: "¿dónde compro esto?" usa la foto de hace un rato; "¿dónde compro
// un taladro?" usa el nombre. null = no es este pedido (o es de lugares cercanos).
async function dondeComproSinFoto(userId, phone, texto) {
  const d = DC.detectarDondeCompro(texto);
  if (!d) return null;
  let respuesta;
  if (d.producto) {
    if (detectarBusquedaCerca(texto)) return null; // "dónde compro gasolina" → gasolinera cercana
    respuesta = await dondeComproDeTexto(userId, d.producto);
  } else {
    const foto = await ultimaFotoReciente(userId);
    respuesta = foto ? await dondeComproConFoto(userId, phone, foto.url, foto.ct) : DC.PEDIR_FOTO;
  }
  await guardarTurno(userId, phone, texto, respuesta);
  return respuesta;
}

// Respuesta a "¿Qué es lo que buscas?". null = no era para esto.
async function responderDondeComproQue(userId, phone, texto) {
  await clearState(phone);
  const t = texto.trim();
  if (/^(no|nada|cancela|cancelar|d[eé]jalo|ol[vb][ií]dalo)\s*[.!]*$/i.test(t)) return '👍 Listo.';
  // Una frase larga es otro pedido, no el nombre de un producto.
  if (t.split(/\s+/).length > 8) return null;
  const respuesta = await dondeComproDeTexto(userId, t);
  await guardarTurno(userId, phone, t, respuesta);
  return respuesta;
}

// ─── Mensaje programado: "a las 6:05 escríbele a Paola: ya voy" ──
// 1. El código reconoce las formas comunes.  2. Si no, y el mensaje habla de escribirle,
// mandarle, decirle o avisarle algo a alguien, Haiku saca a quién, qué y las palabras de la
// hora (la hora la calcula el código).  La conversación vive en lib/mensaje-programado-flujo.js.
// forzar: la asistente ya contestó que no envía mensajes; si Haiku tampoco ve un pedido, se
// explica cómo pedirlo. null = no era un mensaje programado.
async function intentarMensajeProgramado(userId, phone, texto, { forzar = false } = {}) {
  const porCodigo = detectarMensajeProgramado(texto);
  if (porCodigo?.nombre) return iniciarMensajeProgramado(userId, phone, texto, await loadState(phone));
  if (!forzar && !mencionaMensajeAOtro(texto)) return null;
  let detectado = null;
  try { detectado = await entenderMensajeConHaiku(texto); }
  catch (e) { console.error('[whatsapp] mensaje: Haiku falló:', e.message); }
  console.log('[whatsapp] mensaje: Haiku dice es_mensaje=', !!detectado, 'forzar=', forzar);
  if (!detectado) return forzar ? COMO_PEDIRLO : null;
  return (await iniciarMensajeProgramado(userId, phone, texto, await loadState(phone), { detectado })) || (forzar ? COMO_PEDIRLO : null);
}

async function mensajeProgramado(userId, phone, texto) {
  const respuesta = await intentarMensajeProgramado(userId, phone, texto);
  if (respuesta) await guardarTurno(userId, phone, texto, respuesta);
  return respuesta;
}

// ─── Ubicaciones (lugares guardados) ──────────────────────────
// Texto que es un pedido y no un nombre de lugar: incluye búsquedas y rutas, para que
// "búscame una droguería" después de un pin no quede guardado como nombre.
const PARECE_COMANDO = /(\$|\b\d{4,}\b|gast[oeé]|ingres[oa]|recuerd|agenda|registr|elimin|borr|b[uú]sca|cerca|d[oó]nde|ll[eé]v|ruta|c[oó]mo llego|escr[ií]b|\bdile\b|m[aá]ndale|env[ií]ale)/i;

// Mensaje canónico cuando hay colisión de nombre. Numerado para UX consistente
// con respuestas rápidas tipo botón.
function mensajeConflictoUbicacion(nombre) {
  return `⚠️ Ya tienes "${nombre}" guardada.\n\nResponde:\n1️⃣ Reemplazar la anterior\n2️⃣ Guardar con otro nombre\n3️⃣ Cancelar`;
}

// INSERT con dedup case-insensitive (índice ubicaciones_user_nombre_unique).
// Devuelve { ok, id } en éxito, { conflicto: {id, nombre} } si 23505, {} si otro error.
async function guardarUbicacion(userId, nombre, lat, lng, direccion, label) {
  const { data: nuevo, error } = await supabase.from('ubicaciones').insert({
    user_id: userId,
    nombre,
    latitud: lat,
    longitud: lng,
    direccion_texto: direccion || null,
    notas: label && label !== nombre ? `WhatsApp Label: ${label}` : null,
    created_via: 'whatsapp'
  }).select().single();

  if (!error) return { ok: true, id: nuevo.id };

  if (error.code === '23505') {
    const { data: existente } = await supabase
      .from('ubicaciones').select('id, nombre')
      .eq('user_id', userId)
      .ilike('nombre', nombre)
      .maybeSingle();
    return { conflicto: existente || { nombre, id: null } };
  }
  console.error('[ubicaciones] insert error:', error.message);
  return {};
}

// Maneja una ubicación entrante. Si trae caption/Label corto y razonable
// la guarda directo; si no, pide nombre via whatsapp_state.
async function procesarUbicacion(userId, phone, lat, lng, label, address, caption) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    return '⚠️ No pude leer las coordenadas de la ubicación.';
  }

  const sugerido = (caption || label || '').trim();
  const pareceComando = PARECE_COMANDO.test(sugerido);

  if (sugerido && sugerido.length <= 100 && !pareceComando) {
    const resultado = await guardarUbicacion(userId, sugerido, lat, lng, address, label);
    if (resultado.ok) return `✅ Guardé "${sugerido}" en tu lista de lugares.`;
    if (resultado.conflicto) {
      await saveState(phone, userId, 'location_conflict_resolution', {
        nuevo_lat: lat, nuevo_lng: lng,
        nuevo_direccion: address || null,
        nuevo_label: label || null,
        nombre_existente: resultado.conflicto.nombre,
        ubicacion_existente_id: resultado.conflicto.id
      }, 5);
      return mensajeConflictoUbicacion(resultado.conflicto.nombre);
    }
    return '⚠️ No pude guardar la ubicación. Inténtalo de nuevo.';
  }

  // Pedir nombre. Si vino Label de un rich location, ofrecerlo como sugerencia.
  await saveState(phone, userId, 'location_name', {
    lat, lng,
    direccion: address || null,
    label: label || null
  }, 10);

  const labelHint = label ? `\n(WhatsApp dice "${label}" — puedes usar ese nombre si quieres)` : '';
  return `📍 Recibí tu ubicación. ¿Con qué nombre la guardo? (responde solo el nombre)${labelHint}\nSi querías buscar algo cerca, dime qué (ej. "una droguería").`;
}

// ─── Handler principal (Twilio) ───────────────────────────────
// Los mensajes de Meta entran por /api/wa-meta y llegan a atenderMensaje con la misma forma.
module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return twimlOk(res, 405);

  const urlFirmada = urlDelWebhook(req);
  if (!firmaValida(TWILIO_TOKEN, req.headers['x-twilio-signature'], urlFirmada, req.body)) {
    console.warn('[whatsapp] firma de Twilio inválida. url=', urlFirmada, 'trae firma=', !!req.headers['x-twilio-signature']);
    return twimlOk(res, 403);
  }

  const b = req.body || {};
  // Ubicación: Twilio manda Latitude/Longitude/MessageType='location' cuando
  // el usuario comparte un pin. NumMedia=0 (no es media). Address/Label son
  // opcionales (Address solo si WhatsApp resolvió, Label solo en rich locations).
  // Respuesta citada (deslizar o "Responder" en WhatsApp): el sid del mensaje citado.
  await atenderMensaje({
    from: b.From || '', text: (b.Body || '').trim(), numMedia: parseInt(b.NumMedia || '0', 10),
    mediaUrl: b.MediaUrl0, mediaCt: b.MediaContentType0 || '', messageType: b.MessageType || '',
    lat: b.Latitude, lng: b.Longitude, address: b.Address || '', label: b.Label || '',
    citadoSid: b.OriginalRepliedMessageSid || ''
  });
  return twimlOk(res);
};

// Un mensaje entrante, venga de Twilio ("whatsapp:+57…") o de Meta ("meta:+57…"):
// las respuestas salen por el mismo canal porque van a `from`.
async function atenderMensaje(m) {
  const { from, text, numMedia, mediaUrl, mediaCt, messageType, citadoSid } = m;
  const latRaw = m.lat, lngRaw = m.lng, locAddress = m.address || '', locLabel = m.label || '';

  console.log('[whatsapp] in:', {
    canal: esCanalMeta(from) ? 'meta' : 'twilio', hasText: !!text, numMedia, mediaCt,
    messageType, hasLatLng: !!(latRaw && lngRaw), citado: !!citadoSid
  });

  // Sin From no hay nada que hacer.
  if (!from) return;

  const usuario = await findUserByPhone(from);
  if (!usuario) {
    await enviarWa(from,
      'Tu número no está vinculado a Kontrol. Agrégalo en la app: ⚙️ Configuración → Mi perfil.');
    return;
  }

  const phone = normalizePhone(from);
  // Cada mensaje abre la ventana de 24 h en que el bot puede escribir sin plantilla.
  const entranteAntes = usuario.whatsapp_ultimo_entrante_at || null;
  await marcarEntrante(usuario.id, from);

  try {
    // Botón "Ver avisos" de la plantilla de avisos pendientes: el texto completo.
    if (esCanalMeta(from) && (m.botonPayload === BOTON_VER || /^ver avisos$/i.test(text))) {
      await verAvisos(phone, from, citadoSid);
      return;
    }

    // Respuesta al "Responde cualquier cosa para seguir recibiendo tus avisos": solo se agradece.
    if (text && numMedia === 0 && await respondeVentana(phone, text, entranteAntes)) {
      await enviarWa(from, '👍 Listo, mañana te siguen llegando tus avisos por WhatsApp.');
      return;
    }

    // ─── Ubicación entrante: preempte cualquier estado o flujo. ──
    // El pin es una acción explícita; debe tener prioridad sobre flujos
    // anteriores (ej. usuario abandonó un payment_date y mandó un lugar).
    if (messageType === 'location' || (latRaw && lngRaw)) {
      const lat = parseFloat(latRaw);
      const lng = parseFloat(lngRaw);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
        await enviarWa(from, '⚠️ No pude leer las coordenadas de la ubicación.');
        return;
      }
      // Un pin con Label es un sitio elegido en el mapa, no donde está la persona.
      if (!locLabel) await guardarUbicacionActual(usuario.id, lat, lng);
      // Si una búsqueda estaba esperando la ubicación, el pin es la respuesta.
      const pendiente = await tomarPendiente(usuario.id);
      if (pendiente) {
        const respuesta = await buscarCerca(usuario.id, { lat, lng }, pendiente);
        await guardarTurno(usuario.id, phone, '[Ubicación]', respuesta);
        await enviarWa(from, respuesta);
        return;
      }
      const respuesta = await procesarUbicacion(usuario.id, phone, lat, lng, locLabel, locAddress, text);
      await enviarWa(from, respuesta);
      return;
    }

    // ─── PRIMER PASO: ¿es respuesta a un flujo multi-turno? ──────
    // Solo para mensajes de texto (no audio/foto).
    if (text && numMedia === 0) {
      let estado = await loadState(phone);
      // Avisos: la respuesta citada, una duda abierta o el mensaje con letras.
      const aviso = await respuestaAvisos(usuario.id, phone, from, text, estado, citadoSid);
      if (aviso) return;
      // Un mensaje programado a medias: su respuesta va primero. Si no era para él, se
      // cierra y devuelve el estado que había antes (una factura, un comprobante…).
      if (estado?.awaiting === MENSAJE_ESPERA) {
        const r = await responderMensajeProgramado(usuario.id, phone, text, estado);
        if (r) {
          await guardarTurno(usuario.id, phone, text, r);
          await enviarWa(from, r);
          return;
        }
        estado = await loadState(phone);
      }
      if (estado?.awaiting === DONDE_COMPRO_QUE) {
        const r = await responderDondeComproQue(usuario.id, phone, text);
        if (r) {
          await enviarWa(from, r);
          return;
        }
        estado = null;
      }
      // Rutina diaria: va antes que los pagos porque, con las dos pendientes, pregunta cuál.
      const rutina = await mensajeRutina(usuario.id, phone, text, estado);
      if (rutina) {
        await enviarWa(from, rutina);
        return;
      }
      if (RUTINA_ESPERAS.includes(estado?.awaiting)) estado = await loadState(phone);
      const flujo = await despacharRespuestaPago(usuario.id, phone, text, estado);
      if (flujo) {
        await enviarWa(from, flujo);
        return;
      }
      const mensaje = await mensajeProgramado(usuario.id, phone, text);
      if (mensaje) {
        await enviarWa(from, mensaje);
        return;
      }
      const compra = await dondeComproSinFoto(usuario.id, phone, text);
      if (compra) {
        await enviarWa(from, compra);
        return;
      }
      // Red final: lo que parece respuesta a un aviso no se pierde en la IA.
      if (await redAvisos(usuario.id, phone, from, text)) return;
    }

    // ─── Fallback: procesamiento normal ──────────────────────────
    let respuesta;
    if (numMedia > 0 && mediaUrl && mediaCt.startsWith('audio/')) {
      const buf = await bajarMedia(mediaUrl);
      const texto = await transcribirAudio(buf, mediaCt, usuario.id);
      if (!texto) {
        respuesta = 'No pude entender el audio, intenta de nuevo.';
      } else {
        console.log('[whatsapp] audio transcrito, longitud=', texto.length);
        let estado = await loadState(phone);
        if (await respuestaAvisos(usuario.id, phone, from, texto, estado, citadoSid)) return;
        let flujo = null;
        if (estado?.awaiting === MENSAJE_ESPERA) {
          flujo = await responderMensajeProgramado(usuario.id, phone, texto, estado);
          if (flujo) await guardarTurno(usuario.id, phone, texto, flujo);
          else estado = await loadState(phone);
        }
        if (!flujo && estado?.awaiting === DONDE_COMPRO_QUE) {
          flujo = await responderDondeComproQue(usuario.id, phone, texto);
          estado = null;
        }
        if (!flujo) {
          flujo = await mensajeRutina(usuario.id, phone, texto, estado);
          if (!flujo && RUTINA_ESPERAS.includes(estado?.awaiting)) estado = await loadState(phone);
        }
        if (!flujo && [FACTURA_ESPERA, PAGO_MEDIO, COMPROBANTE_ESPERA].includes(estado?.awaiting)) {
          flujo = await despacharRespuestaPago(usuario.id, phone, texto, estado);
        }
        if (!flujo) flujo = await mensajeProgramado(usuario.id, phone, texto);
        if (!flujo) flujo = await dondeComproSinFoto(usuario.id, phone, texto);
        if (!flujo && await redAvisos(usuario.id, phone, from, texto)) return;
        respuesta = flujo || ((await procesarConIA(usuario.id, phone, texto)) + await Avisos.recordarDuda(phone));
      }
    } else if (numMedia > 0 && mediaUrl && mediaCt.startsWith('image/')) {
      respuesta = await procesarFoto(usuario.id, phone, mediaUrl, mediaCt, text);
    } else if (text) {
      // Si quedó una respuesta sin aclarar, se recuerda una vez.
      respuesta = (await procesarConIA(usuario.id, phone, text)) + await Avisos.recordarDuda(phone);
    } else {
      respuesta = 'Envíame un mensaje o una nota de voz.';
    }

    await enviarWa(from, respuesta);
    return;
  } catch (e) {
    console.error('[whatsapp] error:', e.message, e.stack);
    await enviarWa(from, '⚠️ Hubo un error procesando tu mensaje.');
  }
}

module.exports.atenderMensaje = atenderMensaje;

// ─── "Ver avisos" (plantilla kontrol_avisos_cuenta) ────────────────
// Manda el aviso completo que la plantilla anunciaba. Los avisos pasan a apuntar al mensaje
// nuevo: la respuesta citada a ese mensaje (o a la plantilla) los sigue encontrando.
async function verAvisos(phone, from, citadoSid) {
  let plantillaId = null, texto = null;
  const citado = citadoSid ? await Meta.saliente(citadoSid) : null;
  if (citado?.plantilla === PLANTILLA_VER && citado.texto) { plantillaId = citadoSid; texto = citado.texto; }
  else {
    const ultima = await Meta.ultimaConVer(phone);
    if (ultima) { plantillaId = ultima.wamid; texto = ultima.texto; }
  }
  if (!texto) { await enviarWa(from, '👍 No tienes avisos pendientes por ver.'); return; }
  const nuevo = await enviarWa(from, texto);
  if (nuevo) {
    const { error } = await supabase.from('whatsapp_alerts').update({ twilio_sid: nuevo }).eq('twilio_sid', plantillaId);
    if (error) console.warn('[whatsapp] ver avisos:', error.message);
  }
}

// ─── Dispatcher para flujos de pagos / multi-turno ───────────────
// Devuelve la respuesta a enviar (string), o null si no aplica
// (entonces el caller continúa al flujo normal AI).
async function despacharRespuestaPago(userId, phone, text, estado) {
  const lower = text.toLowerCase().trim();
  const medioDicho = medioDelTexto(lower);
  const sinMedio = medioDicho ? sinElMedio(lower) : lower;

  // 0a. Pago recién marcado esperando su medio. Si la respuesta no es un medio, el pago
  //     queda "Sin medio" y el mensaje sigue su camino normal.
  if (estado?.awaiting === PAGO_MEDIO) {
    const { payment_id, nombre, factura } = estado.context || {};
    await clearState(phone);
    if (factura) await saveState(phone, userId, FACTURA_ESPERA, factura, FACTURA_TTL_MIN);
    if (medioDicho) {
      const sigueFactura = factura ? `\n\n🧾 Sigo con tu factura: ${resumenFactura(factura)}. ¿La guardo? Responde sí o no` : '';
      const { error } = await supabase.from('payments').update({ medio_pago: medioDicho })
        .eq('id', payment_id).eq('user_id', userId);
      if (error) {
        console.error('[whatsapp] medio de pago:', error.message);
        return `⚠️ No pude guardar el medio. Ponlo en la app, en el detalle del pago.${sigueFactura}`;
      }
      return (await conAvisosLimite(userId, `👍 Listo, *${nombre}* quedó pagado con ${textoMedio(medioDicho)}.`)) + sigueFactura;
    }
    // Un "sí", "no" o "1" suelto aquí no responde un aviso: podría aplazar o marcar otro pago.
    if (/^(no|nop|ninguno|no s[eé]|d[eé]jalo)\s*[.,!]?\s*$/i.test(lower)) {
      return `👍 Listo, *${nombre}* queda pagado sin medio.${factura ? `\n\n🧾 Sigo con tu factura: ${resumenFactura(factura)}. ¿La guardo? Responde sí o no` : ''}`;
    }
    if (/^(s[ií]|1|2|1️⃣|2️⃣|listo|ok)\s*[.,!]?\s*$/i.test(lower)) {
      await esperarMedio(phone, userId, { id: payment_id, nombre }, factura);
      return `*${nombre}* ya quedó pagado. ${PREGUNTA_MEDIO}`;
    }
    estado = factura ? { awaiting: FACTURA_ESPERA, context: factura } : null;
  }

  // 0b. Comprobante esperando respuesta: sí/no, "me entró"/"lo pagué" o el nombre del pago.
  if (estado?.awaiting === COMPROBANTE_ESPERA) {
    const r = await responderComprobante(userId, phone, text, estado.context || {});
    if (r) { await guardarTurno(userId, phone, text.trim(), r); return r; }
    return null;
  }

  // 0. Factura esperando respuesta. Va primero: aquí "sí" guarda la factura y NO marca
  //    como pagado el último pago avisado.
  const facturaPendiente = estado?.awaiting === FACTURA_ESPERA ? estado.context : null;
  if (facturaPendiente) {
    const t = text.trim();
    if (FACTURA_SI.test(t)) {
      const r = await confirmarFactura(userId, phone, facturaPendiente);
      await guardarTurno(userId, phone, t, r);
      return r;
    }
    if (FACTURA_NO.test(t)) {
      await clearState(phone);
      const r = '👍 Listo, no guardé nada.';
      await guardarTurno(userId, phone, t, r);
      return r;
    }
    // Otra cosa la atiende la IA y la factura sigue pendiente.
    if (!RESPUESTA_AVISO.test(t) && !(medioDicho && (sinMedio === '' || RESPUESTA_AVISO.test(sinMedio)))) return null;
    // 1, 2, "listo"… son de los avisos. Sin aviso pendiente, se aclara y no se adivina.
    if (!(await pagoEnEspera(userId))) return `Para la factura de ${facturaPendiente.nombre} responde sí o no.`;
  }
  if (estado?.awaiting === FACTURA_ATENDIDA && (FACTURA_SI.test(text.trim()) || FACTURA_NO.test(text.trim()))) {
    return `La factura de ${estado.context?.nombre || 'tu foto'} ya quedó guardada. Si respondías un aviso de pago, usa 1 o 2.`;
  }
  if (estado?.awaiting === FACTURA_VENCIDA && (FACTURA_SI.test(text.trim()) || FACTURA_NO.test(text.trim()))) {
    return `La factura de ${estado.context?.nombre || 'tu foto'} ya venció y no guardé nada. Mándala otra vez si la quieres registrar. Si respondías un aviso de pago, usa 1 o 2.`;
  }

  // 1d. Estado event_1h_response: respuesta a "¿necesitas recordatorio de salida?"
  //     1 = sí (no hacemos nada — el modoQuinceMinAntes automático lo enviará)
  //     2 = no (marca notificado_15min=true para suprimir el aviso automático)
  if (estado?.awaiting === 'event_1h_response') {
    // Solo "1" o "2" exactos: "2 pm" puede ser la respuesta a "¿A qué hora?" de otro evento.
    const num = /^[12](️?⃣)?\s*[.,!]?$/.test(lower) ? parseInt(lower, 10) : NaN;
    const { event_id, titulo } = estado.context || {};
    await clearState(phone);
    // Una respuesta no esperada devuelve null → pasa al AI normal.
    return aplicarRespuestaEvento(userId, event_id, titulo, num);
  }

  // 2. Estado payment_date: usuario está dando la nueva fecha para un pago aplazado
  if (estado?.awaiting === 'payment_date') {
    const { payment_id, factura } = estado.context || {};
    await clearState(phone);
    // Si había una factura pendiente vuelve a quedar esperando su respuesta.
    const conFactura = async (msg) => {
      if (!factura) return msg;
      const ok = await saveState(phone, userId, FACTURA_ESPERA, factura, FACTURA_TTL_MIN);
      return ok ? `${msg}\n\n🧾 Sigo con tu factura: ${resumenFactura(factura)}. ¿La guardo? Responde sí o no` : `${msg}\n\n⚠️ Perdí la factura pendiente de ${factura.nombre}. Mándala otra vez.`;
    };
    const nuevaFecha = await parsearFechaEspanol(text);
    if (!nuevaFecha) return conFactura('No entendí la fecha. Cámbiala desde la app cuando puedas.');
    // Reseteamos las flags de notificación para que vuelva a recordar en la nueva fecha.
    // notificado_fecha=null limpia el dedup diario del recordatorio de pagos.
    const { error } = await supabase.from('payments')
      .update({ fecha_limite: nuevaFecha, notificado_pago: false, notificado_6pm: false, notificado_fecha: null })
      .eq('id', payment_id).eq('user_id', userId);
    if (error) { console.error('[whatsapp] postpone error:', error.message); return conFactura('⚠️ No pude posponer el pago.'); }
    return conFactura(`🗓️ Listo, lo aplacé para ${nuevaFecha}.`);
  }

  // 2b. Estado location_name: usuario mandó ubicación, le pedimos el nombre.
  //     Orden: cancelar → comando (cae a IA normal) → nombre → guardar.
  if (estado?.awaiting === 'location_name') {
    const txt = text.trim();
    if (/^(no|nop|cancelar|ol[vw][íi]dalo|d[ée]jalo)\s*\.?$/i.test(txt)) {
      await clearState(phone);
      return 'Ok, no la guardé.';
    }
    if (PARECE_COMANDO.test(txt)) {
      // Comando: el usuario abandonó el flujo. Limpiamos y delegamos a IA.
      await clearState(phone);
      return null;
    }
    if (txt.length > 100) return 'El nombre es muy largo. Dame uno más corto (máx 100 caracteres).';

    const { lat, lng, direccion, label } = estado.context || {};
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      await clearState(phone);
      return '⚠️ Se perdió la ubicación. Mándamela de nuevo.';
    }
    const resultado = await guardarUbicacion(userId, txt, lat, lng, direccion, label);
    if (resultado.ok) {
      await clearState(phone);
      return `✅ Guardé "${txt}" en tu lista de lugares.`;
    }
    if (resultado.conflicto) {
      await saveState(phone, userId, 'location_conflict_resolution', {
        nuevo_lat: lat, nuevo_lng: lng,
        nuevo_direccion: direccion, nuevo_label: label,
        nombre_existente: resultado.conflicto.nombre,
        ubicacion_existente_id: resultado.conflicto.id
      }, 5);
      return mensajeConflictoUbicacion(resultado.conflicto.nombre);
    }
    return '⚠️ No pude guardar. Intenta de nuevo.';
  }

  // 2c. Estado location_conflict_resolution: 3 opciones numeradas.
  //     1 = reemplazar, 2 = guardar con otro nombre (sub-estado), 3 = cancelar.
  //     Acepta dígitos, emojis (1️⃣), palabras (uno/dos/tres) y verbales
  //     (reemplazar/cancelar/sí/no).
  if (estado?.awaiting === 'location_conflict_resolution') {
    const txt = text.trim();
    const lower2 = txt.toLowerCase();
    const ctx = estado.context || {};
    const { nuevo_lat, nuevo_lng, nuevo_direccion, nuevo_label,
            nombre_existente, ubicacion_existente_id } = ctx;

    // Opción 3 — cancelar
    if (/^(3|3️⃣|tres|cancelar|no|nop|ol[vw][íi]dalo|d[ée]jalo)\s*\.?$/i.test(lower2)) {
      await clearState(phone);
      return 'Ok, no la guardé.';
    }
    // Opción 1 — reemplazar
    if (/^(1|1️⃣|uno|reemplazar|reempl[áa]zal[ao]|cambia|s[íi])\s*\.?$/i.test(lower2)) {
      if (!ubicacion_existente_id) {
        await clearState(phone);
        return '⚠️ Se perdió la referencia. Mándamela de nuevo.';
      }
      const { error } = await supabase.from('ubicaciones').update({
        latitud: nuevo_lat,
        longitud: nuevo_lng,
        direccion_texto: nuevo_direccion || null,
        notas: nuevo_label && nuevo_label !== nombre_existente ? `WhatsApp Label: ${nuevo_label}` : null,
        updated_at: new Date().toISOString()
      }).eq('id', ubicacion_existente_id).eq('user_id', userId);
      await clearState(phone);
      if (error) { console.error('[ubicaciones] reemplazar error:', error.message); return '⚠️ No pude reemplazar.'; }
      return `✅ Actualicé "${nombre_existente}" con la nueva ubicación.`;
    }
    // Opción 2 — guardar con otro nombre → sub-estado a espera del nombre
    if (/^(2|2️⃣|dos|nuevo|otro|usar\s+otro)\b/i.test(lower2)) {
      await saveState(phone, userId, 'location_new_name_after_conflict', ctx, 5);
      return '📝 Dale, ¿con qué nombre la guardo? (responde solo el nombre)';
    }
    // No matchea — ayuda
    return 'No entendí. Responde:\n1️⃣ Reemplazar\n2️⃣ Guardar con otro nombre\n3️⃣ Cancelar';
  }

  // 2d. Estado location_new_name_after_conflict: el usuario eligió opción 2 y
  //     ahora le pedimos el nombre nuevo. Si TAMBIÉN colisiona, volvemos al
  //     location_conflict_resolution con los nuevos datos.
  if (estado?.awaiting === 'location_new_name_after_conflict') {
    const txt = text.trim();
    if (/^(no|nop|cancelar|ol[vw][íi]dalo|d[ée]jalo)\s*\.?$/i.test(txt)) {
      await clearState(phone);
      return 'Ok, no la guardé.';
    }
    if (PARECE_COMANDO.test(txt)) {
      await clearState(phone);
      return null;
    }
    if (txt.length > 100) return 'El nombre es muy largo. Dame uno más corto (máx 100 caracteres).';

    const ctx = estado.context || {};
    const { nuevo_lat, nuevo_lng, nuevo_direccion, nuevo_label } = ctx;
    if (!Number.isFinite(nuevo_lat) || !Number.isFinite(nuevo_lng)) {
      await clearState(phone);
      return '⚠️ Se perdió la ubicación. Mándamela de nuevo.';
    }
    const resultado = await guardarUbicacion(userId, txt, nuevo_lat, nuevo_lng, nuevo_direccion, nuevo_label);
    if (resultado.ok) {
      await clearState(phone);
      return `✅ Guardé "${txt}" en tu lista de lugares.`;
    }
    if (resultado.conflicto) {
      // El nombre nuevo también existe — volver al menú numerado.
      await saveState(phone, userId, 'location_conflict_resolution', {
        nuevo_lat, nuevo_lng, nuevo_direccion, nuevo_label,
        nombre_existente: resultado.conflicto.nombre,
        ubicacion_existente_id: resultado.conflicto.id
      }, 5);
      return mensajeConflictoUbicacion(resultado.conflicto.nombre);
    }
    return '⚠️ No pude guardar. Intenta de nuevo.';
  }

  // 3. Sin estado pero el texto se parece a una confirmación SI/NO/1/2.
  //    Buscamos el pago activo del usuario y lo procesamos.
  // Regex expandida — acepta dígitos, emojis 1️⃣/2️⃣, sí/si/listo/ok/pagué,
  // no/aplazar/después. Mensajes que no encajen y haya pago activo: pedimos
  // que aclare (solo si el msg es corto, para no interceptar comandos largos).
  // "sí, con tarjeta", "1 Nequi" o solo "efectivo" también son un sí, con su medio.
  const esSi = /^(s[ií]|1|1️⃣|listo|ok|pagu[eé]|ya\s+pagu[eé])\s*[.,!]?\s*$/i.test(sinMedio) || (!!medioDicho && sinMedio === '');
  const esNo = /^(no|2|2️⃣|aplazar|despu[ée]s)\s*[.,!]?\s*$/i.test(lower);
  if ((esSi || esNo) && await anaEsperaRespuesta(phone)) return null;

  const pago = await pagoEnEspera(userId);
  if (!pago) return null; // No hay pago esperando → procesar como AI normal

  if (esSi || esNo) return aplicarRespuestaPago(userId, phone, pago, esSi, medioDicho, facturaPendiente);

  // Cualquier otra cosa no es respuesta al pago: "ya hice lo del contador" o "agéndame
  // X" son pedidos normales, por cortos que sean. La IA los atiende, y el aviso del
  // pago vuelve a preguntar al día siguiente.
  return null;
}

// "Sí" marca el pago; "no" pregunta para cuándo se aplaza.
async function aplicarRespuestaPago(userId, phone, pago, esSi, medioDicho, facturaPendiente) {
  if (!esSi) {
    await saveState(phone, userId, 'payment_date', { payment_id: pago.id, ...(facturaPendiente ? { factura: facturaPendiente } : {}) }, 60);
    return `OK, ¿para cuándo lo pospones? Dime la fecha (ej: "25 de mayo" o "el viernes").`;
  }
  const cop = n => new Intl.NumberFormat('es-CO', { style: 'currency', currency: 'COP', minimumFractionDigits: 0 }).format(n);
  const hoy = colombiaDateString();
  const { error } = await supabase.from('payments')
    .update({ status: 'pagado', fecha_pago: hoy, ...(medioDicho ? { medio_pago: medioDicho } : {}) })
    .eq('id', pago.id).eq('user_id', userId);
  if (error) { console.error('[whatsapp] confirm paid error:', error.message); return '⚠️ Error marcando como pagado.'; }
  const hecho = `✅ Marqué *${pago.nombre}* (${cop(pago.monto)}) como pagado hoy`;
  if (medioDicho) return conAvisosLimite(userId, `${hecho} con ${textoMedio(medioDicho)}.`);
  // Sin medio se pregunta con palabras; si no contesta, queda "Sin medio".
  return (await esperarMedio(phone, userId, pago, facturaPendiente)) ? `${hecho}.\n\n${PREGUNTA_MEDIO}` : `${hecho}.`;
}

// Respuesta a "¿Necesitas recordatorio de salida?": 1 = sí, 2 = no. Otra cosa = null.
async function aplicarRespuestaEvento(userId, eventId, titulo, num) {
  if (num === 1) return `✅ Listo, te aviso 15 min antes de *${titulo}*.`;
  if (num !== 2) return null;
  const { error } = await supabase.from('events')
    .update({ notificado_15min: true })
    .eq('id', eventId).eq('user_id', userId);
  if (error) console.warn('[whatsapp] event_1h opt-out error:', error.message);
  return `👍 OK, no te aviso de nuevo sobre *${titulo}*.`;
}

// ─── Ventana de 24 h de WhatsApp ────────────────────────────────
// Fuera de ella Twilio rechaza (63016) todo mensaje que no sea plantilla. El cron manda
// "Responde cualquier cosa…" unas 22 h después del último mensaje (api/reminders-cron.js).
// Cada número tiene su propia ventana: la de Twilio y la de Meta se guardan aparte.
async function marcarEntrante(userId, from) {
  const columna = esCanalMeta(from) ? 'whatsapp_meta_entrante_at' : 'whatsapp_ultimo_entrante_at';
  const { error } = await supabase.from('profiles').update({ [columna]: new Date().toISOString() }).eq('id', userId);
  if (error) console.warn('[whatsapp] marcar entrante:', error.message);
}
// ¿Lo último que le mandamos fue el recordatorio de la ventana, y no ha escrito desde entonces?
// Una respuesta corta ("ok", "sí", "listo") es para él: no debe marcar un pago ni una rutina.
async function respondeVentana(phone, text, entranteAntes) {
  if (text.trim().split(/\s+/).length > 4) return false;
  const { data, error } = await supabase.from('whatsapp_alerts').select('tipo, ultimo_intento_at')
    .eq('telefono', phone).in('estado', ['aceptado', 'entregado'])
    .order('ultimo_intento_at', { ascending: false }).limit(1);
  if (error || !data?.length || data[0].tipo !== 'ventana_recordatorio') return false;
  const enviado = new Date(data[0].ultimo_intento_at).getTime();
  return Date.now() - enviado < 6 * 3600 * 1000 && (!entranteAntes || new Date(entranteAntes).getTime() < enviado);
}

// ─── Varios avisos a la vez (lib/avisos-flujo.js) ───────────────
function depsAvisos(phone) {
  return {
    saveState, clearState,
    // Una pregunta de Ana más nueva que el aviso se queda con su "sí" o su número.
    anaPregunta: () => anaEsperaRespuesta(phone, t => String(t || '').includes('?')),
    textoCitado
  };
}
// El texto de un mensaje del bot por su SID o id de Meta (respuesta citada que no está entre los avisos).
// En Meta no se puede releer un mensaje: su texto se guardó al enviarlo (whatsapp_salientes).
async function textoCitado(sid) {
  if (/^wamid\./.test(String(sid))) return Meta.textoSaliente(sid);
  if (!TWILIO_SID || !TWILIO_TOKEN || !/^(SM|MM)[0-9a-f]{32}$/i.test(String(sid))) return null;
  try {
    const auth = Buffer.from(`${TWILIO_SID}:${TWILIO_TOKEN}`).toString('base64');
    const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${TWILIO_SID}/Messages/${sid}.json`, { headers: { Authorization: `Basic ${auth}` } });
    if (!r.ok) { console.warn('[whatsapp] texto citado:', r.status); return null; }
    return (await r.json()).body || null;
  } catch (e) { console.warn('[whatsapp] texto citado:', e.message); return null; }
}
async function enviarAviso(userId, phone, from, entrada, r) {
  const sid = await enviarWa(from, r.texto);
  if (r.dudaId) await Avisos.guardarSidPregunta(r.dudaId, sid);
  // Las preguntas se siguen por su duda guardada; en la charla se confundirían con las de Ana.
  if (!r.texto.includes('?')) await guardarTurno(userId, phone, entrada.trim(), r.texto);
}
// true si el mensaje era respuesta a avisos (y ya se contestó).
async function respuestaAvisos(userId, phone, from, texto, estado, citadoSid) {
  let r = null;
  try { r = await Avisos.responderAvisos(userId, phone, texto, estado, citadoSid, depsAvisos(phone)); }
  catch (e) { console.error('[whatsapp] avisos:', e.message); }
  if (!r) return false;
  await enviarAviso(userId, phone, from, texto, r);
  return true;
}
async function redAvisos(userId, phone, from, texto) {
  let r = null;
  try { r = await Avisos.redDeAvisos(userId, phone, texto, await loadState(phone), depsAvisos(phone)); }
  catch (e) { console.error('[whatsapp] red de avisos:', e.message); }
  if (!r) return false;
  await enviarAviso(userId, phone, from, texto, r);
  return true;
}

// ─── Rutina diaria por WhatsApp (lib/rutinas-flujo.js) ──────────
// Pago avisado hoy y sin pagar: junto a una rutina pendiente, un "1" es ambiguo.
async function pagoAvisadoHoy(userId) {
  const { data, error } = await supabase.from('payments').select('*')
    .eq('user_id', userId).neq('status', 'pagado').eq('notificado_fecha', colombiaDateString())
    .order('fecha_limite', { ascending: false }).limit(1).maybeSingle();
  if (error) { console.warn('[whatsapp] pagoAvisadoHoy error:', error.message); return null; }
  return data;
}

// Crear una rutina o responder su aviso. null = el mensaje no era de rutinas.
async function mensajeRutina(userId, phone, texto, estado) {
  const deps = {
    // Hay rutinas pendientes casi todo el día: cualquier pregunta de Ana más nueva que el
    // aviso (también "¿confirmas?") se queda con su "sí", "no" o número.
    anaPregunta: () => anaEsperaRespuesta(phone, t => String(t || '').includes('?')),
    pagoDeHoy: () => pagoAvisadoHoy(userId),
    aplicarPago: async (id, esSi, factura) => {
      const { data: pago } = await supabase.from('payments').select('*')
        .eq('id', id).eq('user_id', userId).neq('status', 'pagado').maybeSingle();
      return pago ? aplicarRespuestaPago(userId, phone, pago, esSi, null, factura) : 'Ese pago ya no está pendiente.';
    },
    aplicarActividad: async (opcion, respuesta) => {
      await clearState(phone);
      return aplicarRespuestaEvento(userId, opcion.id, opcion.nombre, Number(respuesta));
    }
  };
  let respuesta = await crearRutina(userId, phone, texto, estado);
  if (!respuesta) {
    // La pregunta de la hora ya se cerró: queda la que hubiera antes (o ninguna).
    if (estado?.awaiting === RUTINA_HORA) estado = await loadState(phone);
    respuesta = await responderRutina(userId, phone, texto, estado, deps);
  }
  // Las preguntas propias ("¿Es por…?", "¿Con qué pagaste?") se siguen por su estado: en la
  // charla se confundirían con una pregunta de Ana sin contestar.
  if (respuesta && !respuesta.includes('?')) await guardarTurno(userId, phone, texto.trim(), respuesta);
  return respuesta;
}
