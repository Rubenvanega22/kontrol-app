// /lib/rutinas-flujo.js — Rutina diaria contra la base: la conversación por WhatsApp y los
// avisos del cron. Lo que se entiende y los textos están en lib/rutinas.js.
//
// A quién responde un "1": al último aviso enviado. Si además hay un aviso pendiente de otro
// tipo (un pago de hoy o "¿recordatorio de salida?"), se pregunta cuál.

const supabase = require('./supabase');
const { colombiaDateString } = require('./datetime');
const R = require('./rutinas');

const ESPERA_CUAL = 'rutina_cual';
const ESPERA_HORA = 'rutina_hora';
const ESPERAS = [ESPERA_CUAL, ESPERA_HORA];
const MARGEN_AVISO_MS = 15 * 60 * 1000;   // si el cron se atrasa, el aviso aún sale
const HORA_RESUMEN = '20:00';
const VENTANA_RESUMEN_MS = 60 * 60 * 1000;

// "sí" y "no" son de la factura o el comprobante pendiente; los números, de los avisos.
const DE_SI_O_NO = ['factura_confirmar', 'factura_vencida', 'factura_atendida', 'comprobante_confirmar'];
// Preguntas de una conversación: si son más nuevas que el aviso, la respuesta es para ellas.
const CONVERSACION = ['pago_medio', 'payment_date', 'location_name', 'location_conflict_resolution', 'location_new_name_after_conflict'];

async function guardarEstado(phone, userId, awaiting, context, ttlMin) {
  const ahora = Date.now();
  const { error } = await supabase.from('whatsapp_state').upsert({
    phone, user_id: userId, awaiting, context,
    created_at: new Date(ahora).toISOString(),
    expires_at: new Date(ahora + ttlMin * 60 * 1000).toISOString()
  }, { onConflict: 'phone' });
  if (error) console.warn('[rutinas] guardar estado:', error.message);
  return !error;
}
const borrarEstado = phone => supabase.from('whatsapp_state').delete().eq('phone', phone);
// Deja como estaba la pregunta que se tapó con la nuestra.
async function reponer(phone, userId, previo) {
  if (!previo) return;
  const min = Math.ceil((new Date(previo.expires_at).getTime() - Date.now()) / 60000);
  if (min > 0) await guardarEstado(phone, userId, previo.awaiting, previo.context, min);
}

// Las filas de hoy con el nombre de su rutina, en orden de hora.
async function filasDeHoy(userId) {
  const { data, error } = await supabase.from('rutina_dias')
    .select('rutina_id, estado, avisado_at, resumen_at, rutinas(nombre, hora)')
    .eq('user_id', userId).eq('fecha', colombiaDateString());
  if (error) { console.error('[rutinas] filas de hoy:', error.message); return []; }
  return (data || [])
    .map(f => ({ ...f, nombre: f.rutinas?.nombre || 'rutina', hora: f.rutinas?.hora || '' }))
    .sort((a, b) => a.hora.localeCompare(b.hora) || a.rutina_id - b.rutina_id);
}

async function avance(userId) {
  const filas = await filasDeHoy(userId);
  const { data, error } = await supabase.rpc('rutina_racha', { p_user: userId });
  if (error) console.error('[rutinas] racha:', error.message);
  return { total: filas.length, hechas: filas.filter(f => f.estado === 'hecha').length, racha: Number(data) || 0 };
}

const pendienteAvisada = f => f.avisado_at && (!f.estado || f.estado === 'luego');
const ms = t => (t ? new Date(t).getTime() : 0);
const ultimoEnvio = f => Math.max(ms(f.avisado_at), ms(f.resumen_at));

