// /lib/wa-plantillas.js — Plantillas de WhatsApp (Meta) para avisar fuera de las 24 h.
//
// Dentro de las 24 h desde el último mensaje del usuario el aviso sale como mensaje normal;
// fuera, Meta solo deja enviar una plantilla aprobada. Aquí están las 6 plantillas (para
// crearlas desde api/wa-admin.js) y la regla que dice cuál lleva cada aviso y con qué datos.
//
// Meta no deja saltos de línea dentro de un dato de plantilla: el texto del aviso se aplana
// en una sola línea. Lo que no cabe bien en una plantilla (varios avisos juntos, atrasados,
// otros tipos) sale con kontrol_avisos_cuenta y su botón "Ver avisos": al tocarlo se abre
// la ventana y el bot manda el texto completo (api/whatsapp.js).

const IDIOMA = 'es';
const BASE_URL = 'https://kontrol-app-eight.vercel.app';
const BOTON_VER = 'ver_avisos';
// La plantilla con el botón "Ver avisos" (varios avisos, atrasados u otros tipos).
const PLANTILLA_VER = 'kontrol_avisos_cuenta';
const MAX_DATO = 700;

const PLANTILLAS = {
  kontrol_rutina: {
    cuerpo: 'Es hora de tu rutina: {{1}}. Responde a este mensaje para marcarla como hecha o dejarla para luego.',
    ejemplo: ['Gimnasio']
  },
  kontrol_pago: {
    cuerpo: 'Recordatorio de pago: {{1}} por {{2}}, {{3}}. Responde 1 si ya pagaste o 2 si aún no.',
    ejemplo: ['Internet', '$ 95.000', 'vence hoy']
  },
  kontrol_cita: {
    cuerpo: 'Recordatorio de tu agenda: {{1}}. Responde si necesitas cambiar algo.',
    ejemplo: ['Faltan 15 min: 3:00 p. m. Cita médica']
  },
  kontrol_mensaje_programado: {
    cuerpo: 'Es la hora de enviar tu mensaje programado a {{1}}. Toca Abrir mensaje para enviarlo.',
    ejemplo: ['Ana'],
    // Meta no acepta wa.me en botones: /m/ de Kontrol redirige (api/abrir-chat.js).
    botonUrl: { texto: 'Abrir mensaje', url: `${BASE_URL}/m/{{1}}`, ejemplo: '573001234567?text=Hola' }
  },
  kontrol_resumen_noche: {
    cuerpo: 'Tu resumen de hoy en Kontrol: {{1}}. Responde a este mensaje para registrar lo que hiciste.',
    ejemplo: ['Te falta marcar hoy: Gimnasio · Leer 20 minutos']
  },
  // Meta pasó a marketing 'Tienes N avisos de Kontrol sin revisar' (no decía de qué): esta dice
  // qué avisos son, de la cuenta del usuario, para que sea de utilidad.
  kontrol_avisos_cuenta: {
    cuerpo: 'Kontrol: tienes {{1}} sin revisar en tu cuenta: {{2}}. Toca Ver avisos para ver el detalle y responder.',
    ejemplo: ['3 avisos', 'Gimnasio, Internet, Cita médica'],
    botonRespuesta: 'Ver avisos'
  }
};

// Lo que se manda a Meta para crear una plantilla (POST /{cuenta}/message_templates).
function definicion(nombre) {
  const p = PLANTILLAS[nombre];
  const componentes = [{ type: 'BODY', text: p.cuerpo, example: { body_text: [p.ejemplo] } }];
  if (p.botonUrl) {
    componentes.push({ type: 'BUTTONS', buttons: [{ type: 'URL', text: p.botonUrl.texto, url: p.botonUrl.url, example: [p.botonUrl.url.replace('{{1}}', p.botonUrl.ejemplo)] }] });
  }
  if (p.botonRespuesta) {
    componentes.push({ type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: p.botonRespuesta }] });
  }
  return { name: nombre, language: IDIOMA, category: 'UTILITY', components: componentes };
}

// Una sola línea, sin saltos, sin más de 3 espacios seguidos y con un largo razonable.
function aplanar(texto) {
  const linea = String(texto || '')
    .split(/\r?\n/).map(l => l.replace(/^\s*[•\-]\s*/, '').trim()).filter(Boolean)
    // Tras una línea que termina en ":" sigue con espacio ("Hoy: Gimnasio · Leer").
    .reduce((acc, l) => (acc ? acc + (/:\**$/.test(acc) ? ' ' : ' · ') + l : l), '')
    .replace(/\t/g, ' ').replace(/ {2,}/g, ' ').trim();
  return linea.length > MAX_DATO ? linea.slice(0, MAX_DATO - 1).trimEnd() + '…' : linea;
}

