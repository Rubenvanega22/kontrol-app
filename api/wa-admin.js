// /api/wa-admin.js — TEMPORAL. Pasos de conexión con Meta que necesitan el token del usuario
// del sistema (WA_TOKEN), que solo existe dentro de Vercel. Solo el sistema (CRON_SECRET).
// Nunca devuelve el token, el secreto de la app ni el PIN. Se borra al terminar la conexión.
//
//   ?paso=token            el token funciona: app, permisos, cuentas de WhatsApp y el número
//   ?paso=cuentas&negocio=ID cuentas de WhatsApp del portafolio y sus números
//   ?paso=apps&waba=ID     apps suscritas a la cuenta de WhatsApp
//   ?paso=registrar        registra el número con WA_PIN (verificación en dos pasos)
//   ?paso=suscribir&waba=ID suscribe la app de este token a la cuenta de WhatsApp
//   ?paso=pago&waba=ID     estado de la cuenta: método de pago y si puede enviar
//   ?paso=plantillas&waba=ID         estado de las plantillas de Kontrol
//   ?paso=crear_plantillas&waba=ID   crea las que falten (POST); ?solo=nombre para una
//   ?paso=editar_plantilla&waba=ID&solo=nombre  reenvía una rechazada con el texto actual (POST)
const { esSistema } = require('../lib/auth');
const { llamarGraph, PHONE_ID } = require('../lib/wa-meta');
const { PLANTILLAS, definicion } = require('../lib/wa-plantillas');

const soloId = (v) => /^\d{5,25}$/.test(String(v || '')) ? String(v) : null;
const errorDe = (d) => d?.error ? {
  code: d.error.code, subcode: d.error.error_subcode, tipo: d.error.type, mensaje: d.error.message,
  detalle: d.error.error_data?.details || d.error.error_user_msg || d.error.error_user_title || undefined
} : null;

async function pasoToken() {
  const token = process.env.WA_TOKEN;
  const dbg = await llamarGraph(`debug_token?input_token=${encodeURIComponent(token)}`);
  const d = dbg.datos?.data || {};
  const wabas = [...new Set((d.granular_scopes || [])
    .filter(s => /^whatsapp_business_(management|messaging)$/.test(s.scope))
    .flatMap(s => s.target_ids || []))];
  const cuentas = [];
  for (const id of wabas) {
    const c = await llamarGraph(`${id}?fields=id,name,owner_business_info`);
    const n = await llamarGraph(`${id}/phone_numbers?fields=id,display_phone_number,verified_name,status,code_verification_status,quality_rating,platform_type`);
    cuentas.push({ id, nombre: c.datos?.name, dueno: c.datos?.owner_business_info, numeros: n.datos?.data, error: errorDe(c.datos) || errorDe(n.datos) });
  }
  const numero = await llamarGraph(`${PHONE_ID()}?fields=id,display_phone_number,verified_name,status,code_verification_status,name_status,quality_rating,platform_type,throughput`);
  return {
    token_valido: !!d.is_valid, app_id: d.app_id, tipo: d.type, caduca: d.expires_at === 0 ? 'nunca' : d.expires_at,
    permisos: d.scopes, permisos_por_activo: d.granular_scopes, error_token: errorDe(dbg.datos), cuentas_whatsapp: cuentas,
    numero_kontrol: numero.datos?.error ? { error: errorDe(numero.datos) } : numero.datos
  };
}

async function estadoPlantillas(waba) {
  const r = await llamarGraph(`${waba}/message_templates?fields=id,name,status,category,language,rejected_reason,quality_score&limit=100`);
  if (!r.ok) return { error: errorDe(r.datos) };
  const nuestras = (r.datos.data || []).filter(p => PLANTILLAS[p.name]);
  return { plantillas: nuestras.map(p => ({ nombre: p.name, id: p.id, estado: p.status, categoria: p.category, idioma: p.language, motivo_rechazo: p.rejected_reason && p.rejected_reason !== 'NONE' ? p.rejected_reason : undefined })) };
}

