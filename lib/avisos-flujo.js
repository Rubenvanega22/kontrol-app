// /lib/avisos-flujo.js — Varios avisos a la vez, contra la base. Lo que se entiende y los
// textos están en lib/avisos-respuesta.js.
//
// Cada aviso que se puede responder (rutina, pago, "¿recordatorio de salida?") se encola en
// whatsapp_alerts con items: [{ tipo, nombre, ... }]. Al enviar:
//   • Si en el mismo envío (o en los 5 minutos anteriores) hay avisos de dos o más, salen en un
//     solo mensaje con letras; grupo guarda las letras y twilio_sid el mensaje.
// Al responder, en este orden:
//   1. Respuesta citada (OriginalRepliedMessageSid): el aviso exacto.
//   2. Una duda abierta ("¿Es por el gimnasio o por la creatina?").
//   3. El último mensaje con letras.
//   4. Red final (antes de la IA): si parece respuesta a un aviso, se aplica o se pregunta.
// Una respuesta que no se sabe a cuál va se guarda en whatsapp_dudas hasta aclararla.

const supabase = require('./supabase');
const { colombiaDateString } = require('./datetime');
const { PREGUNTA_MEDIO } = require('./medio-pago');
const R = require('./rutinas');
const A = require('./avisos-respuesta');

const VENTANA_GRUPO_MS = 5 * 60 * 1000;      // avisos con menos de 5 min se juntan
const VIDA_GRUPO_MS = 18 * 3600 * 1000;      // hasta cuándo un "1" puede ser del mensaje con letras
const VIDA_DUDA_MS = 24 * 3600 * 1000;
const VIEJO_MS = 3600 * 1000;                // más de 1 h en cola = atrasado

const ms = t => (t ? new Date(t).getTime() : 0);
const unicos = items => {
  const vistos = new Map();
  for (const it of items) if (it && !vistos.has(A.clave(it))) vistos.set(A.clave(it), it);
  return [...vistos.values()];
};

// ─── ¿Qué sigue pendiente? ────────────────────────────────────
// respondidos: claves ya contestadas por WhatsApp (una cita no cambia nada al decir "1").
async function pendientes(userId, items, respondidos = new Set()) {
  const lista = unicos(items).filter(it => !respondidos.has(A.clave(it)) && it.tipo !== 'proyecto');
  if (!lista.length) return [];
  const vivos = new Set();

  const rutinas = lista.filter(i => i.tipo === 'rutina');
  if (rutinas.length) {
    const { data, error } = await supabase.from('rutina_dias').select('rutina_id, toma, fecha, estado')
      .eq('user_id', userId).in('rutina_id', [...new Set(rutinas.map(i => i.rutina_id))])
      .in('fecha', [...new Set(rutinas.map(i => i.fecha))]);
    if (error) console.error('[avisos] pendientes rutinas:', error.message);
    for (const f of data || []) {
      if (!f.estado || f.estado === 'luego') vivos.add(A.clave({ tipo: 'rutina', ...f }));
    }
  }
  const pagos = lista.filter(i => i.tipo === 'pago');
  if (pagos.length) {
    const { data, error } = await supabase.from('payments').select('id, status')
      .eq('user_id', userId).in('id', pagos.map(i => i.id));
    if (error) console.error('[avisos] pendientes pagos:', error.message);
    for (const p of data || []) if (p.status !== 'pagado') vivos.add(`pago:${p.id}`);
  }
  const citas = lista.filter(i => i.tipo === 'actividad');
  if (citas.length) {
    const { data, error } = await supabase.from('events').select('id, fecha, hora, notificado_15min')
      .eq('user_id', userId).in('id', citas.map(i => i.id));
    if (error) console.error('[avisos] pendientes citas:', error.message);
    for (const e of data || []) {
      const empieza = e.hora ? R.instante(e.fecha, e.hora) : 0;
      if (!e.notificado_15min && empieza > Date.now()) vivos.add(`actividad:${e.id}`);
    }
  }
  return lista.filter(it => vivos.has(A.clave(it)));
}

// ─── Los avisos enviados ──────────────────────────────────────
const itemsDe = fila => (Array.isArray(fila.grupo) && fila.grupo.length ? fila.grupo : fila.items || []);
const respondidosDe = filas => new Set(filas.flatMap(f => (Array.isArray(f.respondidos) ? f.respondidos : [])));

