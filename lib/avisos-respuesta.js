// /lib/avisos-respuesta.js — Respuestas a varios avisos a la vez (rutinas, pagos y citas).
//   • Los avisos que salen juntos van en un solo mensaje con letras:
//     "Tienes 3 pendientes: A) Gimnasio · B) Creatina · C) Pago Luz. Responde: A1 B1 C2, o 'todas 1'"
//   • Se entiende "A1 B1 C2", "a1b2", "A sí, B no", "todas 1", "todas sí", "gimnasio 1",
//     "el pago 1" y, con errores de tecleo, "minoxiden 1".
//   • Lo que no se sabe a cuál va, se pregunta: nunca se descarta.
// Funciones puras (sin base ni red), probadas en pruebas/probar-avisos-respuesta.js.
//
// Un item: { tipo: 'rutina' | 'pago' | 'actividad', nombre, ... } con su clave (ver clave()).

const R = require('./rutinas');

const LETRAS = 'abcdefghij';
const MAX_ITEMS = LETRAS.length;

const clave = it => (it.tipo === 'rutina' ? `rutina:${it.rutina_id}:${it.toma || 1}:${it.fecha}` : `${it.tipo}:${it.id}`);

// Respuestas válidas por tipo: un pago no tiene "más tarde".
const VALIDAS = { rutina: ['1', '2', '3'], pago: ['1', '2'], actividad: ['1', '2'] };
const vale = (it, r) => (VALIDAS[it.tipo] || []).includes(r);

// ─── Palabras ─────────────────────────────────────────────────
const RESPUESTA = {
  '1': '1', uno: '1', si: '1', sii: '1', ok: '1', listo: '1', lista: '1', hecho: '1', hecha: '1', pagado: '1', pague: '1', pagada: '1',
  '2': '2', dos: '2', no: '2', aplazar: '2', aplazo: '2', aplazalo: '2', despues: '2',
  '3': '3', tres: '3', luego: '3'
};
const TODAS = new Set(['todas', 'todos', 'todo', 'ambas', 'ambos']);
const RELLENO = new Set(['y', 'e', 'el', 'la', 'los', 'las', 'lo', 'de', 'del', 'a', 'al', 'por', 'mi', 'mis', 'es', 'son', 'ya', 'gracias', 'porfa', 'favor', 'con', 'para', 'tambien']);
const TIPO_DICHO = { rutina: 'rutina', pago: 'pago', cita: 'actividad', actividad: 'actividad', evento: 'actividad', salida: 'actividad' };
const ORDINAL = { primera: 1, segunda: 2, tercera: 3, cuarta: 4, quinta: 5, sexta: 6 };

// minúsculas sin tildes, letras pegadas a números separadas ("a1b2" → "a 1 b 2", "syspro8" → "syspro 8").
function limpiar(texto) {
  let t = R.norm(String(texto || '')
    .replace(/1️⃣/g, ' 1 ').replace(/2️⃣/g, ' 2 ').replace(/3️⃣/g, ' 3 ')
    .replace(/m[aá]s\s+tarde/gi, ' luego ')
    .replace(/\bno\s+lo\s+(?:hice|ise|hize)\b/gi, ' no ')
    .replace(/\b(?:ya\s+)?lo\s+(?:hice|ise|hize)\b/gi, ' 1 ')
    .replace(/\bya\s+(?:pagu[eé]|est[aá])\b/gi, ' 1 '));
  t = t.replace(/\b(\d) de (\d)\b/g, 'toma$1');
  t = t.replace(/\b(?:las|los) (?:dos|tres|cuatro|cinco|seis)\b/g, 'todas');
  for (let i = 0; i < 3; i++) t = t.replace(/([a-zñ])(\d)/g, '$1 $2').replace(/(\d)([a-zñ])/g, '$1 $2');
  return t.replace(/\btoma (\d)\b/g, 'toma$1').replace(/\s+/g, ' ').trim();
}

