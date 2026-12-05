// /api/push.js — Notificaciones push del navegador.
//   GET                          → { clave } pública VAPID para suscribirse
//   POST { accion: 'estado' }     → { suscrito, siempre }                     (con sesión)
//   POST { accion: 'suscribir', suscripcion, agente }                         (con sesión)
//   POST { accion: 'quitar', endpoint }                                       (con sesión)
//   POST { accion: 'preferencia', siempre }                                   (con sesión)
//   POST { accion: 'probar' }      → manda una notificación de prueba          (con sesión)
//   POST { accion: 'responder', token, r } → botón de la notificación. Sin sesión: el token
//        firmado (lib/push.js) solo permite responder ese aviso.

const supabase = require('../lib/supabase');
const { quienLlama } = require('../lib/auth');
const { verificar, enviarAUsuario, configurar } = require('../lib/push');
const { aplicar, pendientes } = require('../lib/avisos-flujo');

const ENDPOINT_OK = /^https:\/\/[^\s]{10,900}$/;

async function responder(body) {
  const d = verificar(body.token);
  if (!d || !['1', '2'].includes(String(body.r))) return { status: 400, json: { error: 'Ese botón ya venció. Ábrelo en la app.' } };
  const { u: userId, a: alertaId, i: item } = d;
  const { data: fila } = await supabase.from('whatsapp_alerts').select('id, respondidos').eq('id', alertaId).maybeSingle();
  const filas = fila ? [fila] : [];
  const respondidos = new Set(filas.flatMap(f => (Array.isArray(f.respondidos) ? f.respondidos : [])));
  const siguen = await pendientes(userId, [item], respondidos);
  if (!siguen.length) return { status: 200, json: { texto: `${item.nombre}: ya estaba respondido.` } };
  const { data: perfil } = await supabase.from('profiles').select('telefono').eq('id', userId).maybeSingle();
  // Desde la notificación no se abren preguntas de WhatsApp (medio de pago, nueva fecha).
  const deps = { saveState: async () => false, clearState: async () => {} };
  const texto = await aplicar(userId, perfil?.telefono || '', [{ item, r: String(body.r) }], { filas, contexto: [], estado: null, deps });
  return { status: 200, json: { texto: texto.replace(/\*/g, '') } };
}

module.exports = async function handler(req, res) {
  if (req.method === 'GET') return res.json({ clave: process.env.VAPID_PUBLIC_KEY || null });
  if (req.method !== 'POST') return res.status(405).end();
  const body = req.body || {};
  try {
    if (body.accion === 'responder') {
      const r = await responder(body);
      return res.status(r.status).json(r.json);
    }
    const quien = await quienLlama(req);
    if (!quien.ok || !quien.userId) return res.status(401).json({ error: 'No autorizado' });
    const userId = quien.userId;

    if (body.accion === 'estado') {
      const [{ data: subs }, { data: perfil }] = await Promise.all([
        supabase.from('push_suscripciones').select('endpoint').eq('user_id', userId),
        supabase.from('profiles').select('push_siempre').eq('id', userId).maybeSingle()
      ]);
      const endpoint = String(body.endpoint || '');
      return res.json({ suscrito: !!endpoint && (subs || []).some(s => s.endpoint === endpoint), aparatos: (subs || []).length, siempre: !!perfil?.push_siempre });
    }
    if (body.accion === 'suscribir') {
      const s = body.suscripcion || {};
      if (!ENDPOINT_OK.test(String(s.endpoint || '')) || !s.keys?.p256dh || !s.keys?.auth) return res.status(400).json({ error: 'Suscripción inválida' });
      const { error } = await supabase.from('push_suscripciones').upsert({
        user_id: userId, endpoint: s.endpoint, p256dh: String(s.keys.p256dh).slice(0, 200), auth: String(s.keys.auth).slice(0, 100),
        agente: String(body.agente || '').slice(0, 200)
      }, { onConflict: 'endpoint' });
      if (error) { console.error('[push] suscribir:', error.message); return res.status(500).json({ error: 'No se pudo guardar' }); }
      return res.json({ ok: true });
    }
    if (body.accion === 'quitar') {
      await supabase.from('push_suscripciones').delete().eq('user_id', userId).eq('endpoint', String(body.endpoint || ''));
      return res.json({ ok: true });
    }
    if (body.accion === 'preferencia') {
      const { error } = await supabase.from('profiles').update({ push_siempre: !!body.siempre }).eq('id', userId);
      if (error) return res.status(500).json({ error: 'No se pudo guardar' });
      return res.json({ ok: true, siempre: !!body.siempre });
    }
    if (body.accion === 'probar') {
      if (!configurar()) return res.status(500).json({ error: 'Push sin configurar' });
      const n = await enviarAUsuario(userId, [{ titulo: '🔔 Kontrol', cuerpo: 'Así te llegarán tus avisos cuando WhatsApp no pueda.', url: '/?abrir=inicio', tag: 'kontrol-prueba' }]);
      return res.json({ ok: n > 0, aparatos: n });
    }
    return res.status(400).json({ error: 'Acción desconocida' });
  } catch (e) {
    console.error('[push] error:', e.message);
    return res.status(500).json({ error: 'Error' });
  }
};