// Todos los avisos de ese mensaje, tengan items o no (los de antes del 5-dic no tienen).
async function alertasPorSid(sid) {
  if (!sid) return [];
  const { data, error } = await supabase.from('whatsapp_alerts')
    .select('id, tipo, mensaje, items, grupo, respondidos, created_at, ultimo_intento_at').eq('twilio_sid', sid);
  if (error) console.error('[avisos] por sid:', error.message);
  return data || [];
}

// ─── Reconocer un aviso por su texto ──────────────────────────
// Para un aviso sin items (los de antes del 5-dic) o un mensaje citado que no está en la
// base: el texto trae el nombre del pago ("🔔 *Eps ludfy* por…") o de la rutina
// ("⏰ Recuerda: gym", "• Minoxidin (1 de 2)"). dia: el día del aviso (sus rutinas).
const contiene = (t, nombre) => { const n = R.norm(nombre); return n.length >= 2 && ` ${t} `.includes(` ${n} `); };
// R.norm deja solo letras, números, ñ y espacios: no hay nada que escapar.
async function itemsDesdeTexto(userId, texto, dia = colombiaDateString()) {
  const t = R.norm(texto);
  if (!userId || !t) return [];
  const items = [];
  const { data: pagos, error } = await supabase.from('payments').select('id, nombre, status')
    .eq('user_id', userId).order('id', { ascending: false }).limit(500);  // también los pagados: así se sabe que ya no van
  if (error) console.error('[avisos] pagos por texto:', error.message);
  const nombrados = (pagos || []).filter(p => p.nombre && contiene(t, p.nombre));
  // "EPS" y "Eps ludfy" en "eps ludfy": cuenta el nombre más largo.
  for (const p of nombrados) {
    const tapado = nombrados.some(o => o !== p && R.norm(o.nombre).length > R.norm(p.nombre).length && contiene(R.norm(o.nombre), p.nombre));
    if (!tapado) items.push({ tipo: 'pago', id: p.id, nombre: p.nombre });
  }
  const { data: filas, error: e2 } = await supabase.from('rutina_dias')
    .select('rutina_id, toma, fecha, estado, rutinas(nombre, tipo)').eq('user_id', userId).eq('fecha', dia);
  if (e2) console.error('[avisos] rutinas por texto:', e2.message);
  const tomas = R.etiquetar((filas || []).map(f => ({ ...f, nombre: f.rutinas?.nombre || '', tipo: f.rutinas?.tipo || 'rutina' })))
    .filter(f => f.tipo !== 'proyecto' && f.nombre && contiene(t, f.nombre));
  for (const f of tomas) {
    // "minoxidin (1 de 2)" → solo esa toma; sin número, todas las de ese día.
    const dichas = [...t.matchAll(new RegExp(`${R.norm(f.nombre)} (\\d+) de \\d+`, 'g'))].map(m => Number(m[1]));
    if (f.de > 1 && dichas.length && !dichas.includes(f.n)) continue;
    items.push({ tipo: 'rutina', rutina_id: f.rutina_id, toma: f.toma, fecha: f.fecha, n: f.n, nombre: R.etiqueta(f) });
  }
  return items;
}
async function guardarItems(filas, items) {
  for (const f of filas) {
    const { error } = await supabase.from('whatsapp_alerts').update({ items }).eq('id', f.id);
    if (error) console.error('[avisos] guardar items:', error.message);
  }
}

// El último mensaje con letras (o un aviso suelto más nuevo, que lo tapa).
async function ultimoEnviado(phone) {
  const desde = new Date(Date.now() - VIDA_GRUPO_MS).toISOString();
  const { data, error } = await supabase.from('whatsapp_alerts')
    .select('id, items, grupo, respondidos, twilio_sid, ultimo_intento_at')
    .eq('telefono', phone).in('estado', ['aceptado', 'entregado']).gte('ultimo_intento_at', desde)
    .order('ultimo_intento_at', { ascending: false }).limit(20);
  if (error) { console.error('[avisos] último enviado:', error.message); return null; }
  const conItems = (data || []).filter(f => itemsDe(f).length);
  if (!conItems.length) return null;
  const sid = conItems[0].twilio_sid;
  const filas = sid ? conItems.filter(f => f.twilio_sid === sid) : [conItems[0]];
  return { filas, items: itemsDe(filas[0]), enviado: ms(filas[0].ultimo_intento_at) };
}