// ─── Nombres con errores de tecleo ────────────────────────────
function distancia(a, b) {
  if (Math.abs(a.length - b.length) > 2) return 9;
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return d[a.length][b.length];
}
const ALIAS = { gym: 'gimnasio', gim: 'gimnasio', pasti: 'pastillas' };
const palabras = t => R.norm(t).split(' ').filter(p => p && !RELLENO.has(p) && !/^\d+$/.test(p)).map(p => ALIAS[p] || p);
function parecida(dicha, nombre) {
  if (dicha === nombre || dicha + 's' === nombre || nombre + 's' === dicha) return true;
  if (dicha.length >= 4 && nombre.startsWith(dicha)) return true;
  if (dicha.length < 4) return false;
  return distancia(dicha, nombre) <= (nombre.length >= 7 ? 2 : 1);
}
// Nombre de un item sin "(1 de 2)".
const nombreBase = it => String(it.nombre || '').replace(/\s*\(\d+ de \d+\)\s*$/, '');
// ¿Las palabras dichas nombran este item? Todas deben estar en su nombre.
function nombra(dichas, it) {
  if (!dichas.length) return false;
  const suyas = palabras(nombreBase(it));
  return dichas.every(d => suyas.some(n => parecida(d, n)));
}

// ─── Leer la respuesta ────────────────────────────────────────
/**
 * Lee un mensaje contra los items pendientes (en el orden de sus letras).
 * Devuelve null si el mensaje no es (solo) una respuesta. Si lo es:
 *   { pares: [{ item, r }], seleccion: [item], dudas: [{ items, r }], simple: '1'|'2'|'3'|null }
 *   - simple: el mensaje es solo "1", "sí", "no"…: falta saber a cuál.
 *   - seleccion: nombró items sin decir qué respuesta ("A", "gimnasio", "las dos").
 *   - dudas: un nombre que calza con varios ("minoxidil 1" con dos tomas).
 */
