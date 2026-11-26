// /lib/rutinas.js — Rutina diaria: lo que se entiende por WhatsApp y los textos.
//   • "agrégame la rutina tomar pastillas a las 8 todos los días"
//   • Respuestas al aviso: 1/sí, 2/no, 3/luego y "gimnasio 1, pastillas 2"
// La fecha y la hora las calcula el CÓDIGO, en hora Colombia. Qué toca cada día y la racha
// los decide la base (migrations/20261126_rutinas.sql); aquí tocaEnFecha solo sirve para
// decirle al usuario cuándo empieza.
// Funciones puras (sin base ni red), probadas en pruebas/probar-rutinas.js.

const { colombiaDateString } = require('./datetime');
const { avisoDelTexto } = require('./horas-habladas');
const { fechasDelTexto } = require('./fechas-habladas');
const { horaDelTexto, sumarDias } = require('./mensaje-programado');

const TZ = 'America/Bogota';
const NOMBRE_DIA = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
const SEMANA = ['domingo', 'lunes', 'martes', 'miercoles', 'jueves', 'viernes', 'sabado'];

// minúsculas sin tildes, CONSERVANDO la longitud (para cortar el texto original).
function base(texto) {
  return String(texto || '').normalize('NFC').split('')
    .map(c => c.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().slice(0, 1) || c)
    .join('');
}
function norm(texto) {
  return base(texto).replace(/[^a-z0-9ñ ]+/g, ' ').replace(/\s+/g, ' ').trim();
}

const dos = n => String(n).padStart(2, '0');
const instante = (fecha, hora) => new Date(`${fecha}T${String(hora).slice(0, 5)}:00-05:00`).getTime();
const diaSemana = fecha => new Date(`${fecha}T12:00:00-05:00`).getUTCDay();
const horaColombia = (date) => date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: TZ });

// "08:00:00" → "8:00 a. m."
function hora12(hora) {
  const [h, m] = String(hora).split(':').map(Number);
  return `${h % 12 || 12}:${dos(m || 0)} ${h < 12 ? 'a. m.' : 'p. m.'}`;
}
const minuscula = s => (/^\p{Lu}\p{Ll}|^\p{Lu}(\s|$)/u.test(s) ? s.charAt(0).toLowerCase() + s.slice(1) : s);
const enLista = l => (l.length < 2 ? l.join('') : `${l.slice(0, -1).join(', ')} y ${l[l.length - 1]}`);
const dias = n => `${n} ${n === 1 ? 'día seguido' : 'días seguidos'}`;

// ─── Respuestas al aviso ──────────────────────────────────────
const RESPUESTAS = {
  '1': '1', 'uno': '1', 'si': '1', 'sii': '1',
  '2': '2', 'dos': '2', 'no': '2',
  '3': '3', 'tres': '3', 'luego': '3', 'mas tarde': '3'
};
// '1' | '2' | '3' solo si el mensaje es únicamente la respuesta.
function respuestaSimple(texto) {
  const t = norm(texto);
  return Object.prototype.hasOwnProperty.call(RESPUESTAS, t) ? RESPUESTAS[t] : null;
}
const esPalabra = texto => !/\d/.test(String(texto || '')) && /^(si|sii|no)$/.test(norm(texto));

const RELLENO = new Set(['el', 'la', 'los', 'las', 'lo', 'mi', 'mis', 'de', 'del', 'a', 'al', 'y', 'e', 'por', 'es', 'un', 'una', 'para', 'con']);
const ALIAS = { gym: 'gimnasio', gim: 'gimnasio', pasti: 'pastillas' };
const palabrasDe = t => norm(t).split(' ').filter(p => p && !RELLENO.has(p)).map(p => ALIAS[p] || p);
const mismaPalabra = (dicha, nombre) => dicha === nombre || dicha + 's' === nombre || nombre + 's' === dicha ||
  (dicha.length >= 4 && nombre.startsWith(dicha));

// El elemento (con .nombre) al que se refieren esas palabras. null si ninguno o varios.
function porNombre(texto, lista) {
  const dichas = palabrasDe(texto);
  if (!dichas.length) return null;
  const hallados = lista.filter(x => {
    const nombre = palabrasDe(x.nombre);
    return dichas.every(d => nombre.some(n => mismaPalabra(d, n)));
  });
  if (hallados.length < 2) return hallados[0] || null;
  const exactos = hallados.filter(x => palabrasDe(x.nombre).join(' ') === dichas.join(' '));
  return exactos.length === 1 ? exactos[0] : null;
}