async function anotarRespondidos(filas, items) {
  const claves = items.map(A.clave);
  for (const f of filas) {
    const todas = [...new Set([...(Array.isArray(f.respondidos) ? f.respondidos : []), ...claves])];
    const { error } = await supabase.from('whatsapp_alerts').update({ respondidos: todas }).eq('id', f.id);
    if (error) console.error('[avisos] anotar respondidos:', error.message);
  }
}

// ─── Aplicar respuestas ───────────────────────────────────────
async function marcarRutina(userId, it, r) {
  const preguntar = r === '3' ? R.proximaPregunta() : null;
  const { data, error } = await supabase.from('rutina_dias').update({
    estado: r === '1' ? 'hecha' : r === '2' ? 'no' : 'luego',
    marcado_at: new Date().toISOString(),
    preguntar_at: preguntar ? preguntar.toISOString() : null
  }).eq('rutina_id', it.rutina_id).eq('toma', it.toma || 1).eq('user_id', userId).eq('fecha', it.fecha).select('rutina_id');
  if (error || !data?.length) { console.error('[avisos] marcar rutina:', error?.message || 'sin fila'); return null; }
  const hora = preguntar ? preguntar.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'America/Bogota' }) : null;
  return { preguntar, hora };
}

async function avanceDeHoy(userId) {
  const { data, error } = await supabase.from('rutina_dias').select('estado, rutinas(tipo)')
    .eq('user_id', userId).eq('fecha', colombiaDateString());
  if (error) return null;
  const filas = data || [];
  return { total: filas.length, hechas: filas.filter(f => f.estado === 'hecha').length };
}

/**
 * Aplica los pares { item, r } y devuelve el texto de confirmación.
 * ctx: { filas (alertas a anotar), contexto (items del mensaje, para decir qué sigue),
 *        estado, deps: { saveState, clearState } }
 */
async function aplicar(userId, phone, pares, ctx) {
  const hechas = [], notas = [], hechos = [];
  const hoy = colombiaDateString();
  let pagados = [], aplazado = null;
  for (const { item: it, r } of pares) {
    if (!A.vale(it, r)) {
      notas.push(it.tipo === 'pago' ? `Para el pago *${it.nombre}* responde 1 (pagado) o 2 (lo aplazo).` : `Para *${it.nombre}* responde 1 o 2.`);
      continue;
    }
    if (it.tipo === 'rutina') {
      const g = await marcarRutina(userId, it, r);
      if (!g) { notas.push(`⚠️ No pude guardar *${it.nombre}*. Márcala en la app.`); continue; }
      hechas.push(A.lineaHecha(it, r, g));
    } else if (it.tipo === 'pago') {
      if (r === '1') {
        const { data, error } = await supabase.from('payments').update({ status: 'pagado', fecha_pago: hoy })
          .eq('id', it.id).eq('user_id', userId).neq('status', 'pagado').select('id');
        if (error) { notas.push(`⚠️ No pude marcar el pago *${it.nombre}*.`); continue; }
        hechas.push(data?.length ? A.lineaHecha(it, '1') : `Pago ${it.nombre} ya estaba pagado`);
        if (data?.length) pagados.push(it);
      } else if (!aplazado) {
        aplazado = it;
        hechas.push(A.lineaHecha(it, '2'));
      } else {
        hechas.push(`Pago ${it.nombre}: cámbiale la fecha en la app`);
      }
    } else {
      if (r === '2') {
        const { error } = await supabase.from('events').update({ notificado_15min: true }).eq('id', it.id).eq('user_id', userId);
        if (error) console.warn('[avisos] cita sin aviso:', error.message);
      }
      if (ctx.estado?.awaiting === 'event_1h_response' && ctx.estado.context?.event_id === it.id) await ctx.deps.clearState(phone);
      hechas.push(A.lineaHecha(it, r));
    }
    hechos.push(it);
  }
  if (ctx.filas?.length && hechos.length) await anotarRespondidos(ctx.filas, hechos);

  const respondidas = new Set(hechos.map(A.clave));
  const siguen = (await pendientes(userId, ctx.contexto || [], respondidas))
    .filter(it => !respondidas.has(A.clave(it)));
  if (hechos.some(i => i.tipo === 'rutina')) {
    const a = await avanceDeHoy(userId);
    if (a?.total) notas.push(a.hechas === a.total ? `¡Día completo! Hoy llevas ${a.hechas} de ${a.total}.` : `Hoy llevas ${a.hechas} de ${a.total}.`);
  }
  if (aplazado) {
    await ctx.deps.saveState(phone, userId, 'payment_date', { payment_id: aplazado.id }, 60);
    notas.push(`¿Para cuándo aplazas *${aplazado.nombre}*? Dime la fecha (ej: "25 de diciembre" o "el viernes").`);
  } else if (pagados.length === 1) {
    if (await ctx.deps.saveState(phone, userId, 'pago_medio', { payment_id: pagados[0].id, nombre: pagados[0].nombre }, 60)) notas.push(PREGUNTA_MEDIO);
  }
  return A.textoConfirmacion(hechas, siguen, notas);
}