function leerRespuesta(texto, items) {
  const t = limpiar(texto);
  if (!t) return null;
  const tokens = t.split(' ');
  if (tokens.length > 40) return null;
  if (tokens.length === 1 && RESPUESTA[tokens[0]]) return { pares: [], seleccion: [], dudas: [], simple: RESPUESTA[tokens[0]] };

  const letraDe = tok => (tok.length === 1 && LETRAS.indexOf(tok) >= 0 && LETRAS.indexOf(tok) < items.length ? items[LETRAS.indexOf(tok)] : null);
  const pares = [], dudas = [];
  let grupo = [];          // lo nombrado que espera su respuesta
  let pendienteDuda = null; // varios candidatos para un nombre
  let nombrado = false;
  const cerrar = (r) => {
    if (pendienteDuda) { dudas.push({ items: pendienteDuda, r }); pendienteDuda = null; }
    for (const it of grupo) pares.push({ item: it, r });
    grupo = [];
  };

  for (let i = 0; i < tokens.length;) {
    const tok = tokens[i];
    // ¿Respuesta?
    if (RESPUESTA[tok] && (grupo.length || pendienteDuda)) {
      cerrar(RESPUESTA[tok]); i++; continue;
    }
    // ¿Letra? "a" solo es letra si la sigue una respuesta u otra letra ("a y b 1").
    const it = letraDe(tok);
    const siguiente = tokens[i + 1];
    if (it && (siguiente === undefined || RESPUESTA[siguiente] || letraDe(siguiente) || siguiente === 'y')) {
      grupo.push(it); nombrado = true; i++; continue;
    }
    if (TODAS.has(tok)) { grupo.push(...items); nombrado = true; i++; continue; }
    if (TIPO_DICHO[tok] && !RESPUESTA[siguiente] && i + 1 < tokens.length && !TIPO_DICHO[siguiente] && !letraDe(siguiente)) {
      // "pago de la luz": el tipo acompaña al nombre que sigue.
      i++; continue;
    }
    if (TIPO_DICHO[tok]) {
      const deEse = items.filter(x => x.tipo === TIPO_DICHO[tok]);
      if (deEse.length === 1) grupo.push(deEse[0]);
      else if (deEse.length > 1) pendienteDuda = deEse;
      else return null;
      nombrado = true; i++; continue;
    }
    if (RELLENO.has(tok)) { i++; continue; }
    // ¿Nombre? El más largo posible (hasta la próxima respuesta).
    let j = i;
    while (j < tokens.length && !RESPUESTA[tokens[j]] && !TODAS.has(tokens[j])) j++;
    let hallado = false;
    for (let k = j; k > i && !hallado; k--) {
      const trozo = tokens.slice(i, k);
      const ordinal = trozo.map(x => ORDINAL[x] || (/^toma\d$/.test(x) ? Number(x.slice(4)) : null)).find(Boolean) || null;
      const dichas = palabras(trozo.filter(x => !ORDINAL[x] && !/^toma\d$/.test(x)).join(' '));
      // "la segunda" sola: la toma con ese número, si es una sola.
      if (!dichas.length && !ordinal) continue;
      let calzan = dichas.length ? items.filter(x => nombra(dichas, x)) : items;
      if (!calzan.length) continue;
      if (ordinal) calzan = calzan.filter(x => (x.n || x.toma || 1) === ordinal);
      if (!calzan.length) continue;
      if (calzan.length === 1) grupo.push(calzan[0]); else pendienteDuda = calzan;
      nombrado = true; hallado = true; i = k;
    }
    if (!hallado) return null;  // una palabra que no es de aquí: el mensaje es otra cosa
  }
  if (!nombrado) {
    // Solo respuestas, sin a qué: "sí sí", "1 1". Una sola cuenta como simple.
    const rs = [...new Set(tokens.filter(x => RESPUESTA[x]).map(x => RESPUESTA[x]))];
    return rs.length === 1 ? { pares: [], seleccion: [], dudas: [], simple: rs[0] } : null;
  }
  const seleccion = [...grupo];
  if (pendienteDuda && !pares.length && !seleccion.length) {
    return { pares, seleccion: [], dudas: [{ items: pendienteDuda, r: null }], simple: null };
  }
  if (pendienteDuda) dudas.push({ items: pendienteDuda, r: null });
  // Una misma cosa respondida dos veces: vale la última.
  const unicos = new Map();
  for (const p of pares) unicos.set(clave(p.item), p);
  return { pares: [...unicos.values()], seleccion, dudas, simple: null };
}

// ¿El mensaje parece una respuesta a un aviso? (para no dejarla caer en la IA)
function pareceRespuesta(texto, items) {
  const t = limpiar(texto);
  if (!t || t.split(' ').length > 8) return false;
  const tokens = t.split(' ');
  if (tokens.length === 1 && RESPUESTA[tokens[0]]) return true;
  if (/^[a-j] ?[123]\b/.test(t)) return true;
  if (/^(todas|todos|ambas|ambos) /.test(t) && tokens.some(x => RESPUESTA[x])) return true;
  const tieneRespuesta = tokens.some(x => RESPUESTA[x] || /^\d$/.test(x));
  if (!tieneRespuesta) return false;
  const dichas = palabras(tokens.filter(x => !RESPUESTA[x]).join(' '));
  return items.some(it => dichas.some(d => palabras(nombreBase(it)).some(n => parecida(d, n))));
}

// ─── Textos ───────────────────────────────────────────────────
const letra = i => LETRAS[i].toUpperCase();
function lineaItem(it) {
  if (it.tipo === 'pago') return `Pago ${it.nombre}${it.detalle ? ` · ${it.detalle}` : ''}`;
  if (it.tipo === 'actividad') return `${it.nombre}${it.detalle ? ` ${it.detalle}` : ''} (¿aviso de salida?)`;
  return it.nombre;
}
const nombreCorto = it => (it.tipo === 'pago' ? `el pago *${it.nombre}*` : `*${it.nombre}*`);

