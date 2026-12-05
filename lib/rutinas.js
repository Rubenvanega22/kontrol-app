// /lib/rutinas.js — Rutina diaria: lo que se entiende por WhatsApp y los textos.
//   • "agrégame la rutina tomar pastillas a las 8 todos los días"
//   • Varias veces al día: "a las 8 am y 8 pm" o "cada 8 horas desde las 6 am". Cada vez es
//     una toma independiente, con su aviso y su respuesta.
//   • Respuestas al aviso: 1/sí, 2/no, 3/luego y "gimnasio 1, minoxidil segunda 2"
//   • Proyectos (horas de trabajo): "agrégame el proyecto Excelente de lunes a sábado con
//     meta de 20 horas a la semana"; se responde con horas: "excelente 4,5".
// La fecha y la hora las calcula el CÓDIGO, en hora Colombia. Qué toca cada día y la racha
// los decide la base (migrations/20261126_rutinas.sql); aquí tocaEnFecha solo sirve para
// decirle al usuario cuándo empieza.
// Funciones puras (sin base ni red), probadas en pruebas/probar-rutinas.js.

const { colombiaDateString } = require('./datetime');
const { avisoDelTexto, normalizar } = require('./horas-habladas');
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

// Con un error de tecleo: "minoxiden" es "minoxidin" (1 letra; 2 en nombres largos).
function distancia(a, b) {
  if (Math.abs(a.length - b.length) > 2) return 9;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const fila = [i];
    for (let j = 1; j <= b.length; j++) fila[j] = Math.min(prev[j] + 1, fila[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = fila;
  }
  return prev[b.length];
}
const parecida = (dicha, nombre) => dicha.length >= 4 && !/\d/.test(dicha) && distancia(dicha, nombre) <= (nombre.length >= 7 ? 2 : 1);

// El elemento (con .nombre) al que se refieren esas palabras. null si ninguno o varios.
// Primero con las palabras exactas; si nada calza, con un error de tecleo.
function porNombre(texto, lista) {
  const dichas = palabrasDe(texto);
  if (!dichas.length) return null;
  const calzan = igual => lista.filter(x => {
    const nombre = palabrasDe(x.nombre);
    return dichas.every(d => nombre.some(n => igual(d, n)));
  });
  let hallados = calzan(mismaPalabra);
  if (!hallados.length) hallados = calzan((d, n) => mismaPalabra(d, n) || parecida(d, n));
  if (hallados.length < 2) return hallados[0] || null;
  const exactos = hallados.filter(x => palabrasDe(x.nombre).join(' ') === dichas.join(' '));
  return exactos.length === 1 ? exactos[0] : null;
}

// ─── Proyectos: horas trabajadas ──────────────────────────────
const esProyecto = f => f.tipo === 'proyecto';
const numeroHoras = h => String(Math.round(h * 10) / 10).replace('.', ',');
const textoHoras = h => `${numeroHoras(h)} h`;
// "cuatro horas", "cuatro y media" → "4 horas", "4 y media" (solo antes de esas palabras).
const EN_LETRAS = { cero: 0, una: 1, un: 1, uno: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9, diez: 10, once: 11, doce: 12 };
const conNumeros = t => String(t || '').replace(
  new RegExp(`\\b(${Object.keys(EN_LETRAS).join('|')})\\b(?=\\s+(?:horas?\\b|y\\s+medi))|\\bcero\\b`, 'gi'),
  (m) => String(EN_LETRAS[m.toLowerCase()]));
// "4,5", "4 y media", "media hora" → "4m", "0m"; "4 horas" → "4". Así sobreviven a norm().
const marcarMedias = t => String(t || '')
  .replace(/(\d{1,2})\s*(?:horas?|hrs?|h)?\s+y\s+medi[ao]\b/gi, '$1m')
  .replace(/(?<!\d)(\d{1,2})[.,]5(?!\d)/g, '$1m')
  .replace(/(?<!\d)(\d{1,2})[.,]0(?!\d)/g, '$1')
  .replace(/\bmedi[ao]\s+hora\b/gi, '0m')
  .replace(/(\d{1,2}m?)\s*(?:horas?|hrs?|h)\b/gi, '$1');
function horasDeToken(p) {
  const m = /^(\d{1,2})(m?)$/.exec(p);
  if (!m) return null;
  const h = Number(m[1]) + (m[2] ? 0.5 : 0);
  return h <= 24 ? h : null;
}
// El mensaje entero son horas: "4", "4,5", "cuatro horas", "media hora". Si no, null.
function horasSimples(texto) {
  const t = String(texto || '').replace(/\bcero\b/gi, '0').replace(/\bhoy\b/gi, ' ').replace(/\buna\s+hora\b/gi, '1 hora');
  return horasDeToken(norm(marcarMedias(normalizar(t))));
}

// ─── Varias veces al día ──────────────────────────────────────
// Cada fila de un día es una toma: n = cuál es, de = cuántas tiene ese día su rutina.
function etiquetar(filas) {
  const grupos = new Map();
  for (const f of filas) {
    if (!grupos.has(f.rutina_id)) grupos.set(f.rutina_id, []);
    grupos.get(f.rutina_id).push(f);
  }
  for (const g of grupos.values()) g.sort((a, b) => a.toma - b.toma);
  return filas.map(f => ({ ...f, n: grupos.get(f.rutina_id).indexOf(f) + 1, de: grupos.get(f.rutina_id).length }));
}
// "Minoxidil (2 de 2)"; con una sola vez, solo el nombre.
const etiqueta = f => (f.de > 1 ? `${f.nombre} (${f.n} de ${f.de})` : f.nombre);

const ORDINAL = ['', 'primera', 'segunda', 'tercera', 'cuarta', 'quinta', 'sexta'];
const SELECTOR = {
  primera: 1, '1ra': 1, '1era': 1, segunda: 2, '2da': 2, tercera: 3, '3ra': 3, '3era': 3,
  cuarta: 4, '4ta': 4, quinta: 5, '5ta': 5, sexta: 6, '6ta': 6, ultima: 'ultima', todas: 'todas'
};
// "1 de 2" → toma1 · "las dos", "ambas" → todas. Así no se confunden con las respuestas 1 y 2.
const conSelectores = t => t
  .replace(/\b([1-6]) de [2-6]\b/g, 'toma$1')
  .replace(/\b(?:las (?:dos|tres|cuatro|cinco|seis)|ambas)\b/g, 'todas');
const selectorDe = p => (/^toma[1-6]$/.test(p) ? Number(p.slice(4))
  : Object.prototype.hasOwnProperty.call(SELECTOR, p) ? SELECTOR[p] : null);

const sinResponder = f => !f.estado || f.estado === 'luego';
// Las tomas a las que se refiere "minoxidil" (con o sin "segunda"). 'dudosa': hay que preguntar.
function tomasDe(filas, selector) {
  if (selector === 'todas') {
    const pendientes = filas.filter(sinResponder);
    return pendientes.length ? pendientes : filas;
  }
  if (selector === 'ultima') return [filas[filas.length - 1]];
  if (selector) return filas[selector - 1] ? [filas[selector - 1]] : null;
  if (filas.length === 1) return filas;
  const pendientes = filas.filter(sinResponder);
  const avisadas = pendientes.filter(f => f.avisado_at || f.resumen_at);
  if (avisadas.length === 1) return avisadas;
  if (!avisadas.length && pendientes.length === 1) return pendientes;
  return 'dudosa';
}
function porRutinas(filas) {
  const grupos = new Map();
  for (const f of filas) {
    const clave = f.rutina_id ?? f.nombre;
    if (!grupos.has(clave)) grupos.set(clave, { nombre: f.nombre, proyecto: esProyecto(f), filas: [] });
    grupos.get(clave).filas.push(f);
  }
  for (const g of grupos.values()) g.filas.sort((a, b) => (a.toma || 1) - (b.toma || 1));
  return [...grupos.values()];
}

// "gimnasio 1, excelente 4,5" → [{ fila, r }]; si no se sabe cuál toma, { dudosa: filas, r }.
// En un proyecto r son las horas (número). Todo el mensaje debe ser pares nombre+respuesta de
// lo de hoy; si no, null (es otra cosa y la atiende la IA).
function parseRespuestas(texto, filas) {
  // "Syspro8 2": el número pegado al nombre se separa.
  const t = conSelectores(norm(marcarMedias(conNumeros(String(texto || '').replace(/m[aá]s\s+tarde/gi, 'luego')
    .replace(/([a-zñáéíóú]{3,})(\d)/gi, '$1 $2')))));
  const p = t.split(' ').filter(Boolean);
  if (p.length < 2 || p.length > 40) return null;
  const grupos = porRutinas(filas);
  const memo = new Map();
  const desde = (i) => {
    if (i === p.length) return [];
    if (memo.has(i)) return memo.get(i);
    let hallado = null;
    // Primero el nombre más largo: "estudiar 2 horas 1" no se corta en el "2".
    for (let j = p.length - 1; j > i && !hallado; j--) {
      if (!['si', 'no', 'luego'].includes(p[j]) && horasDeToken(p[j]) === null) continue;
      let trozo = p.slice(i, j);
      while (trozo[0] === 'y') trozo = trozo.slice(1);
      const selector = trozo.map(selectorDe).find(Boolean) || null;
      const grupo = porNombre(trozo.filter(x => !selectorDe(x)).join(' '), grupos);
      if (!grupo) continue;
      let estas;
      if (grupo.proyecto) {
        const r = p[j] === 'no' ? 0 : horasDeToken(p[j]);
        if (r === null) continue;
        estas = [{ fila: grupo.filas[0], r }];
      } else {
        const r = RESPUESTAS[p[j]];
        const tomas = r && tomasDe(grupo.filas, selector);
        if (!tomas) continue;
        estas = tomas === 'dudosa' ? [{ dudosa: grupo.filas, r }] : tomas.map(fila => ({ fila, r }));
      }
      const resto = desde(j + 1);
      if (resto) hallado = [...estas, ...resto];
    }
    memo.set(i, hallado);
    return hallado;
  };
  return desde(0);
}

// "gimnasio 1, minoxidil segunda 2, excelente 4": con los nombres de lo que está pendiente.
function ejemplo(filas) {
  const rutinas = filas.filter(f => !esProyecto(f)).slice(0, 2).map((f, i) => {
    const repetida = filas.filter(x => x.nombre === f.nombre).length > 1;
    return `${f.nombre.toLowerCase()}${repetida ? ` ${ORDINAL[f.n]}` : ''} ${i + 1}`;
  });
  const proyectos = filas.filter(esProyecto).slice(0, 2).map((f, i) => `${f.nombre.toLowerCase()} ${[4, 2][i]}`);
  return [...rutinas, ...proyectos].join(', ');
}
const preguntaToma = filas => {
  const pendientes = filas.filter(sinResponder);
  return `¿Cuál *${filas[0].nombre}*? Responde, por ejemplo: ${ejemplo(pendientes.length > 1 ? pendientes : filas)}`;
};

// Respuesta a "¿Es por X o por Y?". opciones: [{ tipo: 'rutina'|'proyecto'|'pago'|'actividad', nombre, n }].
function elegirOpcion(texto, opciones) {
  const t = conSelectores(norm(texto));
  const dichos = [['rutina', /\brutina\b/], ['proyecto', /\b(proyecto|horas)\b/], ['pago', /\bpago\b/], ['actividad', /\b(actividad|cita|evento)\b/]]
    .filter(([, re]) => re.test(t)).map(([tipo]) => tipo);
  if (dichos.length === 1) {
    const deEseTipo = opciones.filter(o => o.tipo === dichos[0]);
    if (deEseTipo.length === 1) return deEseTipo[0];
  }
  const palabras = t.split(' ');
  if (palabras.length > 7) return null;
  const selector = palabras.map(selectorDe).find(x => typeof x === 'number');
  const posibles = selector ? opciones.filter(o => o.tipo === 'rutina' && o.n === selector) : opciones;
  const resto = palabras.filter(x => !selectorDe(x) && !/^(rutina|proyecto|horas|pago|actividad|cita|evento)$/.test(x)).join(' ');
  if (selector && !palabrasDe(resto).length) return posibles.length === 1 ? posibles[0] : null;
  return porNombre(resto, posibles);
}

const ARTICULO = { rutina: 'la rutina', proyecto: 'el proyecto', pago: 'el pago', actividad: 'la actividad' };
const nombrar = o => `${ARTICULO[o.tipo]} *${o.nombre}*`;
// horas: lo que se escribió cuando una de las opciones es un proyecto.
function preguntaCual(opciones, horas) {
  const proyecto = horas === undefined || horas === null ? null : opciones.find(o => o.tipo === 'proyecto');
  if (!proyecto) return `¿Es por ${opciones.map(nombrar).join(' o por ')}?`;
  const otros = opciones.filter(o => o !== proyecto);
  const cuantas = `${numeroHoras(horas)} ${horas === 1 ? 'hora' : 'horas'}`;
  if (!otros.length) return `¿Son ${cuantas} de *${proyecto.nombre}*? Responde sí, o escribe por ejemplo: ${proyecto.nombre.toLowerCase()} ${numeroHoras(horas)}`;
  return `¿Son ${cuantas} de *${proyecto.nombre}* o respondes ${otros.map(nombrar).join(' o ')}?`;
}

// ─── Textos de los avisos y respuestas ────────────────────────
const textoAviso = nombre => `⏰ Recuerda: ${minuscula(nombre)}. Responde 1 cuando lo hagas, 2 si no lo hiciste, 3 si lo harás más tarde`;

// filas: lo que falta responder, ya etiquetado ({ nombre, n, de, tipo }).
function textoResumen(filas) {
  const proyectos = filas.filter(esProyecto), rutinas = filas.filter(f => !esProyecto(f));
  if (proyectos.length) {
    const nombres = enLista(proyectos.map(p => `*${p.nombre}*`));
    if (rutinas.length) {
      return `🌙 Te falta marcar hoy:\n${rutinas.map(f => `• ${etiqueta(f)}`).join('\n')}\n\n💼 ¿Cuántas horas trabajaste hoy en ${nombres}?\n\nResponde de una vez, por ejemplo: ${ejemplo(filas)}`;
    }
    if (proyectos.length === 1) return `💼 ¿Cuántas horas trabajaste hoy en ${nombres}?`;
    return `💼 ¿Cuántas horas trabajaste hoy?\n${proyectos.map(p => `• ${p.nombre}`).join('\n')}\n\nResponde, por ejemplo: ${ejemplo(proyectos)}`;
  }
  if (filas.length === 1) return `🌙 Te falta marcar hoy: *${etiqueta(filas[0])}*.\nResponde 1 si lo hiciste o 2 si no.`;
  return `🌙 Te falta marcar hoy:\n${filas.map(f => `• ${etiqueta(f)}`).join('\n')}\n\nResponde de una vez, por ejemplo: ${ejemplo(filas)}`;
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

// Proyecto: { nombre, horas, antes, totales: { semana, mes, meta } }.
const textoSemana = t => (t.meta
  ? `Semana: ${numeroHoras(t.semana)} de ${numeroHoras(t.meta)} h.`
  : `Semana: ${textoHoras(t.semana)}.`);
function textoProyectoHoras({ nombre, horas, antes, totales }, a) {
  const cabeza = antes !== null && antes !== undefined ? `💼 Corregido: ${nombre} ${textoHoras(horas)} hoy.`
    : horas > 0 ? `💼 ${nombre}: ${textoHoras(horas)} hoy.` : `Anotado: hoy 0 h en *${nombre}*.`;
  const completo = a.total && a.hechas === a.total ? `\n✅ ¡Día completo! 🔥 Racha: ${dias(a.racha)}.` : '';
  return `${cabeza}\n${textoSemana(totales)} Mes: ${textoHoras(totales.mes)}.${completo}`;
}

function textoVarias(items, a) {
  const lineas = items.map(({ nombre, r, preguntar, proyecto, horas }) => (proyecto ? `💼 ${nombre}: ${textoHoras(horas)}`
    : r === '1' ? `✅ ${nombre}: hecho`
    : r === '2' ? `✖️ ${nombre}: no lo hiciste`
      : `👌 ${nombre}: ${preguntar ? `te pregunto a las ${hora12(horaColombia(preguntar))}` : 'márcala en la app'}`));
  const fin = a.total && a.hechas === a.total
    ? `¡Día completo! ${lineaAvance(a)}\n🔥 Racha: ${dias(a.racha)}.`
    : lineaAvance(a);
  const conHoras = items.filter(i => i.proyecto);
  const semana = conHoras.length === 1 && conHoras[0].totales ? `\n${textoSemana(conHoras[0].totales)}` : '';
  return `${lineas.join('\n')}\n${fin}${semana}`;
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
    const lista = [1, 2, 3, 4, 5, 6, 0].filter(d => (r.dias || []).includes(d));
    const seguidos = lista.length >= 3 && lista.every((d, i) => (d + 6) % 7 === ((lista[0] + 6) % 7) + i);
    if (seguidos) return `${NOMBRE_DIA[lista[0]]} a ${NOMBRE_DIA[lista[lista.length - 1]]}`;
    return enLista(lista.map(d => NOMBRE_DIA[d]));
  }
  return 'todos los días';
}
const horasDe = r => r.horas || [r.hora];
const avisosDe = r => r.avisos || [r.hora_aviso];
const listaHoras = l => enLista(l.map(hora12));

// Primer día en que saldrá un aviso (hoy solo si queda alguna hora por delante).
function primerAviso(r, ahora = new Date()) {
  const hoy = colombiaDateString(ahora);
  for (let i = 0; i <= 400; i++) {
    const f = sumarDias(hoy, i);
    if (!tocaEnFecha(r, f)) continue;
    if (i === 0 && avisosDe(r).every(a => instante(f, a) < ahora.getTime() - 60 * 1000)) continue;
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
const MINUTOS = '(?:[:.]\\d{2}|\\s+y\\s+(?!(?:[12346789]|1[12])\\s*(?:a\\.\\s?m|p\\.\\s?m|am\\b|pm\\b|(?:de|en|por)\\s+la\\b|y\\s+(?:media|cuarto)\\b))(?:media|cuarto|\\d{1,2}|cinco|diez|quince|veinte|veinticinco|treinta|cuarenta y cinco|cuarenta|cincuenta)\\b|\\s+menos\\s+(?:cuarto|\\d{1,2}|cinco|diez)\\b)?';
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

const MAX_VECES = 6;
const NUMEROS = { una: 1, un: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9, diez: 10, once: 11, doce: 12, veinticuatro: 24 };
const CUALQUIER_NUMERO = `(\\d{1,2}|${Object.keys(NUMEROS).join('|')})`;
const numero = p => (p === undefined ? 1 : NUMEROS[p] || Number(p));
const VECES_AL_DIA = new RegExp(`\\b${CUALQUIER_NUMERO}\\s+veces\\s+(?:(?:al|por|en el|cada)\\s+dia|diarias?)\\b`);
const CADA_HORAS = new RegExp(`\\bcada\\s+(?:${CUALQUIER_NUMERO}\\s*)?(?:horas?|hrs?)\\b`);
const DESDE_HORA = new RegExp(`\\b(?:desde|empezando|comenzando|iniciando|arrancando|empieza|inicia|a\\s+partir\\s+de)\\s+(?:a\\s+)?(?:las?\\s+${NUM}${MINUTOS}${PERIODO}|\\d{1,2}(?:[:.]\\d{2}${PERIODO}|\\s*(?:a\\.\\s?m\\.?|p\\.\\s?m\\.?|am\\b|pm\\b)))`);
// Otra hora de la lista: ", 2 pm", "y a las 8 de la noche". No es "y media" ni "3 veces".
const OTRA_HORA = new RegExp(`\\s*(?:,\\s*(?:y\\s+)?|(?:y|e)\\s+)(?:(?:tambien\\s+)?(?:a\\s+)?las?\\s+)?(${NUM}(?:[:.]\\d{2}|\\s+y\\s+(?:media|cuarto)\\b)?(?![\\d:])${PERIODO})(?!\\s*(?:veces|vez|dias?|minutos?|horas?)\\b)`, 'y');

const ERROR_CADA = 'Para varias veces al día usa de "cada 4 horas" a "cada 12 horas" (máximo 6 veces). Si es una sola vez, dime la hora.';
const ERROR_MUCHAS = 'Puedo programar hasta 6 veces al día. Dime máximo 6 horas.';


// "cada 8 horas desde las 6 am" → 06:00, 14:00 y 22:00, en orden del día.
function tomasCada(inicio, horas) {
  const veces = Math.floor(24 / horas);
  const lista = Array.from({ length: veces }, (_, k) => horaDeMinutos((minutosDe(inicio) + k * horas * 60) % 1440));
  return [...new Set(lista)].sort();
}

// Las siguientes horas de una lista quedan, sin am/pm, después de la anterior: "8, 2 y 10".
function horaSiguiente(dicha, anterior, nocturna) {
  if (dicha.periodo || dicha.h >= 13 || dicha.h === 0) return hora24(dicha, nocturna);
  const opciones = [dicha.h % 12, (dicha.h % 12) + 12].map(h => h * 60 + dicha.m);
  return horaDeMinutos(opciones.find(x => x > minutosDe(anterior)) ?? opciones[1]);
}

// Las horas de la primera lista que aparezca en el texto (en minúsculas y sin tildes).
// tapar(inicio, largo) quita lo leído, para que no quede en el nombre.
function leerHoras(texto, tapar, nocturna) {
  const primera = texto.match(new RegExp(HORA));
  const dicha = primera ? horaDelTexto(primera[0]) : null;
  if (!dicha || dicha.h === undefined) return [];
  tapar(primera.index, primera[0].length);
  const horas = [hora24(dicha, nocturna)];
  let fin = primera.index + primera[0].length;
  while (horas.length <= MAX_VECES) {
    OTRA_HORA.lastIndex = fin;
    const m = OTRA_HORA.exec(texto);
    if (!m) break;
    const d = horaDelTexto(`a las ${m[1]}`);
    if (!d || d.h === undefined) break;
    horas.push(horaSiguiente(d, horas[horas.length - 1], nocturna));
    tapar(m.index, m[0].length);
    fin = m.index + m[0].length;
  }
  return horas;
}

// "a las 8", "8 pm", "8 am, 2 pm y 8 pm" → ['08:00', …] (respuesta a "¿A qué hora?").
function horasSueltas(texto, nombre = '') {
  let t = String(texto || '').trim();
  if (/^\d{1,2}(?:[:.]\d{2})?\s*(?:[.!]*$|,|y\s|a\.?\s?m|p\.?\s?m|(?:de|en|por)\s+la\b)/i.test(t)) t = `a las ${t}`;
  if (norm(t).split(' ').length > 24) return [];
  return leerHoras(base(t), () => {}, NOCTURNA.test(base(`${nombre} ${t}`)));
}
const horaSuelta = (texto, nombre) => horasSueltas(texto, nombre)[0] || null;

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
  const alInicio = /^(?:[\s,.;:"“”«»-]+|(?:de|para|llamada|llamado|que se llame|que se llama|que sea|con el nombre|nueva|diaria|y|a|que)(?=\s|:|$))/i;
  const alFinal = /(?:[\s,.;:"“”«»-]+|(?<=\s|^)(?:y|a|de|desde|con|los|las|el|la|por favor|porfa|porfavor|favor|por|en|que|sea)\.?)$/i;
  for (let antes = null; antes !== t;) { antes = t; t = t.replace(alInicio, '').replace(alFinal, '').trim(); }
  t = t.replace(/\s+([,.;:])/g, '$1').replace(/([,;:])(?:\s*[,;:])+/g, '$1').slice(0, 60).trim();
  return t ? t.charAt(0).toUpperCase() + t.slice(1) : '';
}

/**
 * ¿El mensaje pide programar una rutina? Devuelve
 *   { nombre, hora, aviso, horas, avisos, cadaHoras, veces, error, repeticion, dias, cada, inicio, icono }
 * (hora/aviso/inicio pueden ser null; horas/avisos solo con varias veces al día) o null.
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
  const tapar = (inicio, largo) => {
    const blanco = ' '.repeat(largo);
    resto = resto.slice(0, inicio) + blanco + resto.slice(inicio + largo);
    visible = visible.slice(0, inicio) + blanco + visible.slice(inicio + largo);
  };
  const tomar = (re) => {
    const h = resto.match(re);
    if (h) tapar(h.index, h[0].length);
    return h;
  };

  const nocturna = NOCTURNA.test(base(original).replace(/\b(de|en|por) la noche\b/g, ' '));
  const pedidoAviso = tomar(AVISO);
  const vecesDichas = tomar(VECES_AL_DIA);
  const cadaDicho = tomar(CADA_HORAS);
  let cadaHoras = cadaDicho ? numero(cadaDicho[1]) : null;
  const desdeHora = cadaDicho ? tomar(DESDE_HORA) : null;
  const inicioDicho = tomar(INICIO);
  let rep = null;
  for (const [re, leer] of REPETICIONES) {
    const h = tomar(re);
    if (h) { rep = leer(h); break; }
  }
  let leidas = [];
  if (desdeHora) {
    const d = horaDelTexto(desdeHora[0]);
    if (d && d.h !== undefined) leidas = [hora24(d, nocturna)];
  } else {
    leidas = leerHoras(resto, tapar, nocturna);
  }
  let error = null;
  if (cadaHoras === 24) cadaHoras = null;
  else if (cadaHoras !== null && (cadaHoras < 4 || cadaHoras > 12)) { error = ERROR_CADA; cadaHoras = null; }
  if (cadaHoras && leidas.length) leidas = tomasCada(leidas[0], cadaHoras);
  const unicas = [...new Set(leidas)].sort();
  const veces = vecesDichas ? numero(vecesDichas[1]) : null;
  if (unicas.length > MAX_VECES || veces > MAX_VECES) error = ERROR_MUCHAS;
  const hora = unicas[0] || null;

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
  const varias = unicas.length > 1;
  // "avísame 15 minutos antes" vale para cada vez; una hora de aviso, para la primera.
  const relativo = !!pedidoAviso && /antes$/.test(pedidoAviso[1]);
  const antelacion = relativo && aviso && hora ? (minutosDe(hora) - minutosDe(aviso) + 1440) % 1440 : 0;
  const avisos = varias ? unicas.map((h, i) => (relativo
    ? horaDeMinutos(Math.max(0, minutosDe(h) - antelacion)) : i === 0 && aviso ? aviso : h)) : null;
  return {
    nombre, hora, aviso, inicio, icono: iconoDe(nombre), error, veces, cadaHoras,
    horas: varias ? unicas : null, avisos,
    repeticion: rep?.repeticion || 'diaria', dias: rep?.dias || [], cada: rep?.cada || 2
  };
}

// sinFechaDicha: el usuario no dijo desde cuándo; si hoy no sale por la hora, se explica.
function textoCreada(r, sinFechaDicha = true, ahora = new Date()) {
  const hoy = colombiaDateString(ahora);
  const primero = primerAviso(r, ahora);
  const pasoHoy = sinFechaDicha && primero !== hoy && avisosDe(r).every(a => instante(hoy, a) < ahora.getTime()) &&
    tocaEnFecha({ ...r, fecha_inicio: hoy, base: null }, hoy);
  // Empieza hoy pero alguna vez ya pasó: queda en la lista de hoy, sin aviso.
  const pasadas = r.horas && primero === hoy
    ? horasDe(r).filter((h, i) => instante(hoy, avisosDe(r)[i]) < ahora.getTime() - 60 * 1000) : [];
  const yaPasaron = pasadas.length
    ? `\nHoy ya ${pasadas.length > 1 ? 'pasaron las' : 'pasó la'} de las ${listaHoras(pasadas)} Márcala${pasadas.length > 1 ? 's' : ''} en la app o en el mensaje de las 8 p. m.` : '';
  let cuando = '';
  if (primero) {
    const dia = Number(primero.slice(8));
    const nombre = primero === hoy ? 'hoy' : primero === sumarDias(hoy, 1) ? 'mañana' : `el ${NOMBRE_DIA[diaSemana(primero)]} ${dia}`;
    cuando = `\nEl primer aviso llega ${nombre}${pasoHoy ? ' porque la hora de hoy ya pasó' : ''}.`;
  }
  const cuantas = r.horas ? `${r.horas.length} veces al día, a las` : 'A las';
  return `✅ Rutina creada: *${r.nombre}*\n${cuantas} ${listaHoras(horasDe(r))}, ${repeticionTexto(r)}.\nTe aviso a las ${listaHoras(avisosDe(r))}${cuando}${yaPasaron}\n\nPara cambiarla: Agenda → Rutina diaria.`;
}

// ─── Crear un proyecto por WhatsApp ───────────────────────────
// "agrégame el proyecto Excelente de lunes a sábado", "crea un proyecto tesis".
const PEDIDO_PROYECTO = new RegExp(`\\b${VERBO}\\s+(?:(?:un|el|este|mi|otro|nuevo|agregar|crear|programar|poner)\\s+)*proyecto\\b(?:\\s+nuevo)?`);
const INICIAL_PROYECTO = /^\s*(?:nuevo\s+)?proyecto(?:\s+nuevo)?\s*[:,]/;
const DECENAS = { sesenta: 60, setenta: 70, ochenta: 80, noventa: 90, cien: 100 };
const NUM_META = '(?:\\d{1,3}(?:[.,]5)?|(?:treinta|cuarenta|cincuenta)(?:\\s+y\\s+(?:uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve))?|sesenta|setenta|ochenta|noventa|cien|veinti[a-z]+|veinte|dieci[a-z]+|once|doce|trece|catorce|quince|diez|nueve|ocho|siete|seis|cinco|cuatro|tres|dos|una|un)';
const UNIDAD = '(?:horas?|hrs?|h\\b)';
const POR_SEMANA = '(?:(?:a|por|en|cada)\\s+(?:la\\s+)?semana\\b|semanal(?:es)?\\b)';
const METAS = [
  // "con meta de 20 horas a la semana", "meta semanal de 20"
  new RegExp(`(?:\\b(?:y|con|una|la)\\s+)*\\bmeta\\b\\s*(?:semanal\\b\\s*)?(?::\\s*)?(?:de\\s+)?(${NUM_META})(?![a-z0-9])(\\s+y\\s+media\\b)?(?:\\s*${UNIDAD})?(\\s+y\\s+media\\b)?(?:\\s*${POR_SEMANA})?`),
  // "20 horas a la semana", sin la palabra meta
  new RegExp(`(?:\\b(?:y|con|para)\\s+)*\\b(${NUM_META})(?![a-z0-9])(\\s+y\\s+media\\b)?\\s*${UNIDAD}(\\s+y\\s+media\\b)?\\s*${POR_SEMANA}`)
];
const ERROR_META = 'La meta semanal debe estar entre 1 y 100 horas. Repite el mensaje con otra meta, o sin ella.';

/**
 * ¿El mensaje pide crear un proyecto? Devuelve
 *   { tipo: 'proyecto', nombre, repeticion, dias, cada, inicio, meta, error } o null.
 */
function detectarProyecto(mensaje, ahora = new Date()) {
  const original = String(mensaje || '').normalize('NFC').trim();
  const b = base(original);
  const m = b.match(PEDIDO_PROYECTO) || b.match(INICIAL_PROYECTO);
  if (!m) return null;
  const texto = original.slice(m.index + m[0].length);
  let resto = base(texto);
  let visible = texto;
  const tomar = (re) => {
    const h = resto.match(re);
    if (!h) return null;
    const blanco = ' '.repeat(h[0].length);
    resto = resto.slice(0, h.index) + blanco + resto.slice(h.index + h[0].length);
    visible = visible.slice(0, h.index) + blanco + visible.slice(h.index + h[0].length);
    return h;
  };
  const dicha = tomar(METAS[0]) || tomar(METAS[1]);
  let meta = null;
  if (dicha) {
    const palabra = dicha[1].replace(',', '.');
    const valor = DECENAS[palabra] ?? Number(/^\d/.test(palabra) ? palabra : normalizar(palabra));
    meta = valor + (dicha[2] || dicha[3] ? 0.5 : 0);
  }
  const inicioDicho = tomar(INICIO);
  let rep = null;
  for (const [re, leer] of REPETICIONES) {
    const h = tomar(re);
    if (h) { rep = leer(h); break; }
  }
  tomar(new RegExp(HORA));   // un proyecto no tiene hora: no es parte del nombre
  let inicio = null;
  if (inicioDicho) {
    const dichoDia = inicioDicho[1];
    const frase = SEMANA.includes(dichoDia) || /^\d/.test(dichoDia) ? `el ${dichoDia}` : dichoDia;
    inicio = fechasDelTexto(frase, colombiaDateString(ahora)).find(f => f.fecha)?.fecha || null;
  }
  const error = meta !== null && !(meta >= 1 && meta <= 100) ? ERROR_META : null;
  return {
    tipo: 'proyecto', nombre: limpiarNombre(visible), inicio, error, meta: error ? null : meta,
    repeticion: rep?.repeticion || 'diaria', dias: rep?.dias || [], cada: rep?.cada || 2
  };
}

function textoProyecto(r, ahora = new Date()) {
  const hoy = colombiaDateString(ahora);
  let primero = null;
  for (let i = 0; i <= 400 && !primero; i++) if (tocaEnFecha(r, sumarDias(hoy, i))) primero = sumarDias(hoy, i);
  let extra = '';
  if (primero === hoy && Number(horaColombia(ahora).slice(0, 2)) >= 21) {
    extra = `\nHoy ya pasó la hora de preguntar. Si trabajaste, escríbeme: ${r.nombre.toLowerCase()} 3`;
  } else if (primero && primero !== hoy) {
    const cuando = primero === sumarDias(hoy, 1) ? 'mañana' : `el ${NOMBRE_DIA[diaSemana(primero)]} ${Number(primero.slice(8))}`;
    extra = `\nLa primera pregunta llega ${cuando}.`;
  }
  const dias = repeticionTexto(r);
  const meta = r.meta_semana ? `\nMeta: ${numeroHoras(r.meta_semana)} horas a la semana.` : '';
  return `✅ Proyecto creado: *${r.nombre}*\n${dias.charAt(0).toUpperCase()}${dias.slice(1)}.${meta}\nA las 8 p. m. te pregunto cuántas horas trabajaste.${extra}\n\nPara cambiarlo: Agenda → Rutina diaria.`;
}

module.exports = {
  detectarProyecto, textoProyecto, textoProyectoHoras, horasSimples, textoHoras, numeroHoras, esProyecto,
  respuestaSimple, esPalabra, parseRespuestas, porNombre, elegirOpcion, preguntaCual,
  textoAviso, textoResumen, textoMarca, textoLuego, textoVarias, proximaPregunta,
  tocaEnFecha, repeticionTexto, primerAviso, detectarRutina, horaSuelta, horasSueltas, textoCreada, iconoDe,
  etiquetar, etiqueta, ejemplo, preguntaToma, tomasCada, listaHoras, ERROR_MUCHAS,
  hora12, instante, enLista, minuscula, norm
};