// Guarda la respuesta de una rutina de hoy. Devuelve { nombre, r, preguntar } o null.
async function guardarRespuesta(userId, fila, r) {
  const preguntar = r === '3' ? R.proximaPregunta() : null;
  const { data, error } = await supabase.from('rutina_dias').update({
    estado: r === '1' ? 'hecha' : r === '2' ? 'no' : 'luego',
    marcado_at: new Date().toISOString(),
    preguntar_at: preguntar ? preguntar.toISOString() : null
  }).eq('rutina_id', fila.rutina_id).eq('user_id', userId).eq('fecha', colombiaDateString()).select('rutina_id');
  if (error || !data?.length) { console.error('[rutinas] marcar:', error?.message || 'sin fila'); return null; }
  return { nombre: fila.nombre, r, preguntar };
}

const NO_GUARDO = '⚠️ No pude guardar tu respuesta. Intenta de nuevo o márcala en la app.';

async function marcarUna(userId, fila, r) {
  const g = await guardarRespuesta(userId, fila, r);
  if (!g) return NO_GUARDO;
  if (r === '3') return R.textoLuego(g.nombre, g.preguntar);
  const texto = R.textoMarca(g.nombre, r, await avance(userId));
  const otras = (await filasDeHoy(userId)).filter(f => f.rutina_id !== fila.rutina_id && pendienteAvisada(f) && !f.estado);
  return otras.length ? `${texto}\nSigue pendiente: ${R.enLista(otras.map(f => f.nombre))}.` : texto;
}

// Respuesta a "¿Es por X o por Y?".
async function responderCual(userId, phone, texto, estado, deps) {
  const { respuesta, opciones = [], previo } = estado.context || {};
  const elegido = R.elegirOpcion(texto, opciones);
  if (!elegido) {
    if (R.respuestaSimple(texto)) return `Dime cuál con su nombre. ${R.preguntaCual(opciones)}`;
    await borrarEstado(phone);
    await reponer(phone, userId, previo);
    return null;
  }
  await borrarEstado(phone);
  const otros = opciones.filter(o => o !== elegido);
  const siguePago = otros.find(o => o.tipo === 'pago');
  if (elegido.tipo === 'rutina') {
    await reponer(phone, userId, previo);
    const fila = (await filasDeHoy(userId)).find(f => f.rutina_id === elegido.id);
    if (!fila) return 'Esa rutina ya no está programada para hoy.';
    const r = await marcarUna(userId, fila, respuesta);
    return siguePago ? `${r}\n\nEl pago *${siguePago.nombre}* sigue pendiente.` : r;
  }
  if (elegido.tipo === 'pago') {
    const factura = previo?.awaiting === 'factura_confirmar' ? previo.context : null;
    return deps.aplicarPago(elegido.id, respuesta === '1', factura);
  }
  // La actividad consume la pregunta de salida; no se repone.
  return deps.aplicarActividad(elegido, respuesta);
}

/**
 * ¿El mensaje responde un aviso de rutina? Devuelve la respuesta o null.
 * deps: { anaPregunta(), pagoDeHoy() → {id, nombre} | null, aplicarPago(id, si, factura),
 *         aplicarActividad(opcion, respuesta) }
 */