// ─── Dudas: la respuesta queda guardada hasta saber a cuál va ─
async function dudaAbierta(phone) {
  const { data, error } = await supabase.from('whatsapp_dudas').select('*')
    .eq('phone', phone).is('resuelta_at', null).gte('created_at', new Date(Date.now() - VIDA_DUDA_MS).toISOString())
    .order('created_at', { ascending: false }).limit(1);
  if (error) { console.error('[avisos] duda abierta:', error.message); return null; }
  return data?.[0] || null;
}
async function cerrarDuda(id) {
  const { error } = await supabase.from('whatsapp_dudas').update({ resuelta_at: new Date().toISOString() }).eq('id', id);
  if (error) console.error('[avisos] cerrar duda:', error.message);
}
// Guarda la duda (o actualiza la abierta) y devuelve { texto, dudaId }.
async function preguntar(userId, phone, texto, respuesta, items, filas, abierta = null) {
  const opciones = items.slice(0, A.MAX_ITEMS);
  const fila = { texto: String(texto).slice(0, 500), respuesta, opciones, alertas: (filas || []).map(f => f.id), recordada: false };
  let id = abierta?.id;
  if (id) {
    const { error } = await supabase.from('whatsapp_dudas').update(fila).eq('id', id);
    if (error) console.error('[avisos] actualizar duda:', error.message);
  } else {
    // Una sola abierta por teléfono: la anterior queda atendida por esta.
    await supabase.from('whatsapp_dudas').update({ resuelta_at: new Date().toISOString() }).eq('phone', phone).is('resuelta_at', null);
    const { data, error } = await supabase.from('whatsapp_dudas').insert({ phone, user_id: userId, ...fila }).select('id').single();
    if (error) console.error('[avisos] guardar duda:', error.message);
    id = data?.id || null;
  }
  const dicho = respuesta ? String(texto).trim().slice(0, 20) : null;
  return { texto: A.textoDuda(opciones, dicho), dudaId: id };
}
async function guardarSidPregunta(dudaId, sid) {
  if (!dudaId || !sid) return;
  const { error } = await supabase.from('whatsapp_dudas').update({ pregunta_sid: sid }).eq('id', dudaId);
  if (error) console.error('[avisos] sid de la duda:', error.message);
}
async function filasPorIds(ids) {
  if (!ids?.length) return [];
  const { data } = await supabase.from('whatsapp_alerts').select('id, respondidos').in('id', ids);
  return data || [];
}

// Atiende lo leído: aplica lo claro y pregunta lo dudoso. null = no había nada que hacer.
async function atender(userId, phone, texto, leido, items, ctx) {
  const pares = leido.pares;
  let duda = null;
  if (leido.dudas.length) duda = { items: leido.dudas[0].items, r: leido.dudas[0].r };
  else if (leido.simple) duda = items.length === 1 ? null : { items, r: leido.simple };
  else if (leido.seleccion.length && !pares.length) duda = { items: leido.seleccion, r: null };
  if (leido.simple && items.length === 1) pares.push({ item: items[0], r: leido.simple });

  const partes = [];
  if (pares.length) partes.push(await aplicar(userId, phone, pares, { ...ctx, contexto: duda ? [] : items }));
  let dudaId = null;
  if (duda) {
    const q = await preguntar(userId, phone, texto, duda.r, duda.items, ctx.filas, ctx.abierta);
    partes.push(q.texto);
    dudaId = q.dudaId;
  } else if (ctx.abierta) {
    await cerrarDuda(ctx.abierta.id);
  }
  return partes.length ? { texto: partes.join('\n\n'), dudaId } : null;
}

