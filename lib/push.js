// /lib/push.js — Notificaciones push del navegador (Web Push), respaldo de WhatsApp.
//
// Cuándo sale una push por un aviso (whatsapp_alerts):
//   • WhatsApp no lo entregó: 63016 (fuera de las 24 h), 63015 (sandbox vencido) u otro error.
//   • El usuario pidió push siempre (profiles.push_siempre), además de WhatsApp.
// push_at marca el aviso (reclamo atómico): nunca salen dos push por el mismo aviso.
// Los botones de la notificación (Hecho / No hecho, Pagado…) llevan un token firmado con el
// que /api/push marca sin sesión, solo ese aviso, por 3 días.
//
// Claves: VAPID_PUBLIC_KEY y VAPID_PRIVATE_KEY en Vercel. El token se firma con CRON_SECRET.

const crypto = require('crypto');
const webpush = require('web-push');
const supabase = require('./supabase');

const SUJETO = 'https://kontrol-app-eight.vercel.app';
const VIDA_TOKEN_MS = 3 * 24 * 3600 * 1000;
// No se mandan por push: son del propio WhatsApp.
const SOLO_WHATSAPP = new Set(['renovacion_prueba', 'ventana_recordatorio']);

let listo = null;
function configurar() {
  if (listo !== null) return listo;
  const pub = process.env.VAPID_PUBLIC_KEY, priv = process.env.VAPID_PRIVATE_KEY;
  listo = !!(pub && priv);
  if (listo) webpush.setVapidDetails(SUJETO, pub, priv);
  else console.error('[push] faltan VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY');
  return listo;
}

// ─── Token de los botones ─────────────────────────────────────
const b64 = s => Buffer.from(s).toString('base64url');
const firma = s => crypto.createHmac('sha256', process.env.CRON_SECRET || '').update(s).digest('base64url');
function firmar(datos) {
  const cuerpo = b64(JSON.stringify({ ...datos, x: Date.now() + VIDA_TOKEN_MS }));
  return `${cuerpo}.${firma(cuerpo)}`;
}
function verificar(token) {
  const [cuerpo, sello] = String(token || '').split('.');
  if (!cuerpo || !sello || !process.env.CRON_SECRET) return null;
  const esperado = firma(cuerpo);
  if (sello.length !== esperado.length || !crypto.timingSafeEqual(Buffer.from(sello), Buffer.from(esperado))) return null;
  try {
    const d = JSON.parse(Buffer.from(cuerpo, 'base64url').toString());
    return d.x > Date.now() ? d : null;
  } catch (e) { return null; }
}

// ─── Qué dice cada notificación ───────────────────────────────
const PANTALLA = {
  rutina_aviso: 'rutina', rutina_resumen: 'rutina', pago_recordatorio: 'pagos', limite_pago: 'pagos',
  recordatorio_agenda: 'agenda', recordatorio_1h: 'agenda', recordatorio_15min: 'agenda',
  recordatorio_temprano: 'agenda', mensaje_programado: 'agenda', recordatorio_nota: 'listado', tope_ingreso: 'caja'
};
const PANTALLA_ITEM = { rutina: 'rutina', proyecto: 'rutina', pago: 'pagos', actividad: 'agenda' };
const limpio = t => String(t || '').replace(/\*/g, '').replace(/\n{2,}/g, '\n').trim();
const ACCIONES = {
  rutina: [{ action: '1', title: '✅ Hecho' }, { action: '2', title: '✖️ No hecho' }],
  pago: [{ action: '1', title: '✅ Ya pagué' }],
  actividad: [{ action: '1', title: 'Avísame 15 min antes' }, { action: '2', title: 'No hace falta' }]
};