// "gimnasio 1, pastillas 2" → [{ fila, r }]. Todo el mensaje debe ser pares nombre+respuesta
// de rutinas de hoy; si no, null (es otra cosa y la atiende la IA).
function parseRespuestas(texto, filas) {
  const t = norm(String(texto || '').replace(/m[aá]s\s+tarde/gi, 'luego'));
  const p = t.split(' ').filter(Boolean);
  if (p.length < 2 || p.length > 40) return null;
  const memo = new Map();
  const desde = (i) => {
    if (i === p.length) return [];
    if (memo.has(i)) return memo.get(i);
    let hallado = null;
    // Primero el nombre más largo: "estudiar 2 horas 1" no se corta en el "2".
    for (let j = p.length - 1; j > i && !hallado; j--) {
      if (!['1', '2', '3', 'si', 'no', 'luego'].includes(p[j])) continue;
      let trozo = p.slice(i, j);
      while (trozo[0] === 'y') trozo = trozo.slice(1);
      const fila = porNombre(trozo.join(' '), filas);
      if (!fila) continue;
      const resto = desde(j + 1);
      if (resto) hallado = [{ fila, r: RESPUESTAS[p[j]] }, ...resto];
    }
    memo.set(i, hallado);
    return hallado;
  };
  return desde(0);
}

// Respuesta a "¿Es por X o por Y?". opciones: [{ tipo: 'rutina'|'pago'|'actividad', nombre }].
function elegirOpcion(texto, opciones) {
  const t = norm(texto);
  const dichos = [['rutina', /\brutina\b/], ['pago', /\bpago\b/], ['actividad', /\b(actividad|cita|evento)\b/]]
    .filter(([, re]) => re.test(t)).map(([tipo]) => tipo);
  if (dichos.length === 1) {
    const deEseTipo = opciones.filter(o => o.tipo === dichos[0]);
    if (deEseTipo.length === 1) return deEseTipo[0];
  }
  if (t.split(' ').length > 7) return null;
  return porNombre(t.replace(/\b(rutina|pago|actividad|cita|evento)\b/g, ' '), opciones);
}

const ARTICULO = { rutina: 'la rutina', pago: 'el pago', actividad: 'la actividad' };
const preguntaCual = opciones => `¿Es por ${opciones.map(o => `${ARTICULO[o.tipo]} *${o.nombre}*`).join(' o por ')}?`;

// ─── Textos de los avisos y respuestas ────────────────────────
const textoAviso = nombre => `⏰ Recuerda: ${minuscula(nombre)}. Responde 1 cuando lo hagas, 2 si no lo hiciste, 3 si lo harás más tarde`;

function textoResumen(nombres) {
  if (nombres.length === 1) return `🌙 Te falta marcar hoy: *${nombres[0]}*.\nResponde 1 si lo hiciste o 2 si no.`;
  const ejemplo = `${nombres[0].toLowerCase()} 1, ${nombres[1].toLowerCase()} 2`;
  return `🌙 Te falta marcar hoy:\n${nombres.map(n => `• ${n}`).join('\n')}\n\nResponde de una vez, por ejemplo: ${ejemplo}`;
}

// avance = { hechas, total, racha }
const lineaAvance = a => `Hoy llevas ${a.hechas} de ${a.total}.`;
function textoMarca(nombre, r, a) {
  if (r === '2') return `Anotado: hoy no hiciste *${nombre}*.\n${lineaAvance(a)}`;
  const cabeza = a.total && a.hechas === a.total
    ? `✅ ¡Día completo! ${lineaAvance(a)}`
    : `✅ ¡Listo! *${nombre}* hecho.\n${lineaAvance(a)}`;
  return `${cabeza}\n🔥 Racha: ${dias(a.racha)}.`;
}
// preguntar: Date de la próxima pregunta, o null si ya no cabe en el día.
const textoLuego = (nombre, preguntar) => (preguntar
  ? `👌 Te vuelvo a preguntar por *${nombre}* a las ${hora12(horaColombia(preguntar))}`
  : `👌 Hoy ya no alcanzo a preguntarte por *${nombre}*. Márcala en la app cuando la hagas; tienes hasta 2 días.`);

