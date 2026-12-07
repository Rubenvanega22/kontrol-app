// /lib/wa-plantillas.js — Plantillas de WhatsApp (Meta) para avisar fuera de las 24 h.
//
// Dentro de las 24 h desde el último mensaje del usuario el aviso sale como mensaje normal;
// fuera, Meta solo deja enviar una plantilla aprobada. Aquí están las 6 plantillas (para
// crearlas desde api/wa-admin.js) y la regla que dice cuál lleva cada aviso y con qué datos.
//
// Meta no deja saltos de línea dentro de un dato de plantilla: el texto del aviso se aplana
// en una sola línea. Lo que no tiene plantilla propia (varios avisos juntos, atrasados, otros
// tipos) sale completo con kontrol_recordatorio, letras incluidas: se responde igual que siempre.
//
// Lecciones de Meta al crearlas (7-dic-2026):
//   • No acepta enlaces wa.me en botones: el botón usa /m/<número> de Kontrol (api/abrir-chat.js).
//   • El cuerpo no puede empezar ni terminar en una variable, ni siquiera con punto al final.
//   • "Tienes N avisos sin revisar, toca para verlos" lo clasifica como marketing (aunque diga
//     de qué son): la plantilla de utilidad debe llevar el aviso mismo.

const IDIOMA = 'es';
const BASE_URL = 'https://kontrol-app-eight.vercel.app';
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
    botonUrl: { texto: 'Abrir mensaje', url: `${BASE_URL}/m/{{1}}`, ejemplo: '573001234567?text=Hola' }
  },
  kontrol_resumen_noche: {
    cuerpo: 'Tu resumen de hoy en Kontrol: {{1}}. Responde a este mensaje para registrar lo que hiciste.',
    ejemplo: ['Te falta marcar hoy: Gimnasio · Leer 20 minutos']
  },
  kontrol_recordatorio: {
    cuerpo: 'Recordatorio que programaste en Kontrol: {{1}}. Responde a este mensaje para registrarlo.',
    ejemplo: ['Tenías 2 avisos pendientes: A. Gimnasio · B. Internet por $ 95.000, vence hoy · Responde con la letra y el número, por ejemplo: A1 B2']
  }
};

// Lo que se manda a Meta para crear una plantilla (POST /{cuenta}/message_templates).
function definicion(nombre) {
  const p = PLANTILLAS[nombre];
  const componentes = [{ type: 'BODY', text: p.cuerpo, example: { body_text: [p.ejemplo] } }];
  if (p.botonUrl) {
    componentes.push({ type: 'BUTTONS', buttons: [{ type: 'URL', text: p.botonUrl.texto, url: p.botonUrl.url, example: [p.botonUrl.url.replace('{{1}}', p.botonUrl.ejemplo)] }] });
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

// El aviso completo, en una línea y sin el emoji del comienzo.
const sinEmojiInicial = (t) => String(t || '').replace(/^[^\p{L}\p{N}*]+/u, '');
const recordatorio = (texto) => ({ nombre: 'kontrol_recordatorio', datos: [aplanar(sinEmojiInicial(texto)) || 'tienes un aviso pendiente'] });
const TIPOS_CITA = new Set(['recordatorio_agenda', 'recordatorio_1h', 'recordatorio_15min', 'recordatorio_temprano']);

// La plantilla de un envío (lo que armarEnvios junta en un mensaje). texto: el aviso completo
// que se habría mandado como mensaje normal. Devuelve { nombre, datos: [..], url? }.
function plantillaPara(envio, texto) {
  const alertas = envio.alertas || [];
  const a = alertas[0] || {};
  const completo = texto || envio.texto || a.mensaje || '';
  if ((envio.grupo && envio.grupo.length) || alertas.length !== 1) return recordatorio(completo);
  const mensaje = a.mensaje || completo;
  const items = Array.isArray(envio.items) ? envio.items : (Array.isArray(a.items) ? a.items : []);

  if (a.tipo === 'rutina_aviso') {
    const nombres = items.filter(i => i.nombre).map(i => i.nombre);
    return { nombre: 'kontrol_rutina', datos: [aplanar(nombres.length ? nombres.join(', ') : sinEmojiInicial(mensaje))] };
  }
  if (a.tipo === 'rutina_resumen') {
    return { nombre: 'kontrol_resumen_noche', datos: [aplanar(sinEmojiInicial(mensaje))] };
  }
  if (a.tipo === 'pago_recordatorio') {
    const m = mensaje.match(/\*(.+?)\* por (.+?) (vence hoy|venció el .+? y sigue pendiente)\./);
    if (m) return { nombre: 'kontrol_pago', datos: [aplanar(m[1]), aplanar(m[2]), m[3]] };
    return recordatorio(completo);
  }
  if (TIPOS_CITA.has(a.tipo)) {
    return { nombre: 'kontrol_cita', datos: [aplanar(sinEmojiInicial(mensaje))] };
  }
  if (a.tipo === 'mensaje_programado') {
    const quien = mensaje.match(/Hora de escribirle a (.+?)\*/);
    const enlace = mensaje.match(/https:\/\/wa\.me\/(\S+)/);
    if (quien && enlace) return { nombre: 'kontrol_mensaje_programado', datos: [aplanar(quien[1])], url: enlace[1] };
    return recordatorio(completo);
  }
  return recordatorio(completo);
}

// Los componentes del envío (POST /{número}/messages, type=template).
function componentesDeEnvio(p) {
  const comp = [{ type: 'body', parameters: p.datos.map(t => ({ type: 'text', text: String(t) })) }];
  if (p.url) comp.push({ type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: p.url }] });
  return comp;
}

module.exports = { PLANTILLAS, IDIOMA, definicion, aplanar, plantillaPara, componentesDeEnvio };