module.exports = async function handler(req, res) {
  if (!esSistema(req)) return res.status(401).json({ error: 'No autorizado' });
  if (!process.env.WA_TOKEN) return res.status(500).json({ error: 'WA_TOKEN no está en este despliegue' });
  const paso = String(req.query?.paso || '');
  const waba = soloId(req.query?.waba);
  try {
    if (paso === 'token') return res.json(await pasoToken());
    // Diagnóstico: qué puede leer el token (cuenta, números, app, usuario). Errores tal cual.
    if (paso === 'diagnostico') {
      const w = soloId(req.query?.waba);
      const app = soloId(req.query?.app);
      const leer = async (ruta) => { const r = await llamarGraph(ruta); return r.ok ? r.datos : { error: errorDe(r.datos) }; };
      return res.json({
        usuario: await leer('me?fields=id,name'),
        cuenta: w ? await leer(`${w}?fields=id,name,owner_business_info,account_review_status`) : null,
        numeros_de_la_cuenta: w ? await leer(`${w}/phone_numbers?fields=id,display_phone_number,status`) : null,
        app: app ? await leer(`${app}?fields=id,name,link`) : null,
        app_negocio: app ? await leer(`${app}?fields=business`) : null
      });
    }
    // Cuentas de WhatsApp del portafolio (propias y de clientes) y sus números.
    if (paso === 'cuentas') {
      const negocio = soloId(req.query?.negocio);
      if (!negocio) return res.status(400).json({ error: 'Falta negocio' });
      const salida = {};
      for (const tipo of ['owned_whatsapp_business_accounts', 'client_whatsapp_business_accounts']) {
        const r = await llamarGraph(`${negocio}/${tipo}?fields=id,name,phone_numbers{id,display_phone_number,verified_name,status}`);
        salida[tipo] = r.ok ? r.datos?.data : { error: errorDe(r.datos) };
      }
      return res.json(salida);
    }
    if (paso === 'registrar') {
      const pin = String(process.env.WA_PIN || '');
      if (!/^\d{6}$/.test(pin)) return res.status(500).json({ error: 'WA_PIN falta o no es de 6 números' });
      const r = await llamarGraph(`${PHONE_ID()}/register`, { method: 'POST', body: JSON.stringify({ messaging_product: 'whatsapp', pin }) });
      return res.status(r.ok ? 200 : 502).json({ ok: r.ok, respuesta: r.ok ? r.datos : undefined, error: errorDe(r.datos) });
    }
    if (!waba) return res.status(400).json({ error: 'Falta waba' });
    if (paso === 'apps') {
      const r = await llamarGraph(`${waba}/subscribed_apps`);
      return res.json({ ok: r.ok, apps: r.datos?.data, error: errorDe(r.datos) });
    }
    if (paso === 'suscribir') {
      const r = await llamarGraph(`${waba}/subscribed_apps`, { method: 'POST' });
      const despues = await llamarGraph(`${waba}/subscribed_apps`);
      return res.json({ ok: r.ok, respuesta: r.datos, error: errorDe(r.datos), apps: despues.datos?.data });
    }
    if (paso === 'plantillas') return res.json(await estadoPlantillas(waba));
    if (paso === 'crear_plantillas' || paso === 'editar_plantilla') {
      if (req.method !== 'POST') return res.status(405).json({ error: 'Usa POST' });
      const solo = req.query?.solo ? String(req.query.solo) : null;
      if (solo && !PLANTILLAS[solo]) return res.status(400).json({ error: 'plantilla desconocida' });
      const actuales = await estadoPlantillas(waba);
      const resultado = {};
      for (const nombre of solo ? [solo] : Object.keys(PLANTILLAS)) {
        const ya = actuales.plantillas?.find(p => p.nombre === nombre);
        if (paso === 'crear_plantillas' && ya) { resultado[nombre] = { ya_existe: ya.estado }; continue; }
        if (paso === 'editar_plantilla' && !ya) { resultado[nombre] = { error: 'no existe' }; continue; }
        const { name, language, ...cambios } = definicion(nombre);
        const r = paso === 'crear_plantillas'
          ? await llamarGraph(`${waba}/message_templates`, { method: 'POST', body: JSON.stringify(definicion(nombre)) })
          : await llamarGraph(ya.id, { method: 'POST', body: JSON.stringify(cambios) });
        resultado[nombre] = r.ok ? { id: r.datos.id || ya?.id, estado: r.datos.status, categoria: r.datos.category, ok: true } : { error: errorDe(r.datos) };
      }
      return res.json(resultado);
    }
    // Borra una plantilla de Kontrol por nombre (la versión vieja que Meta pasó a marketing).
    if (paso === 'borrar_plantilla') {
      if (req.method !== 'POST') return res.status(405).json({ error: 'Usa POST' });
      const nombre = String(req.query?.nombre || '');
      if (!/^kontrol_[a-z_]+$/.test(nombre) || PLANTILLAS[nombre]) return res.status(400).json({ error: 'Solo plantillas viejas de Kontrol' });
      const r = await llamarGraph(`${waba}/message_templates?name=${encodeURIComponent(nombre)}`, { method: 'DELETE' });
      return res.json({ ok: r.ok, respuesta: r.datos, error: errorDe(r.datos) });
    }
    if (paso === 'pago') {
      const salud = await llamarGraph(`${waba}?fields=health_status,account_review_status,business_verification_status,currency,timezone_id`);
      const fondos = await llamarGraph(`${waba}?fields=primary_funding_id`);
      return res.json({
        cuenta: salud.datos?.error ? { error: errorDe(salud.datos) } : salud.datos,
        tiene_metodo_de_pago: fondos.datos?.error ? { no_se_pudo_leer: errorDe(fondos.datos) } : !!fondos.datos?.primary_funding_id
      });
    }
    return res.status(400).json({ error: 'paso desconocido' });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
};