function textoVarias(items, a) {
  const lineas = items.map(({ nombre, r, preguntar }) => (r === '1' ? `✅ ${nombre}: hecho`
    : r === '2' ? `✖️ ${nombre}: no lo hiciste`
      : `👌 ${nombre}: ${preguntar ? `te pregunto a las ${hora12(horaColombia(preguntar))}` : 'márcala en la app'}`));
  const fin = a.total && a.hechas === a.total
    ? `¡Día completo! ${lineaAvance(a)}\n🔥 Racha: ${dias(a.racha)}.`
    : lineaAvance(a);
  return `${lineas.join('\n')}\n${fin}`;
}

// "3": una hora después, siempre que siga siendo hoy.
function proximaPregunta(ahora = new Date()) {
  const despues = new Date(ahora.getTime() + 3600 * 1000);
  return colombiaDateString(despues) === colombiaDateString(ahora) ? despues : null;
}

// ─── Qué toca y cómo se repite ────────────────────────────────
function tocaEnFecha(r, fecha) {
  if (fecha < r.fecha_inicio) return false;
  const d = diaSemana(fecha);
  if (r.repeticion === 'lv') return d >= 1 && d <= 5;
  if (r.repeticion === 'dias') return (r.dias || []).includes(d);
  if (r.repeticion === 'cada') {
    const n = Math.round((instante(fecha, '12:00') - instante(r.base || r.fecha_inicio, '12:00')) / 86400000);
    return n % r.cada === 0;
  }
  return true;
}
function repeticionTexto(r) {
  if (r.repeticion === 'lv') return 'lunes a viernes';
  if (r.repeticion === 'cada') return `cada ${r.cada} días`;
  if (r.repeticion === 'dias') {
    return enLista([1, 2, 3, 4, 5, 6, 0].filter(d => (r.dias || []).includes(d)).map(d => NOMBRE_DIA[d]));
  }
  return 'todos los días';
}
// Primer día en que saldrá el aviso (hoy solo si su hora no ha pasado).
function primerAviso(r, ahora = new Date()) {
  const hoy = colombiaDateString(ahora);
  for (let i = 0; i <= 400; i++) {
    const f = sumarDias(hoy, i);
    if (!tocaEnFecha(r, f)) continue;
    if (i === 0 && instante(f, r.hora_aviso) < ahora.getTime() - 60 * 1000) continue;
    return f;
  }
  return null;
}

// ─── Crear una rutina por WhatsApp ────────────────────────────
const VERBO = '(?:agrega(?:me|r)?|anade(?:me)?|anadir|crea(?:me|r)?|programa(?:me|r)?|pon(?:me|er|ga|game)?|mete(?:me)?|apunta(?:me)?|anota(?:me)?|registra(?:me|r)?|quiero|necesito|nueva)';
// "agrégame la rutina X", "crea una rutina de X", "quiero programar una rutina".
const PEDIDO = new RegExp(`\\b${VERBO}\\s+(?:(?:una|un|la|esta|mi|otra|nueva|agregar|crear|programar|poner)\\s+)*rutina\\b(?:\\s+(?:nueva|diaria))?`);
// "agrega tomar agua a mis rutinas".
const A_MIS = new RegExp(`\\b${VERBO}\\b(.*?)\\b(?:a|en)\\s+(?:mi|mis|la|las)\\s+rutinas?\\b(?:\\s+diarias?)?`);
const INICIAL = /^\s*(?:nueva\s+)?rutina(?:\s+(?:nueva|diaria))?\s*[:,]/;