async function responderRutina(userId, phone, texto, estado, deps) {
  if (estado?.awaiting === ESPERA_CUAL) {
    const r = await responderCual(userId, phone, texto, estado, deps);
    if (r) return r;
    estado = estado.context?.previo || null;
  }
  const simple = R.respuestaSimple(texto);
  if (!simple && !/(\d|\bs[ií](?![a-zñáéíóú])|\bno\b|\bluego\b|\bm[aá]s tarde\b)/i.test(texto)) return null;
  const filas = await filasDeHoy(userId);
  if (!filas.length) return null;

  if (!simple) {
    const pares = R.parseRespuestas(texto, filas);
    if (!pares) return null;
    const hechas = [];
    for (const { fila, r } of pares) {
      const g = await guardarRespuesta(userId, fila, r);
      if (!g) return NO_GUARDO;
      hechas.push(g);
    }
    return R.textoVarias(hechas, await avance(userId));
  }

  const pendientes = filas.filter(pendienteAvisada);
  if (!pendientes.length) return null;
  const ultimo = Math.max(...pendientes.map(ultimoEnvio));
  if (estado && R.esPalabra(texto) && DE_SI_O_NO.includes(estado.awaiting)) return null;
  if (estado && CONVERSACION.includes(estado.awaiting) && ms(estado.created_at) > ultimo) return null;
  // Las preguntas con estado (arriba) ya se resolvieron; esta es la de Ana en la charla.
  if (!estado && await deps.anaPregunta()) return null;

  // El último mensaje: un aviso (una rutina) o el de las 8 pm (todas las que listó).
  const candidatas = pendientes.filter(f => ultimoEnvio(f) === ultimo);
  const rutina = candidatas[0];

  // "3" y "luego" solo existen en las rutinas.
  if (simple !== '3') {
    const otros = [];
    const pago = await deps.pagoDeHoy();
    if (pago) otros.push({ tipo: 'pago', id: pago.id, nombre: pago.nombre });
    if (estado?.awaiting === 'event_1h_response' && /\d/.test(texto)) {
      otros.push({ tipo: 'actividad', id: estado.context?.event_id, nombre: estado.context?.titulo || 'tu actividad' });
    }
    if (otros.length) {
      const opciones = [...candidatas.map(f => ({ tipo: 'rutina', id: f.rutina_id, nombre: f.nombre })), ...otros];
      const previo = estado ? { awaiting: estado.awaiting, context: estado.context, expires_at: estado.expires_at } : null;
      if (await guardarEstado(phone, userId, ESPERA_CUAL, { respuesta: simple, opciones, previo }, 60)) {
        return R.preguntaCual(opciones);
      }
    }
  }
  if (candidatas.length > 1) {
    const ejemplo = `${candidatas[0].nombre.toLowerCase()} 1, ${candidatas[1].nombre.toLowerCase()} 2`;
    return `Tienes varias pendientes: ${R.enLista(candidatas.map(f => f.nombre))}.\nResponde, por ejemplo: ${ejemplo}`;
  }
  return marcarUna(userId, rutina, simple);
}

// ─── Crear por WhatsApp ───────────────────────────────────────
// previo: la pregunta que estaba pendiente (una factura, por ejemplo) y que no debe perderse.
async function crear(userId, phone, d, previo = null) {
  const { data: existentes, error: e0 } = await supabase.from('rutinas')
    .select('nombre, hora, repeticion, dias, cada').eq('user_id', userId).eq('borrada', false);
  if (e0) { console.error('[rutinas] buscar:', e0.message); return '⚠️ No pude revisar tus rutinas. Intenta de nuevo.'; }
  const repetida = (existentes || []).find(x => R.norm(x.nombre) === R.norm(d.nombre));
  if (repetida) {
    return `Ya tienes la rutina *${repetida.nombre}* a las ${R.hora12(repetida.hora)}, ${R.repeticionTexto(repetida)}. Cámbiala en la app: Agenda → Rutina diaria.`;
  }
  if (!d.hora) {
    const ok = await guardarEstado(phone, userId, ESPERA_HORA, { ...d, previo }, 30);
    return ok ? `¿A qué hora es la rutina *${d.nombre}*? Por ejemplo: "a las 8" o "6:30 pm".` : '⚠️ No pude guardarla. Intenta de nuevo.';
  }
  const hoy = colombiaDateString();
  const regla = {
    nombre: d.nombre, icono: d.icono, hora: d.hora, hora_aviso: d.aviso || d.hora,
    repeticion: d.repeticion, dias: d.repeticion === 'dias' ? d.dias : [], cada: d.cada,
    fecha_inicio: d.inicio && d.inicio >= hoy ? d.inicio : hoy
  };
  // Sin fecha dicha, una rutina no empieza con el día de hoy ya vencido.
  if (!d.inicio) regla.fecha_inicio = R.primerAviso(regla) || hoy;
  const { error } = await supabase.from('rutinas').insert({ user_id: userId, ...regla });
  if (error) { console.error('[rutinas] crear:', error.message); return '⚠️ No pude guardar la rutina. Intenta de nuevo.'; }
  return R.textoCreada(regla, !d.inicio);
}