const cuantos = (n) => (n === 1 ? 'un aviso' : `${n} avisos`);
// De qué son los avisos: los nombres (rutinas, pagos, citas) o la primera línea de cada uno.
function sobreQue(envio) {
  const alertas = envio.alertas || [];
  let nombres = (envio.grupo || []).map(i => i && i.nombre).filter(Boolean);
  if (!nombres.length) nombres = alertas.flatMap(a => (Array.isArray(a.items) ? a.items : [])).map(i => i.nombre).filter(Boolean);
  if (!nombres.length) {
    nombres = alertas.map(a => String(a.mensaje || '').split(/\r?\n/).map(l => l.trim()).find(Boolean) || '')
      .map(l => l.replace(/^[^\p{L}\p{N}]+/u, '').replace(/\*/g, '').trim()).filter(Boolean);
  }
  const unicos = [...new Set(nombres.map(n => aplanar(n)))];
  const lista = unicos.join(', ') || 'tus recordatorios';
  return lista.length > 150 ? lista.slice(0, 149).trimEnd() + '…' : lista;
}
const pendientes = (envio, n) => ({ nombre: PLANTILLA_VER, datos: [cuantos(Math.max(1, n)), sobreQue(envio)], ver: true });
const TIPOS_CITA = new Set(['recordatorio_agenda', 'recordatorio_1h', 'recordatorio_15min', 'recordatorio_temprano']);

// La plantilla de un envío (lo que armarEnvios junta en un mensaje). texto: el aviso completo.
// Devuelve { nombre, datos: [..], url?: sufijo del botón, ver?: lleva el botón "Ver avisos" }.
function plantillaPara(envio, texto) {
  const alertas = envio.alertas || [];
  if ((envio.grupo && envio.grupo.length) || alertas.length !== 1) {
    return pendientes(envio, envio.grupo?.length || alertas.length);
  }
  const a = alertas[0];
  const mensaje = a.mensaje || texto || '';
  const items = Array.isArray(envio.items) ? envio.items : (Array.isArray(a.items) ? a.items : []);

  if (a.tipo === 'rutina_aviso') {
    const nombres = items.filter(i => i.nombre).map(i => i.nombre);
    return { nombre: 'kontrol_rutina', datos: [aplanar(nombres.length ? nombres.join(', ') : mensaje.replace(/^\W+/, ''))] };
  }
  if (a.tipo === 'rutina_resumen') {
    return { nombre: 'kontrol_resumen_noche', datos: [aplanar(mensaje.replace(/^🌙\s*/, ''))] };
  }
  if (a.tipo === 'pago_recordatorio') {
    const m = mensaje.match(/\*(.+?)\* por (.+?) (vence hoy|venció el .+? y sigue pendiente)\./);
    if (m) return { nombre: 'kontrol_pago', datos: [aplanar(m[1]), aplanar(m[2]), m[3]] };
    return pendientes(envio, 1);
  }
  if (TIPOS_CITA.has(a.tipo)) {
    return { nombre: 'kontrol_cita', datos: [aplanar(mensaje.replace(/^[^\p{L}\p{N}*]+/u, ''))] };
  }
  if (a.tipo === 'mensaje_programado') {
    const quien = mensaje.match(/Hora de escribirle a (.+?)\*/);
    const enlace = mensaje.match(/https:\/\/wa\.me\/(\S+)/);
    if (quien && enlace) return { nombre: 'kontrol_mensaje_programado', datos: [aplanar(quien[1])], url: enlace[1] };
    return pendientes(envio, 1);
  }
  return pendientes(envio, 1);
}

// Los componentes del envío (POST /{número}/messages, type=template).
function componentesDeEnvio(p) {
  const comp = [{ type: 'body', parameters: p.datos.map(t => ({ type: 'text', text: String(t) })) }];
  if (p.url) comp.push({ type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: p.url }] });
  if (p.ver) comp.push({ type: 'button', sub_type: 'quick_reply', index: '0', parameters: [{ type: 'payload', payload: BOTON_VER }] });
  return comp;
}

module.exports = { PLANTILLAS, IDIOMA, BOTON_VER, PLANTILLA_VER, definicion, aplanar, plantillaPara, componentesDeEnvio, cuantos };