const NUM = '(?:\\d{1,2}|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce)';
const MINUTOS = '(?:[:.]\\d{2}|\\s+y\\s+(?:media|cuarto|\\d{1,2}|cinco|diez|quince|veinte|veinticinco|treinta|cuarenta y cinco|cuarenta|cincuenta)\\b|\\s+menos\\s+(?:cuarto|\\d{1,2}|cinco|diez)\\b)?';
const PERIODO = '(?:\\s*(?:a\\.\\s?m\\.?|p\\.\\s?m\\.?|am\\b|pm\\b)|\\s+(?:de|en|por)\\s+la\\s+(?:manana|tarde|noche|madrugada)|\\s+del\\s+dia\\b)?';
const HORA = `(?:(?:\\b(?:a|para|como\\s+a|tipo)\\s+)las?\\s+${NUM}${MINUTOS}${PERIODO}|\\blas\\s+${NUM}${MINUTOS}${PERIODO}|\\b\\d{1,2}[:.]\\d{2}${PERIODO}|\\b\\d{1,2}\\s*(?:a\\.\\s?m\\.?|p\\.\\s?m\\.?|am\\b|pm\\b)|\\b(?:al?\\s+)?(?:mediodia|medio\\s+dia|medianoche)\\b)`;
const ANTES = '(?:(?:\\d+|un|una|media)\\s*(?:minutos?|min|horas?)(?:\\s+y\\s+media)?|un\\s+cuarto\\s+de\\s+hora|media\\s+hora)\\s+antes';
const AVISO = new RegExp(`(?:\\by\\s+)?\\b(?:avisame|avisarme|aviseme|recuerdame(?:lo|la)?|recordarme|con\\s+(?:el\\s+)?aviso|el\\s+aviso|aviso)\\b\\s*(${ANTES}|${HORA}|(?:a\\s+)?(?:las?\\s+)?\\d{1,2}[:.]?\\d{0,2}${PERIODO})`);
const INICIO = new RegExp(`\\b(?:desde|a\\s+partir\\s+del?|empezando|comenzando|iniciando|arrancando|empieza|inicia)\\s+(?:(?:el|desde)\\s+)?(hoy|pasado\\s+manana|manana|(?:el\\s+)?(?:${SEMANA.join('|')})|(?:el\\s+)?\\d{1,2}(?:\\s+de\\s+[a-z]+)?)`);
const UN_DIA = `(?:${SEMANA.join('|')})s?`;
const CUANTOS = { dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, quince: 15 };
const indiceDia = p => SEMANA.indexOf(SEMANA.includes(p) ? p : p.replace(/s$/, ''));

// Cada forma de decir la repetición: [patrón, resultado]. El orden importa.
const REPETICIONES = [
  [new RegExp(`\\b(?:cada|todos los)\\s+(\\d{1,2}|${Object.keys(CUANTOS).join('|')})\\s+dias\\b`),
    m => { const n = CUANTOS[m[1]] || Number(m[1]); return n === 1 ? { repeticion: 'diaria' } : n <= 60 ? { repeticion: 'cada', cada: n } : null; }],
  [/\b(?:un dia si y (?:un dia|otro) no|dia de por medio|dia (?:de|por) medio|cada tercer dia|cada otro dia|dia si dia no)\b/, () => ({ repeticion: 'cada', cada: 2 })],
  [/\b(?:(?:todos los dias )?(?:de )?lunes a viernes|entre semana|(?:los )?dias (?:de semana|habiles|laborales))\b/, () => ({ repeticion: 'lv' })],
  [new RegExp(`\\b(?:de )?(${SEMANA.join('|')}) a (${SEMANA.join('|')})\\b`), m => {
    const a = indiceDia(m[1]), b = indiceDia(m[2]), lista = [];
    for (let d = a; ; d = (d + 1) % 7) { lista.push(d); if (d === b) break; }
    return lista.length === 7 ? { repeticion: 'diaria' } : { repeticion: 'dias', dias: lista.sort() };
  }],
  [/\b(?:los |todos los |cada )?fin(?:es)? de semana\b/, () => ({ repeticion: 'dias', dias: [0, 6] })],
  [new RegExp(`\\b(?:(?:todos los|cada|los|el)\\s+)?${UN_DIA}(?:\\s*(?:,|y|e)\\s*(?:(?:los|el)\\s+)?${UN_DIA})*\\b`),
    m => ({ repeticion: 'dias', dias: [...new Set((m[0].match(new RegExp(UN_DIA, 'g')) || []).map(indiceDia))].sort() })],
  [/\b(?:todos los dias|todos los santos dias|cada dia|a diario|diariamente|diario|diaria)\b/, () => ({ repeticion: 'diaria' })],
  [/\btodas las (?:mananas|tardes|noches)\b/, () => ({ repeticion: 'diaria' })]
];