const SIN_NOMBRE = 'Dime el nombre y la hora, por ejemplo: "agrégame la rutina tomar pastillas a las 8 todos los días".';

// "agrégame la rutina…" o la hora que faltaba. null = el mensaje no es de esto.
async function crearRutina(userId, phone, texto, estado) {
  const pedido = R.detectarRutina(texto);
  const esperaHora = estado?.awaiting === ESPERA_HORA;
  const previo = esperaHora ? estado.context?.previo || null
    : estado?.expires_at ? { awaiting: estado.awaiting, context: estado.context, expires_at: estado.expires_at } : null;
  if (pedido) {
    if (!pedido.nombre) return SIN_NOMBRE;
    if (esperaHora) { await borrarEstado(phone); await reponer(phone, userId, previo); }
    return crear(userId, phone, pedido, previo);
  }
  if (!esperaHora) return null;
  const { previo: _, ...d } = estado.context || {};
  await borrarEstado(phone);
  await reponer(phone, userId, previo);
  if (/^\s*(no|cancela|cancelar|d[eé]jalo|ol[vb][ií]dalo)\s*[.!]*$/i.test(texto)) return '👍 Listo, no la guardé.';
  const hora = R.horaSuelta(texto, d.nombre);
  return hora ? crear(userId, phone, { ...d, hora }, previo) : null;
}

// ─── Cron (cada minuto) ───────────────────────────────────────
async function leerTodo(consulta) {
  const todo = [];
  for (let desde = 0; ; desde += 1000) {
    const { data, error } = await consulta().range(desde, desde + 999);
    if (error) throw new Error(error.message);
    todo.push(...(data || []));
    if ((data || []).length < 1000) return todo;
  }
}

async function encolar(tipo, telefono, mensaje) {
  const { error } = await supabase.from('whatsapp_alerts').insert({ tipo, mensaje, telefono, enviado: false });
  if (error) console.error('[rutinas] encolar:', error.message);
  return !error;
}