// ¿Hay una pregunta de otra conversación más nueva que esto? Entonces su "sí" es de ella.
const CONVERSACION_PROPIA = ['event_1h_response'];
const conversacionNueva = (estado, desde) => !!estado && !CONVERSACION_PROPIA.includes(estado.awaiting) && ms(estado.created_at) > desde;

async function resolverDuda(userId, phone, texto, duda, estado, deps) {
  const filas = await filasPorIds(duda.alertas);
  const items = await pendientes(userId, duda.opciones || [], respondidosDe(filas));
  if (!items.length) { await cerrarDuda(duda.id); return null; }
  const leido = A.leerRespuesta(texto, items);
  if (!leido) return null;
  const ctx = { filas, estado, deps, abierta: duda };
  if (leido.simple) {
    // Una pregunta de otra conversación más nueva se queda con su "sí".
    if (conversacionNueva(estado, ms(duda.created_at))) return null;
    // Con una sola opción se aplica; con varias se vuelve a preguntar.
    return atender(userId, phone, texto, leido, items, ctx);
  }
  if (!leido.pares.length && duda.respuesta) {
    // Eligió sin responder: "A", "gimnasio", "las dos" → la respuesta guardada.
    if (leido.seleccion.length) {
      const pares = leido.seleccion.map(item => ({ item, r: duda.respuesta }));
      return atender(userId, phone, texto, { pares, seleccion: [], dudas: [], simple: null }, items, ctx);
    }
    // "minoxidil" con dos tomas: se pregunta solo entre esas.
    if (leido.dudas.length) {
      const d = leido.dudas[0];
      return atender(userId, phone, duda.texto, { pares: [], seleccion: [], dudas: [{ items: d.items, r: d.r || duda.respuesta }], simple: null }, items, ctx);
    }
  }
  return atender(userId, phone, texto, leido, items, ctx);
}

// ─── Entrada principal ────────────────────────────────────────
/**
 * ¿El mensaje responde avisos? Devuelve { texto, dudaId } o null.
 * deps: { saveState, clearState, anaPregunta() }
 */
async function responderAvisos(userId, phone, texto, estado, citadoSid, deps) {
  // 1. Citó un mensaje: se sabe exactamente a qué responde.
  if (citadoSid) {
    const duda = await dudaAbierta(phone);
    if (duda && duda.pregunta_sid === citadoSid) {
      const r = await resolverDuda(userId, phone, texto, duda, null, deps);
      if (r) return r;
    }
    const filas = await alertasPorSid(citadoSid);
    let todos = filas.length ? itemsDe(filas[0]) : [];
    if (!todos.length) {
      // Sin items, o un mensaje que no está en la base: se reconoce por su texto.
      const texto = filas[0]?.mensaje || (deps.textoCitado ? await deps.textoCitado(citadoSid) : null);
      const dia = filas[0]?.created_at ? colombiaDateString(new Date(filas[0].created_at)) : colombiaDateString();
      todos = texto ? await itemsDesdeTexto(userId, texto, dia) : [];
      if (todos.length && filas.length) await guardarItems(filas, todos);
    }
    if (todos.length) {
      const items = await pendientes(userId, todos, respondidosDe(filas));
      const leido = A.leerRespuesta(texto, items.length ? items : todos);
      if (leido) {
        if (!items.length) {
          return { texto: `Ese aviso ya estaba respondido: ${R.enLista(todos.map(i => i.nombre))}. No cambié nada.`, dudaId: null };
        }
        return atender(userId, phone, texto, leido, items, { filas, estado, deps, abierta: null });
      }
    }
  }
  // 2. Una duda abierta.
  const duda = await dudaAbierta(phone);
  if (duda) {
    const r = await resolverDuda(userId, phone, texto, duda, estado, deps);
    if (r) return r;
  }
  // 3. El último mensaje con letras.
  const ultimo = await ultimoEnviado(phone);
  if (!ultimo || ultimo.items.length < 2) return null;
  const items = await pendientes(userId, ultimo.items, respondidosDe(ultimo.filas));
  if (!items.length) return null;
  const leido = A.leerRespuesta(texto, items);
  if (!leido) return null;
  if (leido.simple) {
    if (conversacionNueva(estado, ultimo.enviado)) return null;
    if (await deps.anaPregunta()) return null;
  }
  return atender(userId, phone, texto, leido, items, { filas: ultimo.filas, estado, deps, abierta: null });
}