// Hora de 24 sin preguntar: "a las 8" es de la mañana; "a las 3", de la tarde.
function hora24(dicha, nocturna) {
  const { h, m, periodo } = dicha;
  if (h >= 13 || (h === 0 && !periodo)) return `${dos(h)}:${dos(m)}`;
  if (periodo === 'am') return `${dos(h % 12)}:${dos(m)}`;
  if (periodo === 'pm') return `${dos((h % 12) + 12)}:${dos(m)}`;
  if (nocturna && h < 12) return `${dos(h + 12)}:${dos(m)}`;
  return `${dos(h >= 1 && h <= 4 ? h + 12 : h)}:${dos(m)}`;
}
const minutosDe = hora => { const [h, m] = hora.split(':').map(Number); return h * 60 + m; };
const horaDeMinutos = n => `${dos(Math.floor(n / 60))}:${dos(n % 60)}`;
// El aviso sin am/pm es el que quede justo antes de la rutina: "gimnasio a las 6, avísame 5:30".
function horaAviso(dicha, rutina, nocturna) {
  if (!rutina || dicha.periodo || dicha.h >= 13 || dicha.h === 0) return hora24(dicha, nocturna);
  const opciones = [dicha.h % 12, (dicha.h % 12) + 12].map(h => h * 60 + dicha.m);
  const antes = x => (minutosDe(rutina) - x + 1440) % 1440;
  return horaDeMinutos(opciones.sort((a, b) => antes(a) - antes(b))[0]);
}

const NOCTURNA = /\b(noches?|acostar(?:me)?|dormir)\b/;

// "a las 8", "8", "8 pm", "a las 5 y media" → "HH:MM" (respuesta a "¿A qué hora?").
function horaSuelta(texto, nombre = '') {
  let t = String(texto || '').trim();
  if (/^\d{1,2}(?:[:.]\d{2})?\s*(?:a\.?\s?m\.?|p\.?\s?m\.?)?[.!]*$/i.test(t) || /^\d{1,2}(?:[:.]\d{2})?\s+(?:de|en|por)\s+la\s+\S+[.!]*$/i.test(t)) t = `a las ${t}`;
  if (norm(t).split(' ').length > 8) return null;
  const dicha = horaDelTexto(t);
  if (!dicha || dicha.h === undefined) return null;
  return hora24(dicha, NOCTURNA.test(base(`${nombre} ${t}`)));
}

const ICONO_DE = [
  [/pastill|medic|vitamin|remedio|insulina|droga/, 'pastilla'], [/gimnasio|gym|ejercicio|pesas|entren/, 'pesa'],
  [/\bleer|libro|lectura|estudi|tarea/, 'libro'], [/matas?\b|plantas?\b|regar|jardin/, 'planta'],
  [/correr|trot|camin|bici/, 'correr'], [/\bagua\b|hidrat/, 'agua'],
  [/comer|desayun|almorz|almuerz|cena|comida|fruta/, 'comida'], [/dormir|acostar|siesta/, 'dormir'],
  [/perr|gat|mascota/, 'mascota'], [/aseo|limpi|barrer|lavar|ordenar|tender/, 'aseo'],
  [/rezar|orar|oracion|medit|corazon|presion/, 'corazon']
];
const iconoDe = nombre => (ICONO_DE.find(([re]) => re.test(base(nombre))) || [null, 'estrella'])[1];