function leyenda(items) {
  const tipos = new Set(items.map(i => i.tipo));
  const partes = [];
  if (tipos.has('rutina')) partes.push('rutina: 1 hecho, 2 no, 3 más tarde');
  if (tipos.has('pago')) partes.push('pago: 1 pagado, 2 lo aplazo');
  if (tipos.has('actividad')) partes.push('cita: 1 avísame 15 min antes, 2 no hace falta');
  return partes.join(' · ');
}

function ejemploLetras(items) {
  return items.slice(0, 3).map((it, i, l) => `${letra(i)}${i === l.length - 1 && l.length > 1 ? '2' : '1'}`).join(' ');
}

// El mensaje de varios avisos juntos. extra: lo que no se responde con letras (las horas).
// atrasados: avisos que no llegaron a tiempo (se reenvían juntos al reabrirse WhatsApp).
function textoGrupo(items, extra = '', { atrasados = false } = {}) {
  const lista = items.map((it, i) => `${letra(i)}) ${lineaItem(it)}`).join('\n');
  const cuantos = atrasados ? `Tenías ${items.length} avisos pendientes` : `Tienes ${items.length} pendientes`;
  return `📋 ${cuantos}:\n${lista}\n\nResponde: ${ejemploLetras(items)}, o "todas 1".\n(${leyenda(items)})${extra ? `\n\n${extra}` : ''}`;
}

const conO = l => (l.length < 2 ? l.join('') : `${l.slice(0, -1).join(', ')} o ${l[l.length - 1]}`);
// Pregunta "¿Es por…?". respuesta: lo que dijo ("1", "sí"…) o null si tampoco se entendió.
function textoDuda(items, dicho) {
  const opciones = items.map((it, i) => `${letra(i)}) ${it.nombre}${it.tipo === 'pago' ? ' (pago)' : ''}`).join(' · ');
  if (dicho) {
    return `🤔 Tu "${dicho}", ¿es por ${conO(items.map(nombreCorto))}?\nResponde con la letra o el nombre: ${opciones}. También vale "todas".`;
  }
  return `🤔 No supe a qué aviso respondes. Pendientes: ${opciones}.\nResponde con letra y número, por ejemplo: ${ejemploLetras(items)}.`;
}

// Línea de lo marcado.
function lineaHecha(it, r, extra = {}) {
  const n = it.nombre;
  if (it.tipo === 'rutina') {
    if (r === '1') return `✅ ${n} hecho`;
    if (r === '2') return `✖️ ${n}: no lo hiciste`;
    return `👌 ${n}: ${extra.preguntar ? `te pregunto a las ${R.hora12(extra.hora)}` : 'márcala en la app más tarde'}`;
  }
  if (it.tipo === 'pago') return r === '1' ? `✅ Pago ${n} pagado` : `🗓️ Pago ${n}: aplazado`;
  return r === '1' ? `✅ ${n}: te aviso 15 min antes` : `👍 ${n}: sin aviso de salida`;
}
const nombreSigue = it => (it.tipo === 'pago' ? `Pago ${it.nombre}` : it.nombre);
const lineaSigue = items => (items.length === 1
  ? `${nombreSigue(items[0])} sigue pendiente`
  : `${R.enLista(items.map(nombreSigue))} siguen pendientes`);

// "✅ Gimnasio hecho · ✅ Creatina hecho · Pago Luz sigue pendiente"
function textoConfirmacion(hechas, siguen, notas = []) {
  const partes = [...hechas];
  if (siguen.length) partes.push(lineaSigue(siguen));
  return [partes.join(' · '), ...notas].filter(Boolean).join('\n');
}

module.exports = {
  LETRAS, MAX_ITEMS, clave, vale, limpiar, distancia, parecida, leerRespuesta, pareceRespuesta,
  textoGrupo, textoDuda, textoConfirmacion, lineaHecha, lineaItem, letra
};
