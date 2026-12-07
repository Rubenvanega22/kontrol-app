// /api/send-whatsapp.js
// Envía alertas WhatsApp pendientes
// Se llama desde reminders-cron o manualmente
//
// Canal: quien ya le escribió al número de Meta (profiles.whatsapp_meta_entrante_at) recibe
// sus avisos por Meta: mensaje normal dentro de las 24 h y plantilla fuera (lib/wa-plantillas.js).
// Si Meta rechaza el normal por estar fuera de la ventana, sale enseguida como plantilla.
// Los demás siguen por el sandbox de Twilio, como antes.

const supabase = require('../lib/supabase');
const { esSistema } = require('../lib/auth');
const { STATUS_URL, MAX_INTENTOS } = require('../lib/whatsapp-estado');
const { armarEnvios } = require('../lib/avisos-flujo');
const { pushDeAvisos } = require('../lib/push');
const Meta = require('../lib/wa-meta');
const { plantillaPara } = require('../lib/wa-plantillas');

// Avisos propios del sandbox de Twilio: no van por Meta.
const SOLO_TWILIO = new Set(['renovacion_prueba', 'ventana_recordatorio']);

// Un envío por Meta. Devuelve el id del mensaje o null.
async function enviarPorMeta(envio, texto, telefono, entranteAt) {
  if (Meta.ventanaAbierta(entranteAt)) {
    const r = await Meta.enviarTexto(telefono, texto, { detalle: true });
    if (r.id) return r.id;
    if (r.codigo !== Meta.FUERA_DE_VENTANA) return null;
  }
  const p = plantillaPara(envio, texto);
  const r = await Meta.enviarPlantilla(telefono, p, texto);
  return r.id;
}

const UNA_HORA = 3600 * 1000;

// Un aviso que espera desde hace rato dice de cuándo es: su "hoy" ya no es hoy.
function textoAviso(alerta) {
  const creado = new Date(alerta.created_at);
  if (alerta.tipo === 'renovacion_prueba' || isNaN(creado) || Date.now() - creado.getTime() < UNA_HORA) return alerta.mensaje;
  const dia = creado.toLocaleDateString('es-CO', { day: 'numeric', month: 'short', timeZone: 'America/Bogota' }).replace(/\s+de\s+/, ' ').replace('.', '');
  return `⏰ Aviso pendiente del ${dia}:\n\n${alerta.mensaje}`;
}