// Lo avisado hoy que sigue sin responder (para la red final).
async function pendientesDeHoy(userId, estado) {
  const hoy = colombiaDateString();
  const items = [];
  const { data: filas, error } = await supabase.from('rutina_dias')
    .select('rutina_id, toma, fecha, estado, avisado_at, resumen_at, rutinas(nombre, tipo)')
    .eq('user_id', userId).eq('fecha', hoy);
  if (error) console.error('[avisos] rutinas de hoy:', error.message);
  const etiquetadas = R.etiquetar((filas || []).map(f => ({ ...f, nombre: f.rutinas?.nombre || 'rutina', tipo: f.rutinas?.tipo || 'rutina' })));
  for (const f of etiquetadas) {
    if (f.tipo === 'proyecto' || (f.estado && f.estado !== 'luego') || !(f.avisado_at || f.resumen_at)) continue;
    items.push({ tipo: 'rutina', rutina_id: f.rutina_id, toma: f.toma, fecha: f.fecha, n: f.n, nombre: R.etiqueta(f) });
  }
  const { data: pagos, error: e2 } = await supabase.from('payments').select('id, nombre, status, notificado_fecha')
    .eq('user_id', userId).eq('notificado_fecha', hoy);
  if (e2) console.error('[avisos] pagos de hoy:', e2.message);
  for (const p of pagos || []) if (p.status !== 'pagado') items.push({ tipo: 'pago', id: p.id, nombre: p.nombre });
  if (estado?.awaiting === 'event_1h_response' && estado.context?.event_id) {
    items.push({ tipo: 'actividad', id: estado.context.event_id, nombre: estado.context.titulo || 'tu cita' });
  }
  return items;
}

// 4. Red final: un mensaje que parece respuesta a un aviso nunca cae en la IA sin más.
async function redDeAvisos(userId, phone, texto, estado, deps) {
  const items = await pendientesDeHoy(userId, estado);
  if (!items.length || !A.pareceRespuesta(texto, items)) return null;
  if (await deps.anaPregunta()) return null;
  const leido = A.leerRespuesta(texto, items);
  const ctx = { filas: [], estado, deps, abierta: null };
  if (leido && (leido.pares.length || leido.simple || leido.dudas.length || leido.seleccion.length)) {
    return atender(userId, phone, texto, leido, items, ctx);
  }
  // Se nota que responde, pero no a qué ni qué: se pregunta con la lista.
  const q = await preguntar(userId, phone, texto, null, items, []);
  return q;
}

// Una vez: recuerda la duda abierta al final de otra respuesta.
async function recordarDuda(phone) {
  const duda = await dudaAbierta(phone);
  if (!duda || duda.recordada) return '';
  await supabase.from('whatsapp_dudas').update({ recordada: true }).eq('id', duda.id);
  const opciones = (duda.opciones || []).map((it, i) => `${A.letra(i)}) ${it.nombre}`).join(' · ');
  return duda.respuesta
    ? `\n\n(Sigo con tu "${String(duda.texto).slice(0, 20)}" de antes: ¿es por ${opciones}? Responde con la letra.)`
    : `\n\n(Sigo con tu respuesta de antes: ${opciones}. Responde con letra y número, por ejemplo: A1.)`;
}

// ─── Envío: juntar los avisos que salen a la vez ──────────────
// Atrasados (más de 1 h en cola, p. ej. los que fallaron fuera de la ventana de 24 h y se
// liberan al volver a escribir): nunca uno por uno. Lo que sigue pendiente va en UN mensaje
// "Tenías N avisos pendientes" con letras; lo ya respondido (por WhatsApp o por la
// notificación), las rutinas de otro día y los "en 15 min" vencidos no se reenvían.
const CADUCAN = new Set(['recordatorio_15min', 'recordatorio_1h', 'recordatorio_temprano', 'ventana_recordatorio']);
const DESDE_TEXTO = new Set(['rutina_aviso', 'rutina_resumen', 'pago_recordatorio']);
const solo = (a, items = null) => ({ alertas: [a], texto: null, grupo: null, ...(items ? { items } : {}) });
const descartar = a => ({ alertas: [a], descartar: true });