function limpiarNombre(texto) {
  let t = String(texto || '').replace(/\s+/g, ' ').trim();
  const alInicio = /^(?:[\s,.;:"“”«»-]+|(?:de|para|llamada|que se llame|que se llama|que sea|con el nombre|nueva|diaria|y|a|que)(?=\s|:|$))/i;
  const alFinal = /(?:[\s,.;:"“”«»-]+|(?<=\s|^)(?:y|a|de|desde|los|las|el|la|por favor|porfa|porfavor|favor|por|en|que|sea)\.?)$/i;
  for (let antes = null; antes !== t;) { antes = t; t = t.replace(alInicio, '').replace(alFinal, '').trim(); }
  t = t.replace(/\s+([,.;:])/g, '$1').replace(/([,;:])(?:\s*[,;:])+/g, '$1').slice(0, 60).trim();
  return t ? t.charAt(0).toUpperCase() + t.slice(1) : '';
}

/**
 * ¿El mensaje pide programar una rutina? Devuelve
 *   { nombre, hora, aviso, repeticion, dias, cada, inicio, icono }  (hora/aviso/inicio pueden ser null)
 * o null.
 */
function detectarRutina(mensaje, ahora = new Date()) {
  const original = String(mensaje || '').normalize('NFC').trim();
  const b = base(original);
  let desde = 0, antes = '';
  let m = b.match(PEDIDO) || b.match(INICIAL);
  if (m) desde = m.index + m[0].length;
  else {
    m = b.match(A_MIS);
    if (!m) return null;
    const i = m.index + m[0].indexOf(m[1]);
    antes = original.slice(i, i + m[1].length);
    desde = m.index + m[0].length;
  }
  const texto = `${antes} ${original.slice(desde)}`;
  let resto = base(texto);
  let visible = texto;
  // Cada parte entendida se tapa en las dos copias; lo que queda es el nombre.
  const tomar = (re) => {
    const h = resto.match(re);
    if (!h) return null;
    const blanco = ' '.repeat(h[0].length);
    resto = resto.slice(0, h.index) + blanco + resto.slice(h.index + h[0].length);
    visible = visible.slice(0, h.index) + blanco + visible.slice(h.index + h[0].length);
    return h;
  };

  const nocturna = NOCTURNA.test(base(original).replace(/\b(de|en|por) la noche\b/g, ' '));
  const pedidoAviso = tomar(AVISO);
  const inicioDicho = tomar(INICIO);
  let rep = null;
  for (const [re, leer] of REPETICIONES) {
    const h = tomar(re);
    if (h) { rep = leer(h); break; }
  }
  const trozoHora = tomar(new RegExp(HORA));
  const dicha = trozoHora ? horaDelTexto(trozoHora[0]) : null;
  const hora = dicha && dicha.h !== undefined ? hora24(dicha, nocturna) : null;

  let aviso = null;
  if (pedidoAviso) {
    const valor = pedidoAviso[1];
    if (/antes$/.test(valor)) {
      const regla = avisoDelTexto(valor);
      const min = regla && regla.startsWith('antes:') ? Number(regla.slice(6)) : 0;
      if (min && hora) aviso = horaDeMinutos(Math.max(0, minutosDe(hora) - min));
    } else {
      const a = horaDelTexto(/las?\s/.test(valor) ? valor : `a las ${valor.replace(/^a\s+/, '')}`);
      if (a && a.h !== undefined) aviso = horaAviso(a, hora, nocturna);
    }
  }
  let inicio = null;
  if (inicioDicho) {
    const dichoDia = inicioDicho[1];
    const frase = SEMANA.includes(dichoDia) || /^\d/.test(dichoDia) ? `el ${dichoDia}` : dichoDia;
    inicio = fechasDelTexto(frase, colombiaDateString(ahora)).find(f => f.fecha)?.fecha || null;
  }
  const nombre = limpiarNombre(visible);
  return {
    nombre, hora, aviso, inicio, icono: iconoDe(nombre),
    repeticion: rep?.repeticion || 'diaria', dias: rep?.dias || [], cada: rep?.cada || 2
  };
}

// sinFechaDicha: el usuario no dijo desde cuándo; si hoy no sale por la hora, se explica.
function textoCreada(r, sinFechaDicha = true, ahora = new Date()) {
  const hoy = colombiaDateString(ahora);
  const primero = primerAviso(r, ahora);
  const pasoHoy = sinFechaDicha && primero !== hoy && instante(hoy, r.hora_aviso) < ahora.getTime() &&
    tocaEnFecha({ ...r, fecha_inicio: hoy, base: null }, hoy);
  let cuando = '';
  if (primero) {
    const dia = Number(primero.slice(8));
    const nombre = primero === hoy ? 'hoy' : primero === sumarDias(hoy, 1) ? 'mañana' : `el ${NOMBRE_DIA[diaSemana(primero)]} ${dia}`;
    cuando = `\nEl primer aviso llega ${nombre}${pasoHoy ? ' porque la hora de hoy ya pasó' : ''}.`;
  }
  return `✅ Rutina creada: *${r.nombre}*\nA las ${hora12(r.hora)}, ${repeticionTexto(r)}.\nTe aviso a las ${hora12(r.hora_aviso)}${cuando}\n\nPara cambiarla: Agenda → Rutina diaria.`;
}

module.exports = {
  respuestaSimple, esPalabra, parseRespuestas, porNombre, elegirOpcion, preguntaCual,
  textoAviso, textoResumen, textoMarca, textoLuego, textoVarias, proximaPregunta,
  tocaEnFecha, repeticionTexto, primerAviso, detectarRutina, horaSuelta, textoCreada, iconoDe,
  hora12, instante, enLista, minuscula, norm
};