module.exports = async function handler(req, res) {
  if (!esSistema(req)) return res.status(401).json({ error: 'No autorizado' });
  try {
    // Un envío que murió a medias vuelve a la cola.
    await supabase.from('whatsapp_alerts').update({ estado: 'pendiente' })
      .eq('estado', 'enviando').lt('ultimo_intento_at', new Date(Date.now() - 10 * 60 * 1000).toISOString());

    // Obtener alertas pendientes
    const { data: alertas } = await supabase
      .from('whatsapp_alerts')
      .select('*')
      .eq('enviado', false)
      .eq('estado', 'pendiente')
      .order('id', { ascending: true })
      .limit(30);

    if (!alertas?.length) return res.json({ ok: true, enviadas: 0 });

    const { data: cfgRow } = await supabase
      .from('config').select('value').eq('key', 'notificaciones').single();
    const cfg = cfgRow?.value || {};

    // Con el sandbox vencido, enviar solo gastaría cupo: el aviso espera a que renueve.
    const telefonos = [...new Set(alertas.map(a => a.telefono).filter(Boolean))];
    const { data: perfiles } = telefonos.length
      ? await supabase.from('profiles').select('id, telefono, whatsapp_vencido_at, push_siempre, whatsapp_meta_entrante_at').in('telefono', telefonos)
      : { data: [] };
    const vencidos = new Set((perfiles || []).filter(p => p.whatsapp_vencido_at).map(p => p.telefono));
    const userPorTel = Object.fromEntries((perfiles || []).map(p => [p.telefono, p.id]));
    const pushSiempre = new Set((perfiles || []).filter(p => p.push_siempre).map(p => p.telefono));
    // Ya usa el número de Meta: allá van sus avisos (el sandbox vencido no lo frena).
    const entranteMeta = Meta.metaActivo()
      ? Object.fromEntries((perfiles || []).filter(p => p.whatsapp_meta_entrante_at).map(p => [p.telefono, p.whatsapp_meta_entrante_at]))
      : {};
    const porMeta = (a) => !!entranteMeta[a.telefono] && !SOLO_TWILIO.has(a.tipo);
    const porPush = [], tambienPush = [];

    let enviadas = 0, enEspera = 0;
    const reclamadas = [];

    for (const alerta of alertas) {
      const telefono = alerta.telefono || cfg.whatsapp_numero;
      if (!telefono) continue;

      // El recordatorio de la ventana del sandbox no le sirve a quien ya está en Meta.
      if (entranteMeta[telefono] && alerta.tipo === 'ventana_recordatorio') {
        await supabase.from('whatsapp_alerts').update({ estado: 'descartado' }).eq('id', alerta.id).eq('estado', 'pendiente');
        continue;
      }
      if (vencidos.has(telefono) && !entranteMeta[telefono] && alerta.tipo !== 'renovacion_prueba') {
        await supabase.from('whatsapp_alerts').update({ estado: 'en_espera' }).eq('id', alerta.id).eq('estado', 'pendiente');
        enEspera++;
        porPush.push(alerta);  // con el sandbox vencido, la push es la que avisa
        continue;
      }

      // Reclamo: dos ejecuciones a la vez no envían el mismo aviso.
      const intentos = (alerta.intentos || 0) + 1;
      const { data: reclamado } = await supabase.from('whatsapp_alerts')
        .update({ estado: 'enviando', intentos, ultimo_intento_at: new Date().toISOString() })
        .eq('id', alerta.id).eq('estado', 'pendiente').select('id');
      if (!reclamado?.length) continue;
      reclamadas.push({ ...alerta, telefono, intentos });
    }

    // Los avisos que se pueden responder y salen a la vez van en un solo mensaje con letras.
    const envios = await armarEnvios(reclamadas, userPorTel);
    let descartadas = 0;
    for (const envio of envios) {
      const primera = envio.alertas[0];
      // Atrasado que ya no sirve: respondido (también por la notificación) o de otro día.
      if (envio.descartar) {
        await supabase.from('whatsapp_alerts').update({ estado: 'descartado' }).eq('id', primera.id).eq('estado', 'enviando');
        descartadas++;
        continue;
      }
      const texto = envio.texto || textoAviso(primera);
      let sid = null, exito = false;
      if (porMeta(primera)) {
        sid = await enviarPorMeta(envio, texto, primera.telefono, entranteMeta[primera.telefono]);
        exito = !!sid;
      } else if (process.env.TWILIO_ACCOUNT_SID) {
        sid = await enviarTwilio(texto, primera.telefono);
        exito = !!sid;
      } else if (process.env.MANYCHAT_API_KEY) {
        exito = await enviarManyChat(texto, primera.telefono, cfg);
      }

      // "Aceptado" no es "entregado": el resultado final llega a /api/twilio-status (o /api/wa-meta), que
      // lo devuelve a no enviado si falla. El filtro no pisa un callback que ya llegó.
      // El sid queda en cada aviso del mensaje: así una respuesta citada sabe a cuál va.
      for (const alerta of envio.alertas) {
        if (exito) {
          await supabase.from('whatsapp_alerts')
            .update({ enviado: true, estado: 'aceptado', twilio_sid: sid, grupo: envio.grupo, ...(envio.items ? { items: envio.items } : {}) })
            .eq('id', alerta.id).eq('estado', 'enviando');
        } else {
          await supabase.from('whatsapp_alerts')
            .update({ estado: alerta.intentos >= MAX_INTENTOS ? 'fallido' : 'pendiente' })
            .eq('id', alerta.id).eq('estado', 'enviando');
          if (alerta.intentos >= MAX_INTENTOS) porPush.push(alerta);
        }
        if (exito && pushSiempre.has(alerta.telefono)) tambienPush.push(alerta);
      }
      if (exito) enviadas += envio.alertas.length;
    }

    // Push: respaldo de lo que no salió, y copia para quien la pidió siempre.
    const push = (await pushDeAvisos(porPush).catch(e => { console.error('[send-whatsapp] push:', e.message); return 0; }))
      + (await pushDeAvisos(tambienPush, { porFallo: false }).catch(e => { console.error('[send-whatsapp] push siempre:', e.message); return 0; }));

    return res.json({ ok: true, enviadas, en_espera: enEspera, descartadas, push });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
};

async function enviarTwilio(mensaje, telefono) {
  try {
    const auth = Buffer.from(`${process.env.TWILIO_ACCOUNT_SID}:${process.env.TWILIO_AUTH_TOKEN}`).toString('base64');
    const r = await fetch(
      `https://api.twilio.com/2010-04-01/Accounts/${process.env.TWILIO_ACCOUNT_SID}/Messages.json`,
      {
        method: 'POST',
        headers: {
          'Authorization': `Basic ${auth}`,
          'Content-Type': 'application/x-www-form-urlencoded'
        },
        body: new URLSearchParams({
          From: `whatsapp:${process.env.TWILIO_WHATSAPP_NUMBER}`,
          To: `whatsapp:${telefono}`,
          Body: mensaje,
          StatusCallback: STATUS_URL
        })
      }
    );
    const data = await r.json();
    if (!data.sid) console.error('Twilio rechazó el envío, código', data.code);
    return data.sid || null;
  } catch (e) {
    console.error('Twilio error:', e.message);
    return null;
  }
}

async function enviarManyChat(mensaje, telefono, cfg) {
  try {
    // ManyChat API - enviar mensaje por número
    const r = await fetch('https://api.manychat.com/fb/sending/sendContent', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${process.env.MANYCHAT_API_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        subscriber_id: cfg.manychat_subscriber_id,
        data: {
          version: 'v2',
          content: {
            messages: [{ type: 'text', text: mensaje }]
          }
        },
        message_tag: 'ACCOUNT_UPDATE'
      })
    });
    const data = await r.json();
    return data.status === 'success';
  } catch (e) {
    console.error('ManyChat error:', e.message);
    return false;
  }
}

module.exports.enviarPorMeta = enviarPorMeta;