/** Las notificaciones de un aviso: una por cosa que se puede responder; si no, una con su texto. */
function notificacionesDe(alerta, userId) {
  const items = (Array.isArray(alerta.items) ? alerta.items : []).filter(Boolean);
  const pantalla = PANTALLA[alerta.tipo] || 'inicio';
  if (items.length) {
    return items.map(it => {
      const base = { url: `/?abrir=${PANTALLA_ITEM[it.tipo] || pantalla}`, tag: `kontrol-${it.tipo}-${it.id || `${it.rutina_id}-${it.toma || 1}-${it.fecha}`}` };
      if (it.tipo === 'proyecto') return { ...base, titulo: `💼 ${it.nombre}`, cuerpo: '¿Cuántas horas trabajaste hoy? Anótalas en la app.' };
      const token = firmar({ u: userId, a: alerta.id, i: it });
      if (it.tipo === 'rutina') return { ...base, titulo: `⏰ ${it.nombre}`, cuerpo: '¿Ya lo hiciste?', acciones: ACCIONES.rutina, token };
      if (it.tipo === 'pago') return { ...base, titulo: `🔔 Pago ${it.nombre}`, cuerpo: it.detalle ? `${it.detalle}. ¿Lo pagaste?` : '¿Lo pagaste?', acciones: ACCIONES.pago, token };
      return { ...base, titulo: `⏰ ${it.nombre}${it.detalle ? ` ${it.detalle}` : ''}`, cuerpo: '¿Quieres que te avise 15 min antes de salir?', acciones: ACCIONES.actividad, token };
    });
  }
  const lineas = limpio(alerta.mensaje).split('\n');
  const enlace = (String(alerta.mensaje || '').match(/https:\/\/wa\.me\/\S+/) || [])[0] || null;
  const cuerpo = lineas.slice(1).filter(l => !l.includes('wa.me/')).join('\n').slice(0, 240);
  return [{
    titulo: lineas[0].slice(0, 90) || 'Kontrol', cuerpo, url: `/?abrir=${pantalla}`, tag: `kontrol-aviso-${alerta.id}`,
    ...(enlace ? { enlace, acciones: [{ action: 'abrir', title: 'Abrir chat' }] } : {})
  }];
}

// ─── Enviar ───────────────────────────────────────────────────
async function suscripciones(userId) {
  const { data, error } = await supabase.from('push_suscripciones').select('id, endpoint, p256dh, auth').eq('user_id', userId);
  if (error) console.error('[push] suscripciones:', error.message);
  return data || [];
}

// Envía a todos los aparatos del usuario. Devuelve cuántos la recibieron.
async function enviarAUsuario(userId, notificaciones) {
  if (!configurar() || !notificaciones.length) return 0;
  const subs = await suscripciones(userId);
  let ok = 0;
  for (const s of subs) {
    let entregadas = 0;
    for (const n of notificaciones) {
      try {
        await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify(n), { TTL: 12 * 3600, urgency: 'high' });
        entregadas++;
      } catch (e) {
        // 404/410: el aparato ya no acepta (desinstaló o quitó el permiso).
        if (e.statusCode === 404 || e.statusCode === 410) {
          await supabase.from('push_suscripciones').delete().eq('id', s.id);
          break;
        }
        console.error('[push] envío falló, código', e.statusCode || e.message);
      }
    }
    if (entregadas) {
      ok++;
      await supabase.from('push_suscripciones').update({ ultimo_ok_at: new Date().toISOString() }).eq('id', s.id);
    }
  }
  return ok;
}

/**
 * Manda por push estos avisos (filas de whatsapp_alerts con id, tipo, mensaje, items, telefono).
 * porFallo: WhatsApp no los entregó → si la push llega, quedan 'por_push' y no se reenvían.
 * Devuelve cuántos avisos salieron por push.
 */
async function pushDeAvisos(alertas, { porFallo = true } = {}) {
  const lista = (alertas || []).filter(a => a && !SOLO_WHATSAPP.has(a.tipo));
  if (!lista.length) return 0;
  const tels = [...new Set(lista.map(a => a.telefono).filter(Boolean))];
  const { data: perfiles } = await supabase.from('profiles').select('id, telefono').in('telefono', tels);
  const userDe = Object.fromEntries((perfiles || []).map(p => [p.telefono, p.id]));
  let enviados = 0;
  for (const a of lista) {
    const userId = userDe[a.telefono];
    if (!userId) continue;
    // Reclamo: Twilio puede avisar dos veces el mismo fallo.
    const { data: mio } = await supabase.from('whatsapp_alerts').update({ push_at: new Date().toISOString() })
      .eq('id', a.id).is('push_at', null).select('id');
    if (!mio?.length) continue;
    const llegaron = await enviarAUsuario(userId, notificacionesDe(a, userId));
    if (!llegaron) {
      await supabase.from('whatsapp_alerts').update({ push_at: null }).eq('id', a.id);
      continue;
    }
    enviados++;
    if (porFallo) await supabase.from('whatsapp_alerts').update({ estado: 'por_push' }).eq('id', a.id).in('estado', ['fallido', 'en_espera']);
  }
  return enviados;
}

module.exports = { firmar, verificar, notificacionesDe, enviarAUsuario, pushDeAvisos, configurar, SOLO_WHATSAPP };