/**
 * alertas: las reclamadas para enviar. userPorTel: { telefono: userId }.
 * Devuelve [{ alertas, texto|null, grupo|null, items?, descartar? }]:
 *   texto null = el mensaje propio del aviso; items = los reconocidos por su texto (guardarlos);
 *   descartar = ya no sirve, no se manda.
 */
async function armarEnvios(alertas, userPorTel = {}) {
  const envios = [];
  const hoy = colombiaDateString();
  const porTel = new Map();
  for (const a of alertas) {
    if (!porTel.has(a.telefono)) porTel.set(a.telefono, []);
    porTel.get(a.telefono).push(a);
  }
  for (const [tel, lista] of porTel) {
    const userId = userPorTel[tel];
    const nuevas = [], atrasadas = [];
    for (const a of lista) {
      let items = Array.isArray(a.items) ? a.items : [];
      if (Date.now() - ms(a.created_at) < VIEJO_MS) {
        if (items.length) nuevas.push({ a, items }); else envios.push(solo(a));
        continue;
      }
      const dia = colombiaDateString(new Date(ms(a.created_at) || Date.now()));
      if (CADUCAN.has(a.tipo) && !items.some(i => i.tipo === 'actividad')) { envios.push(descartar(a)); continue; }
      if (a.tipo === 'recordatorio_agenda' && dia < hoy) { envios.push(descartar(a)); continue; }
      let propios = false;
      if (!items.length && DESDE_TEXTO.has(a.tipo)) { items = await itemsDesdeTexto(userId, a.mensaje, dia); propios = items.length > 0; }
      if (!items.length) { envios.push(solo(a)); continue; }
      const vivos = userId ? await pendientes(userId, items, respondidosDe([a])) : items;
      const sirven = vivos.filter(it => it.tipo !== 'rutina' || it.fecha >= hoy);
      if (sirven.length) { atrasadas.push({ a, items: sirven, propios }); continue; }
      // Horas de un proyecto de hoy: siguen sirviendo (pendientes no los cuenta).
      if (items.some(i => i.tipo === 'proyecto') && dia === hoy) envios.push(solo(a));
      else envios.push(descartar(a));
    }
    if (!nuevas.length && !atrasadas.length) continue;

    let recientes = [];
    if (userId) {
      const { data, error } = await supabase.from('whatsapp_alerts')
        .select('id, items, grupo, respondidos, ultimo_intento_at')
        .eq('telefono', tel).in('estado', ['aceptado', 'entregado'])
        .gte('ultimo_intento_at', new Date(Date.now() - VENTANA_GRUPO_MS).toISOString());
      if (error) console.error('[avisos] recientes:', error.message);
      const enEste = new Set(lista.map(a => a.id));
      const filas = (data || []).filter(f => itemsDe(f).length && !enEste.has(f.id));
      recientes = filas.length ? await pendientes(userId, filas.flatMap(itemsDe), respondidosDe(filas)) : [];
    }
    const nuevos = unicos(nuevas.flatMap(x => x.items));
    const viejos = unicos(atrasadas.flatMap(x => x.items));
    const letras = unicos([...recientes, ...viejos, ...nuevos.filter(i => i.tipo !== 'proyecto')]).slice(0, A.MAX_ITEMS);
    const fuentes = nuevas.length + atrasadas.length + (recientes.length ? 1 : 0);
    if (letras.length < 2 || (!atrasadas.length && fuentes < 2)) {
      for (const x of nuevas) envios.push(solo(x.a));
      for (const x of atrasadas) envios.push(solo(x.a, x.propios ? x.items : null));
      continue;
    }
    const proyectos = nuevos.filter(i => i.tipo === 'proyecto');
    const extra = proyectos.length
      ? `💼 ¿Cuántas horas trabajaste hoy en ${R.enLista(proyectos.map(p => `*${p.nombre}*`))}? Responde, por ejemplo: ${R.ejemplo(proyectos)}`
      : '';
    envios.push({
      alertas: [...nuevas, ...atrasadas].map(x => x.a),
      texto: A.textoGrupo(letras, extra, { atrasados: atrasadas.length > 0 }),
      grupo: letras
    });
  }
  return envios;
}


module.exports = {
  responderAvisos, redDeAvisos, recordarDuda, guardarSidPregunta, armarEnvios, pendientes, aplicar, itemsDesdeTexto,
  VENTANA_GRUPO_MS
};