// Avisos a su hora, la segunda pregunta de "luego" y el mensaje de las 8 pm.
async function avisosDeRutinas(ahora = new Date()) {
  const hoy = colombiaDateString(ahora);
  const nowMs = ahora.getTime();
  const { error: e0 } = await supabase.rpc('rutinas_preparar_hoy');
  if (e0) console.error('[rutinas] preparar hoy:', e0.message);

  let filas;
  try {
    filas = await leerTodo(() => supabase.from('rutina_dias')
      .select('rutina_id, user_id, estado, avisado_hora, preguntar_at, resumen_at, rutinas(nombre, hora, hora_aviso, aviso_desde)')
      .eq('fecha', hoy).order('rutina_id'));
  } catch (e) {
    console.error('[rutinas] consulta:', e.message);
    return { error: e.message };
  }
  filas = filas.filter(f => f.rutinas);

  const hhmm = t => String(t || '').slice(0, 5);
  const toca = f => {
    if (f.estado === 'luego') return !!f.preguntar_at && new Date(f.preguntar_at).getTime() <= nowMs;
    if (f.estado || hhmm(f.avisado_hora) === hhmm(f.rutinas.hora_aviso)) return false;
    const t = R.instante(hoy, f.rutinas.hora_aviso);
    // Ni antes de hora, ni muy tarde, ni una hora que ya había pasado al crearla o cambiarla.
    return t <= nowMs && nowMs - t <= MARGEN_AVISO_MS &&
      t >= Math.floor(new Date(f.rutinas.aviso_desde).getTime() / 60000) * 60000;
  };
  const avisos = filas.filter(toca).sort((a, b) => hhmm(a.rutinas.hora_aviso).localeCompare(hhmm(b.rutinas.hora_aviso)));

  const t20 = R.instante(hoy, HORA_RESUMEN);
  const yaResumidos = new Set(filas.filter(f => f.resumen_at).map(f => f.user_id));
  const delResumen = nowMs >= t20 && nowMs - t20 < VENTANA_RESUMEN_MS
    ? filas.filter(f => (!f.estado || f.estado === 'luego') && !yaResumidos.has(f.user_id) && hhmm(f.rutinas.hora_aviso) < HORA_RESUMEN)
    : [];
  if (!avisos.length && !delResumen.length) return { alertas: 0, hoy };

  const ids = [...new Set([...avisos, ...delResumen].map(f => f.user_id))];
  const { data: perfiles, error: e1 } = await supabase.from('profiles').select('id, telefono').in('id', ids);
  if (e1) { console.error('[rutinas] perfiles:', e1.message); return { error: e1.message }; }
  const tels = {};
  for (const p of perfiles || []) if (p.telefono) tels[p.id] = p.telefono;

  let alertas = 0;
  // El de las 8 pm va primero: un aviso de este mismo minuto debe quedar como el último.
  const porUsuario = {};
  for (const f of delResumen) if (tels[f.user_id]) (porUsuario[f.user_id] = porUsuario[f.user_id] || []).push(f);
  for (const [userId, lista] of Object.entries(porUsuario)) {
    const { data: ok, error } = await supabase.from('rutina_dias').update({ resumen_at: new Date().toISOString() })
      .eq('user_id', userId).eq('fecha', hoy).is('resumen_at', null)
      .in('rutina_id', lista.map(f => f.rutina_id)).select('rutina_id');
    if (error) { console.error('[rutinas] reclamar resumen:', error.message); continue; }
    const mias = lista.filter(f => (ok || []).some(o => o.rutina_id === f.rutina_id))
      .sort((a, b) => hhmm(a.rutinas.hora).localeCompare(hhmm(b.rutinas.hora)));
    if (!mias.length) continue;
    if (await encolar('rutina_resumen', tels[userId], R.textoResumen(mias.map(f => f.rutinas.nombre)))) alertas++;
    else await supabase.from('rutina_dias').update({ resumen_at: null }).eq('user_id', userId).eq('fecha', hoy);
  }

  // Uno por uno y en orden: la hora de cada envío decide a cuál responde un "1".
  for (const f of avisos) {
    if (!tels[f.user_id]) continue;
    const esLuego = f.estado === 'luego';
    const patch = { avisado_hora: f.rutinas.hora_aviso, avisado_at: new Date().toISOString(), preguntar_at: null };
    // Reclamo atómico: dos ticks a la vez no envían el mismo aviso.
    let q = supabase.from('rutina_dias').update(patch).eq('rutina_id', f.rutina_id).eq('fecha', hoy);
    q = esLuego
      ? q.eq('estado', 'luego').eq('preguntar_at', f.preguntar_at)
      : (f.avisado_hora ? q.is('estado', null).eq('avisado_hora', f.avisado_hora) : q.is('estado', null).is('avisado_hora', null));
    const { data: ok, error } = await q.select('rutina_id');
    if (error) { console.error('[rutinas] reclamar:', error.message); continue; }
    if (!ok?.length) continue;
    if (await encolar('rutina_aviso', tels[f.user_id], R.textoAviso(f.rutinas.nombre))) alertas++;
    else await supabase.from('rutina_dias').update({ avisado_hora: f.avisado_hora, preguntar_at: f.preguntar_at })
      .eq('rutina_id', f.rutina_id).eq('fecha', hoy);
  }
  return { alertas, avisos: avisos.length, resumen: Object.keys(porUsuario).length, hoy };
}

module.exports = { responderRutina, crearRutina, avisosDeRutinas, ESPERAS, ESPERA_CUAL, ESPERA_HORA };
