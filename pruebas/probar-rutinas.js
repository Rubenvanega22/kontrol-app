// Pruebas de Rutina diaria — se ejecuta con: npm run probar-rutinas
//
// NO llama a Twilio ni a la base: Supabase va simulado en memoria y la hora está fija
// (jue 26-nov-2026, 10:15 a. m. Colombia, salvo donde se cambia).
//   1. Crear por WhatsApp: frases, horas, repetición, aviso y primer día.
//   2. Respuestas: 1/sí, 2/no, 3/luego, varias a la vez y lo que NO es una respuesta.
//   3. Avisos del cron: hora exacta, sin repetidos, "luego" y las 8 pm.
//   4. La conversación: a cuál responde un "1" y cuándo pregunta cuál.

const assert = require('assert');
const path = require('path');

// ─── Hora fija ────────────────────────────────────────────────
const RealDate = Date;
let reloj = new RealDate('2026-11-26T10:15:00-05:00').getTime();
global.Date = class extends RealDate {
  constructor(...a) { super(...(a.length ? a : [reloj])); }
  static now() { return reloj; }
};
const alas = (hora, dia = '2026-11-26') => { reloj = new RealDate(`${dia}T${hora}:00-05:00`).getTime(); };

// ─── Supabase simulado en memoria ─────────────────────────────
const tablas = {};
const vaciar = () => Object.assign(tablas, { rutinas: [], rutina_dias: [], profiles: [], whatsapp_alerts: [], whatsapp_state: [] });
vaciar();
let siguienteId = 1;
const juntar = (tabla, f) => (tabla === 'rutina_dias' ? { ...f, rutinas: tablas.rutinas.find(r => r.id === f.rutina_id) } : { ...f });
function consulta(tabla) {
  const filtros = [];
  let op = 'select', datos = null, conflicto = null;
  const filas = () => tablas[tabla].filter(f => filtros.every(fn => fn(f)));
  const ejecutar = () => {
    if (op === 'insert') {
      tablas[tabla].push(...[].concat(datos).map(d => ({ id: siguienteId++, borrada: false, ...d })));
      return { data: null, error: null };
    }
    if (op === 'upsert') {
      const i = tablas[tabla].findIndex(f => f[conflicto] === datos[conflicto]);
      if (i >= 0) tablas[tabla][i] = { ...tablas[tabla][i], ...datos }; else tablas[tabla].push({ ...datos });
      return { data: null, error: null };
    }
    if (op === 'update') {
      const af = filas();
      af.forEach(f => {
        Object.assign(f, datos);
        if (tabla === 'rutina_dias' && tablas.rutinas.find(r => r.id === f.rutina_id)?.tipo === 'proyecto') {
          f.estado = f.trabajadas === null || f.trabajadas === undefined ? null : f.trabajadas > 0 ? 'hecha' : 'no';
        }
      });
      return { data: af, error: null };
    }
    if (op === 'delete') { const af = filas(); tablas[tabla] = tablas[tabla].filter(f => !af.includes(f)); return { data: af, error: null }; }
    return { data: filas().map(f => juntar(tabla, f)), error: null };
  };
  const q = {
    select() { return q; },
    insert(d) { op = 'insert'; datos = d; return q; },
    upsert(d, o) { op = 'upsert'; datos = d; conflicto = o.onConflict; return q; },
    update(d) { op = 'update'; datos = d; return q; },
    delete() { op = 'delete'; return q; },
    eq(c, v) { filtros.push(f => f[c] === v); return q; },
    is(c, v) { filtros.push(f => (f[c] ?? null) === v); return q; },
    in(c, v) { filtros.push(f => v.includes(f[c])); return q; },
    lt(c, v) { filtros.push(f => String(f[c]) < v); return q; },
    lte(c, v) { filtros.push(f => String(f[c]).slice(0, String(v).length) <= v); return q; },
    gte(c, v) { filtros.push(f => String(f[c]) >= v); return q; },
    or(cond) {
      assert.strictEqual(cond, 'estado.is.null,estado.eq.luego');
      filtros.push(f => !f.estado || f.estado === 'luego'); return q;
    },
    order() { return q; },
    range() { return q; },
    then(ok, mal) { return Promise.resolve(ejecutar()).then(ok, mal); }
  };
  return q;
}
let racha = 5;
const supabase = {
  from: consulta,
  rpc: async (nombre) => ({ data: nombre === 'rutina_racha' ? racha : 0, error: null })
};
const rutaSupabase = require.resolve(path.join(__dirname, '..', 'lib', 'supabase'));
require.cache[rutaSupabase] = { id: rutaSupabase, filename: rutaSupabase, loaded: true, exports: supabase };

const R = require('../lib/rutinas');
const F = require('../lib/rutinas-flujo');

let pasadas = 0;
const prueba = async (nombre, fn) => {
  try { await fn(); pasadas++; console.log('  ✓', nombre); }
  catch (e) { console.error('  ✗', nombre, '\n', e.message); process.exitCode = 1; }
};

const U = 'u1', TEL = '+573000000000';
function sembrar(rutinas, dia = '2026-11-26') {
  vaciar();
  tablas.profiles.push({ id: U, telefono: TEL });
  for (const r of rutinas) {
    const id = siguienteId++;
    const horas = r.horas || [r.hora];
    tablas.rutinas.push({
      id, user_id: U, nombre: r.nombre, hora: horas[0], hora_aviso: r.aviso || horas[0],
      aviso_desde: r.desde || '2026-11-01T00:00:00-05:00', borrada: false
    });
    horas.forEach((hora, i) => tablas.rutina_dias.push({
      rutina_id: id, user_id: U, fecha: dia, toma: i + 1, hora, hora_aviso: r.horas ? hora : r.aviso || hora,
      estado: null, avisado_hora: null, avisado_at: null, preguntar_at: null, resumen_at: null, ...(r.fila || {})
    }));
  }
}
const fila = nombre => tablas.rutina_dias.find(f => f.rutina_id === tablas.rutinas.find(r => r.nombre === nombre).id);
const mensajes = () => tablas.whatsapp_alerts.map(a => a.mensaje);

let pagoHoy = null, anaPregunto = false;
const llamadas = [];
const deps = {
  anaPregunta: async () => anaPregunto,
  pagoDeHoy: async () => pagoHoy,
  aplicarPago: async (id, si) => { llamadas.push(['pago', id, si]); return 'PAGO'; },
  aplicarActividad: async (o, r) => { llamadas.push(['actividad', o.id, r]); return 'ACTIVIDAD'; }
};
const estado = () => tablas.whatsapp_state[0] || null;
const responder = texto => F.responderRutina(U, TEL, texto, estado(), deps);

(async () => {
  console.log('\n1. Crear por WhatsApp');
  const casos = [
    ['agrégame la rutina tomar pastillas a las 8 todos los días', { nombre: 'Tomar pastillas', hora: '08:00', repeticion: 'diaria' }],
    ['agrégame la rutina gimnasio a las 6, avísame a las 5:30, de lunes a viernes', { nombre: 'Gimnasio', hora: '06:00', aviso: '05:30', repeticion: 'lv' }],
    ['Agrégame a la rutina tomar agua a las 3 todos los días.', { nombre: 'Tomar agua', hora: '15:00' }],
    ['crea una rutina de leer 20 minutos a las 9 de la noche cada dos días desde mañana', { nombre: 'Leer 20 minutos', hora: '21:00', repeticion: 'cada', cada: 2, inicio: '2026-11-27' }],
    ['programa mi rutina: regar las matas los lunes y viernes a las cinco de la tarde', { nombre: 'Regar las matas', hora: '17:00', repeticion: 'dias', dias: [1, 5] }],
    ['agrega meditar a mis rutinas a las 6 y media am, avísame 15 minutos antes', { nombre: 'Meditar', hora: '06:30', aviso: '06:15' }],
    ['nueva rutina pasear al perro a las 7 pm fines de semana', { nombre: 'Pasear al perro', hora: '19:00', dias: [0, 6] }],
    ['agrégame una rutina para acostarme a las 10 todas las noches', { nombre: 'Acostarme', hora: '22:00' }],
    ['quiero la rutina estudiar inglés a las 7 pm día de por medio', { nombre: 'Estudiar inglés', repeticion: 'cada', cada: 2 }],
    ['agrégame la rutina tomar la pastilla a las 12 del día', { nombre: 'Tomar la pastilla', hora: '12:00' }],
    ['rutina: sacar la basura a la 1 pm martes, jueves y sábado', { nombre: 'Sacar la basura', hora: '13:00', dias: [2, 4, 6] }],
    ['ponme la rutina de caminar a las 6 de la mañana de lunes a sábado empezando el lunes', { nombre: 'Caminar', dias: [1, 2, 3, 4, 5, 6], inicio: '2026-11-30' }]
  ];
  for (const [frase, esperado] of casos) {
    await prueba(frase, () => {
      const d = R.detectarRutina(frase);
      assert.ok(d, 'no la reconoció');
      for (const [k, v] of Object.entries(esperado)) assert.deepStrictEqual(d[k], v, `${k}: ${JSON.stringify(d[k])}`);
    });
  }
  await prueba('frases que no crean una rutina', () => {
    for (const f of ['agéndame un control de rutina mañana a las 3', 'cuál es mi rutina', 'agrégame una cita a las 3',
      'gimnasio 1', 'ya hice mi rutina']) assert.strictEqual(R.detectarRutina(f), null, f);
  });
  await prueba('con la hora ya pasada, empieza mañana y lo dice', async () => {
    vaciar(); alas('10:15');
    const r = await F.crearRutina(U, TEL, 'agrégame la rutina tomar pastillas a las 8 todos los días', null);
    assert.strictEqual(tablas.rutinas[0].fecha_inicio, '2026-11-27');
    assert.strictEqual(tablas.rutinas[0].hora_aviso, '08:00');
    assert.ok(/A las 8:00 a\. m\., todos los días\./.test(r), r);
    assert.ok(/mañana porque la hora de hoy ya pasó/.test(r), r);
  });
  await prueba('si la hora no ha pasado, empieza hoy', async () => {
    vaciar(); alas('07:00');
    const r = await F.crearRutina(U, TEL, 'agrégame la rutina tomar pastillas a las 8 todos los días', null);
    assert.strictEqual(tablas.rutinas[0].fecha_inicio, '2026-11-26');
    assert.ok(/llega hoy\./.test(r), r);
  });
  await prueba('sin hora la pregunta, y la siguiente respuesta la crea', async () => {
    vaciar(); alas('10:15');
    const p = await F.crearRutina(U, TEL, 'agrégame la rutina gimnasio', null);
    assert.ok(/A qué hora/.test(p), p);
    await F.crearRutina(U, TEL, '6 pm', estado());
    assert.strictEqual(tablas.rutinas[0].hora, '18:00');
    assert.strictEqual(estado(), null);
  });
  await prueba('preguntar la hora no pierde una factura pendiente', async () => {
    vaciar();
    tablas.whatsapp_state.push({ phone: TEL, awaiting: 'factura_confirmar', context: { nombre: 'Gas' },
      created_at: new Date().toISOString(), expires_at: new Date(reloj + 3600e3).toISOString() });
    await F.crearRutina(U, TEL, 'agrégame la rutina gimnasio', estado());
    assert.strictEqual(estado().awaiting, 'rutina_hora');
    await F.crearRutina(U, TEL, '6 pm', estado());
    assert.strictEqual(tablas.rutinas.length, 1);
    assert.strictEqual(estado().awaiting, 'factura_confirmar');
  });
  await prueba('no repite una rutina con el mismo nombre', async () => {
    vaciar();
    await F.crearRutina(U, TEL, 'agrégame la rutina gimnasio a las 6 pm', null);
    const r = await F.crearRutina(U, TEL, 'agrégame la rutina Gimnasio a las 7 pm', null);
    assert.ok(/Ya tienes/.test(r), r);
    assert.strictEqual(tablas.rutinas.length, 1);
  });

  console.log('\n2. Respuestas');
  await prueba('1/sí, 2/no, 3/luego', () => {
    for (const [t, r] of [['1', '1'], ['Sí.', '1'], ['si', '1'], ['1️⃣', '1'], ['2', '2'], ['No', '2'], ['3', '3'], ['luego', '3'], ['Más tarde', '3']]) {
      assert.strictEqual(R.respuestaSimple(t), r, t);
    }
    for (const t of ['2 pm', 'sí, con tarjeta', 'listo', 'no me acuerdes', '1 nequi']) assert.strictEqual(R.respuestaSimple(t), null, t);
  });
  const nombres = [{ nombre: 'Gimnasio' }, { nombre: 'Tomar pastillas' }, { nombre: 'Estudiar 2 horas' }];
  await prueba('varias a la vez', () => {
    const lee = t => R.parseRespuestas(t, nombres)?.map(x => `${x.fila.nombre}=${x.r}`).join(' ') || null;
    assert.strictEqual(lee('gimnasio 1, pastillas 2'), 'Gimnasio=1 Tomar pastillas=2');
    assert.strictEqual(lee('Gimnasio sí y las pastillas no'), 'Gimnasio=1 Tomar pastillas=2');
    assert.strictEqual(lee('gym 1 pastillas más tarde'), 'Gimnasio=1 Tomar pastillas=3');
    assert.strictEqual(lee('estudiar 2 horas 1'), 'Estudiar 2 horas=1');
    for (const t of ['agéndame cita 2', 'gimnasio 1, arroz 2', 'compra 2 pastillas', 'no gimnasio hoy']) assert.strictEqual(lee(t), null, t);
  });

  console.log('\n3. Avisos del cron');
  await prueba('sale a su hora, con el texto pedido, y una sola vez', async () => {
    sembrar([{ nombre: 'Tomar pastillas', hora: '08:00' }, { nombre: 'Gimnasio', hora: '06:00', aviso: '05:30' }]);
    alas('05:29'); await F.avisosDeRutinas();
    assert.strictEqual(mensajes().length, 0);
    alas('05:30'); await F.avisosDeRutinas(); await F.avisosDeRutinas();
    assert.deepStrictEqual(mensajes(), ['⏰ Recuerda: gimnasio. Responde 1 cuando lo hagas, 2 si no lo hiciste, 3 si lo harás más tarde']);
    alas('08:00'); await F.avisosDeRutinas();
    assert.strictEqual(mensajes().length, 2);
  });
  await prueba('no manda tarde ni una hora que ya había pasado al crearla', async () => {
    sembrar([{ nombre: 'Gimnasio', hora: '06:00' }, { nombre: 'Leer', hora: '10:10', desde: '2026-11-26T10:12:00-05:00' }]);
    alas('10:15'); await F.avisosDeRutinas();
    assert.strictEqual(mensajes().length, 0);
  });
  await prueba('"3" vuelve a preguntar una hora después', async () => {
    sembrar([{ nombre: 'Gimnasio', hora: '06:00' }]);
    pagoHoy = null;
    alas('06:00'); await F.avisosDeRutinas();
    alas('06:05');
    const r = await responder('3');
    assert.strictEqual(r, '👌 Te vuelvo a preguntar por *Gimnasio* a las 7:05 a. m.');
    alas('07:04'); await F.avisosDeRutinas();
    assert.strictEqual(mensajes().length, 1);
    alas('07:05'); await F.avisosDeRutinas(); await F.avisosDeRutinas();
    assert.strictEqual(mensajes().length, 2);
    assert.strictEqual(fila('Gimnasio').estado, 'luego');
  });
  await prueba('a las 8 pm un solo mensaje con lo pendiente; lo de más tarde no entra', async () => {
    sembrar([
      { nombre: 'Gimnasio', hora: '06:00', fila: { avisado_hora: '06:00', avisado_at: '2026-11-26T11:00:00Z' } },
      { nombre: 'Tomar pastillas', hora: '08:00', fila: { avisado_hora: '08:00', avisado_at: '2026-11-26T13:00:00Z' } },
      { nombre: 'Agua', hora: '09:00', fila: { avisado_hora: '09:00', estado: 'hecha' } },
      { nombre: 'Leer', hora: '21:00' }
    ]);
    alas('20:00'); await F.avisosDeRutinas(); await F.avisosDeRutinas();
    assert.deepStrictEqual(mensajes(), ['🌙 Te falta marcar hoy:\n• Gimnasio\n• Tomar pastillas\n\nResponde de una vez, por ejemplo: gimnasio 1, tomar pastillas 2']);
    pagoHoy = null;
    alas('20:10');
    const ambiguo = await responder('1');
    assert.ok(/Tienes varias pendientes: Gimnasio y Tomar pastillas/.test(ambiguo), ambiguo);
    const r = await responder('gimnasio 1, pastillas 2');
    assert.strictEqual(r, '✅ Gimnasio: hecho\n✖️ Tomar pastillas: no lo hiciste\nHoy llevas 2 de 4.');
  });

  console.log('\n4. La conversación');
  const dosAvisadas = async () => {
    sembrar([{ nombre: 'Gimnasio', hora: '06:00' }, { nombre: 'Tomar pastillas', hora: '08:00' }]);
    pagoHoy = null; anaPregunto = false; llamadas.length = 0;
    alas('06:00'); await F.avisosDeRutinas();
    alas('08:00'); await F.avisosDeRutinas();
    alas('08:04');
  };
  await prueba('el "1" responde al último aviso y dice avance, racha y lo pendiente', async () => {
    await dosAvisadas();
    assert.strictEqual(await responder('1'), '✅ ¡Listo! *Tomar pastillas* hecho.\nHoy llevas 1 de 2.\n🔥 Racha: 5 días seguidos.\nSigue pendiente: Gimnasio.');
    racha = 6;
    assert.strictEqual(await responder('sí'), '✅ ¡Día completo! Hoy llevas 2 de 2.\n🔥 Racha: 6 días seguidos.');
    racha = 5;
    assert.strictEqual(await responder('1'), null, 'sin pendientes, el mensaje sigue su camino');
  });
  await prueba('"2" queda como no hecho', async () => {
    await dosAvisadas();
    const r = await responder('no');
    assert.ok(r.startsWith('Anotado: hoy no hiciste *Tomar pastillas*.\nHoy llevas 0 de 2.'), r);
    assert.strictEqual(fila('Tomar pastillas').estado, 'no');
  });
  await prueba('con un pago de hoy pregunta cuál, y "gimnasio" aplica el número', async () => {
    sembrar([{ nombre: 'Gimnasio', hora: '05:30' }]);
    alas('05:30'); await F.avisosDeRutinas();
    pagoHoy = { id: 9, nombre: 'Recibo de la luz' }; llamadas.length = 0; alas('08:06');
    assert.strictEqual(await responder('1'), '¿Es por la rutina *Gimnasio* o por el pago *Recibo de la luz*?');
    assert.strictEqual(fila('Gimnasio').estado, null);
    const r = await responder('el gimnasio');
    assert.ok(r.startsWith('✅ ¡Día completo!'), r);
    assert.ok(r.endsWith('El pago *Recibo de la luz* sigue pendiente.'), r);
    assert.strictEqual(estado(), null);
  });
  await prueba('al elegir el pago, el pago recibe el número y la rutina sigue pendiente', async () => {
    sembrar([{ nombre: 'Gimnasio', hora: '05:30' }]);
    alas('05:30'); await F.avisosDeRutinas();
    pagoHoy = { id: 9, nombre: 'Recibo de la luz' }; llamadas.length = 0;
    await responder('2');
    assert.strictEqual(await responder('la luz'), 'PAGO');
    assert.deepStrictEqual(llamadas, [['pago', 9, false]]);
    assert.strictEqual(fila('Gimnasio').estado, null);
  });
  await prueba('"3" no pregunta: solo las rutinas tienen "más tarde"', async () => {
    await dosAvisadas(); pagoHoy = { id: 9, nombre: 'Luz' };
    assert.ok((await responder('3')).startsWith('👌'));
  });
  await prueba('con "¿recordatorio de salida?" pendiente pregunta cuál y la repone', async () => {
    await dosAvisadas();
    tablas.whatsapp_state.push({ phone: TEL, awaiting: 'event_1h_response', context: { event_id: 4, titulo: 'Odontólogo' },
      created_at: new Date().toISOString(), expires_at: new Date(reloj + 3600e3).toISOString() });
    assert.strictEqual(await responder('1'), '¿Es por la rutina *Tomar pastillas* o por la actividad *Odontólogo*?');
    await responder('pastillas');
    assert.strictEqual(estado().awaiting, 'event_1h_response');
  });
  await prueba('"sí" de una factura pendiente no marca la rutina; "1" sí', async () => {
    await dosAvisadas();
    tablas.whatsapp_state.push({ phone: TEL, awaiting: 'factura_confirmar', context: {}, created_at: new Date().toISOString(), expires_at: new Date(reloj + 3600e3).toISOString() });
    assert.strictEqual(await responder('sí'), null);
    assert.ok((await responder('1')).startsWith('✅'));
    assert.strictEqual(estado().awaiting, 'factura_confirmar');
  });
  await prueba('una pregunta más nueva que el aviso conserva su respuesta', async () => {
    await dosAvisadas();
    tablas.whatsapp_state.push({ phone: TEL, awaiting: 'location_conflict_resolution', context: {}, created_at: new Date().toISOString(), expires_at: new Date(reloj + 300e3).toISOString() });
    assert.strictEqual(await responder('1'), null);
  });
  await prueba('si Ana acaba de preguntar, responde Ana', async () => {
    await dosAvisadas(); anaPregunto = true;
    assert.strictEqual(await responder('sí'), null);
    anaPregunto = false;
  });
  await prueba('un mensaje cualquiera no lo toma', async () => {
    await dosAvisadas();
    for (const t of ['agéndame odontólogo el 2', 'cuánto gasté hoy', 'no me acuerdo de la cita', 'listo']) {
      assert.strictEqual(await responder(t), null, t);
    }
  });

  console.log('\n5. Varias veces al día');
  const frases = [
    ['agrégame la rutina minoxidil a las 8 am y 8 pm todos los días', 'Minoxidil', ['08:00', '20:00']],
    ['agrégame la rutina minoxidil cada 8 horas desde las 6 am', 'Minoxidil', ['06:00', '14:00', '22:00']],
    ['agrégame la rutina minoxidil a las 8 y 8 pm', 'Minoxidil', ['08:00', '20:00']],
    ['agrégame la rutina agua a las 8, 2 y 10 todos los días', 'Agua', ['08:00', '14:00', '22:00']],
    ['agrégame la rutina agua a las 6 am, a las 2 pm y a las 10 pm de lunes a viernes', 'Agua', ['06:00', '14:00', '22:00']],
    ['agrégame la rutina pastillas a las 8 de la mañana y a las 8 de la noche', 'Pastillas', ['08:00', '20:00']],
    ['agrégame la rutina pastillas cada ocho horas empezando a las 6', 'Pastillas', ['06:00', '14:00', '22:00']],
    ['agrégame la rutina gotas cada 6 horas desde las 6 de la tarde', 'Gotas', ['00:00', '06:00', '12:00', '18:00']],
    ['agrégame la rutina minoxidil dos veces al día a las 8 am y 8 pm', 'Minoxidil', ['08:00', '20:00']],
    ['agrégame la rutina caminar a las 8 y 8 y media pm', 'Caminar', ['08:00', '20:30']],
    ['agrégame la rutina tomar agua y estirar a las 7', 'Tomar agua y estirar', null],
    ['agrégame la rutina tomar pastillas a las 8 y 10', 'Tomar pastillas', null]
  ];
  for (const [frase, nombre, horas] of frases) {
    await prueba(frase, () => {
      const d = R.detectarRutina(frase);
      assert.strictEqual(d.nombre, nombre);
      assert.deepStrictEqual(d.horas, horas);
      assert.strictEqual(d.error, null);
    });
  }
  await prueba('"avísame 15 minutos antes" vale para cada vez', () => {
    assert.deepStrictEqual(R.detectarRutina('agrégame la rutina minoxidil a las 8:30 y 20:30, avísame 15 minutos antes').avisos, ['08:15', '20:15']);
  });
  await prueba('más de 6 veces o cada 2 horas: lo explica y no crea', async () => {
    vaciar(); alas('07:00');
    for (const f of ['agrégame la rutina agua cada 2 horas desde las 6 am', 'agrégame la rutina agua a las 6, 8, 10, 12, 2, 4 y 6']) {
      assert.ok(/6/.test(await F.crearRutina(U, TEL, f, null)));
    }
    assert.strictEqual(tablas.rutinas.length, 0);
  });
  await prueba('crea la rutina de dos veces y lo dice', async () => {
    vaciar(); alas('07:00');
    const r = await F.crearRutina(U, TEL, 'agrégame la rutina minoxidil a las 8 am y 8 pm todos los días', null);
    assert.deepStrictEqual(tablas.rutinas[0].horas, ['08:00', '20:00']);
    assert.deepStrictEqual(tablas.rutinas[0].avisos, ['08:00', '20:00']);
    assert.ok(r.includes('2 veces al día, a las 8:00 a. m. y 8:00 p. m., todos los días.'), r);
    assert.ok(!r.includes('ya pasó'), r);
  });
  await prueba('si una vez de hoy ya pasó, empieza hoy y lo avisa', async () => {
    vaciar(); alas('10:15');
    const r = await F.crearRutina(U, TEL, 'agrégame la rutina minoxidil a las 8 am y 8 pm', null);
    assert.strictEqual(tablas.rutinas[0].fecha_inicio, '2026-11-26');
    assert.ok(/ya pasó la de las 8:00 a\. m\. Márcala/.test(r), r);
  });
  await prueba('pide las horas que faltan', async () => {
    vaciar(); alas('07:00');
    assert.ok(/Desde qué hora/.test(await F.crearRutina(U, TEL, 'agrégame la rutina gotas cada 8 horas', null)));
    await F.crearRutina(U, TEL, '6 am', estado());
    assert.deepStrictEqual(tablas.rutinas[0].horas, ['06:00', '14:00', '22:00']);
    assert.ok(/A qué horas/.test(await F.crearRutina(U, TEL, 'agrégame la rutina minoxidil 2 veces al día', null)));
    assert.ok(/A qué horas/.test(await F.crearRutina(U, TEL, 'a las 8 am', estado())));
    await F.crearRutina(U, TEL, '8 am y 8 pm', estado());
    assert.deepStrictEqual(tablas.rutinas[1].horas, ['08:00', '20:00']);
    assert.strictEqual(estado(), null);
  });

  const minoxidil = async () => {
    sembrar([{ nombre: 'Minoxidil', horas: ['08:00', '14:00'] }]);
    pagoHoy = null; anaPregunto = false; llamadas.length = 0; racha = 5;
    alas('08:00'); await F.avisosDeRutinas();
  };
  const toma = n => tablas.rutina_dias.find(f => f.toma === n);
  await prueba('cada vez tiene su aviso, diciendo cuál es', async () => {
    await minoxidil(); await F.avisosDeRutinas();
    assert.deepStrictEqual(mensajes(), ['⏰ Recuerda: minoxidil (1 de 2). Responde 1 cuando lo hagas, 2 si no lo hiciste, 3 si lo harás más tarde']);
    alas('14:00'); await F.avisosDeRutinas();
    assert.ok(mensajes()[1].startsWith('⏰ Recuerda: minoxidil (2 de 2).'), mensajes()[1]);
  });
  await prueba('el "1" marca solo la última vez avisada', async () => {
    await minoxidil(); alas('14:00'); await F.avisosDeRutinas(); alas('14:05');
    assert.strictEqual(await responder('1'), '✅ ¡Listo! *Minoxidil (2 de 2)* hecho.\nHoy llevas 1 de 2.\n🔥 Racha: 5 días seguidos.\nSigue pendiente: Minoxidil (1 de 2).');
    assert.strictEqual(toma(1).estado, null);
    assert.strictEqual(toma(2).estado, 'hecha');
    assert.ok((await responder('1')).startsWith('✅ ¡Día completo! Hoy llevas 2 de 2.'));
  });
  await prueba('"3" vuelve a preguntar esa vez una hora después', async () => {
    await minoxidil(); alas('08:10');
    assert.strictEqual(await responder('3'), '👌 Te vuelvo a preguntar por *Minoxidil (1 de 2)* a las 9:10 a. m.');
    alas('09:10'); await F.avisosDeRutinas();
    assert.strictEqual(mensajes().length, 2);
    assert.ok(mensajes()[1].includes('(1 de 2)'));
    assert.strictEqual(toma(2).estado, null);
  });
  await prueba('las 8 pm incluye las veces sin responder y se contestan por separado', async () => {
    await minoxidil(); alas('14:00'); await F.avisosDeRutinas();
    alas('20:00'); await F.avisosDeRutinas(); await F.avisosDeRutinas();
    assert.strictEqual(mensajes().at(-1), '🌙 Te falta marcar hoy:\n• Minoxidil (1 de 2)\n• Minoxidil (2 de 2)\n\nResponde de una vez, por ejemplo: minoxidil primera 1, minoxidil segunda 2');
    assert.strictEqual(mensajes().length, 3);
    alas('20:05');
    assert.ok(/Tienes varias pendientes: Minoxidil \(1 de 2\) y Minoxidil \(2 de 2\)/.test(await responder('1')));
    const duda = await responder('minoxidil 1');
    assert.ok(/¿Cuál \*Minoxidil\*\?/.test(duda), duda);
    assert.strictEqual(toma(1).estado, null);
    assert.strictEqual(await responder('minoxidil primera 1, minoxidil segunda 2'),
      '✅ Minoxidil (1 de 2): hecho\n✖️ Minoxidil (2 de 2): no lo hiciste\nHoy llevas 1 de 2.');
  });
  await prueba('"1 de 2" y "las dos" también sirven', async () => {
    await minoxidil(); alas('14:00'); await F.avisosDeRutinas(); alas('14:05');
    await responder('minoxidil 1 de 2 sí');
    assert.deepStrictEqual([toma(1).estado, toma(2).estado], ['hecha', null]);
    await minoxidil(); alas('14:00'); await F.avisosDeRutinas(); alas('14:05');
    assert.ok((await responder('minoxidil las dos 1')).includes('Hoy llevas 2 de 2.'));
  });
  await prueba('con una sola vez pendiente, basta el nombre', async () => {
    await minoxidil(); alas('08:05');
    await responder('minoxidil 1');
    assert.deepStrictEqual([toma(1).estado, toma(2).estado], ['hecha', null]);
  });
  await prueba('una vez que ya pasó sin aviso entra a las 8 pm y se le puede responder', async () => {
    sembrar([{ nombre: 'Minoxidil', horas: ['08:00', '21:00'], desde: '2026-11-26T10:00:00-05:00' }]);
    pagoHoy = null; anaPregunto = false;
    alas('20:00'); await F.avisosDeRutinas();
    assert.deepStrictEqual(mensajes(), ['🌙 Te falta marcar hoy: *Minoxidil (1 de 2)*.\nResponde 1 si lo hiciste o 2 si no.']);
    assert.strictEqual(toma(2).resumen_at, null);
    assert.ok((await responder('1')).includes('Minoxidil (1 de 2)'));
  });
  await prueba('con un pago pendiente pregunta cuál vez y aplica a esa', async () => {
    await minoxidil(); alas('14:00'); await F.avisosDeRutinas(); alas('14:05');
    pagoHoy = { id: 9, nombre: 'Luz' };
    assert.strictEqual(await responder('1'), '¿Es por la rutina *Minoxidil (2 de 2)* o por el pago *Luz*?');
    await responder('minoxidil');
    assert.deepStrictEqual([toma(1).estado, toma(2).estado], [null, 'hecha']);
  });

  console.log('\n6. Proyectos (horas de trabajo)');
  await prueba('crear: días y meta, por distintas frases', () => {
    const casos = [
      ['agrégame el proyecto Excelente de lunes a sábado', 'Excelente', [1, 2, 3, 4, 5, 6], null],
      ['agrégame el proyecto Excelente de lunes a sábado con meta de 20 horas a la semana', 'Excelente', [1, 2, 3, 4, 5, 6], 20],
      ['Agrégame el proyecto Excelente, meta semanal de veinticinco horas, de lunes a sábado.', 'Excelente', [1, 2, 3, 4, 5, 6], 25],
      ['crea un proyecto Tesis martes y jueves 12 horas y media por semana', 'Tesis', [2, 4], 12.5],
      ['nuevo proyecto: Informe del cliente con una meta de 30 h semanales', 'Informe del cliente', [], 30],
      ['agrega el proyecto Casa nueva los sábados con meta de 7,5 horas', 'Casa nueva', [6], 7.5]
    ];
    for (const [frase, nombre, dias, meta] of casos) {
      const d = R.detectarProyecto(frase);
      assert.ok(d, frase);
      assert.deepStrictEqual([d.nombre, d.dias, d.meta, d.error], [nombre, dias, meta, null], frase);
      assert.strictEqual(R.detectarRutina(frase), null, frase);
    }
    for (const f of ['agrégame la rutina proyecto personal a las 8', 'agrega una cita del proyecto mañana a las 3', 'cómo va mi proyecto']) {
      assert.strictEqual(R.detectarProyecto(f), null, f);
    }
    assert.ok(R.detectarProyecto('agrégame el proyecto X con meta de 200 horas').error);
  });
  await prueba('crea el proyecto con meta y lo dice; repetirlo con otra meta la cambia', async () => {
    vaciar(); alas('10:15');
    const r = await F.crearRutina(U, TEL, 'agrégame el proyecto Excelente de lunes a sábado con meta de 20 horas a la semana', null);
    assert.strictEqual(r, '✅ Proyecto creado: *Excelente*\nLunes a sábado.\nMeta: 20 horas a la semana.\nA las 8 p. m. te pregunto cuántas horas trabajaste.\n\nPara cambiarlo: Agenda → Rutina diaria.');
    const p = tablas.rutinas[0];
    assert.deepStrictEqual([p.tipo, p.meta_semana, p.hora, p.fecha_inicio], ['proyecto', 20, '20:00', '2026-11-26']);
    assert.strictEqual(await F.crearRutina(U, TEL, 'agrégame el proyecto excelente con meta de 25 horas', null), '✅ Meta de *Excelente*: 25 horas a la semana.');
    assert.deepStrictEqual([tablas.rutinas.length, p.meta_semana], [1, 25]);
    assert.ok(/Ya tienes un proyecto/.test(await F.crearRutina(U, TEL, 'agrégame la rutina Excelente a las 7', null)));
    vaciar(); alas('21:30');
    assert.ok(/ya pasó la hora de preguntar/.test(await F.crearRutina(U, TEL, 'agrégame el proyecto Tesis', null)));
  });
  await prueba('las horas se entienden', () => {
    for (const [t, h] of [['4', 4], ['0', 0], ['4,5', 4.5], ['4.5', 4.5], ['4 y media', 4.5], ['cuatro horas', 4], ['media hora', 0.5],
      ['una hora y media', 1.5], ['6h', 6], ['10 horas hoy', 10], ['cero', 0]]) assert.strictEqual(R.horasSimples(t), h, t);
    for (const t of ['2 pm', '25', 'sí', 'a las 4', '4 nequi', 'listo', 'media']) assert.strictEqual(R.horasSimples(t), null, t);
    const filas = [{ rutina_id: 1, toma: 1, nombre: 'Gimnasio' }, { rutina_id: 2, toma: 1, nombre: 'Leer' }, { rutina_id: 3, toma: 1, nombre: 'Excelente', tipo: 'proyecto' }];
    const lee = t => R.parseRespuestas(t, filas)?.map(x => `${x.fila.nombre}=${x.r}`).join(' ') || null;
    assert.strictEqual(lee('gimnasio 1, leer 2, excelente 4,5'), 'Gimnasio=1 Leer=2 Excelente=4.5');
    assert.strictEqual(lee('excelente 0'), 'Excelente=0');
    assert.strictEqual(lee('Excelente 3 y media, gimnasio sí'), 'Excelente=3.5 Gimnasio=1');
    assert.strictEqual(lee('excelente 12 horas'), 'Excelente=12');
    assert.strictEqual(lee('excelente no'), 'Excelente=0');
    for (const t of ['excelente sí', 'gimnasio 4', 'excelente 30']) assert.strictEqual(lee(t), null, t);
  });

  const PJ = (nombre, extra) => ({ nombre, hora: '20:00', tipo: 'proyecto', ...extra });
  async function conProyectos(lista) {
    vaciar(); sembrar(lista.map(x => ({ ...x })));
    for (const x of lista) Object.assign(tablas.rutinas.find(r => r.nombre === x.nombre), { tipo: x.tipo || 'rutina', meta_semana: x.meta || null });
    pagoHoy = null; anaPregunto = false; llamadas.length = 0; racha = 6;
  }
  const hecho = nombre => fila(nombre).trabajadas;
  // Horas de días anteriores: 12 en la semana y 60 antes en el mes.
  const antes = nombre => {
    const id = tablas.rutinas.find(r => r.nombre === nombre).id;
    for (const [fecha, trabajadas] of [['2026-11-23', 4], ['2026-11-24', 4], ['2026-11-25', 4], ['2026-11-10', 60]]) {
      tablas.rutina_dias.push({ rutina_id: id, user_id: U, fecha, toma: 1, trabajadas, estado: 'hecha' });
    }
  };

  await prueba('a las 8 pm pregunta por el proyecto, sin aviso antes; "4" son sus horas', async () => {
    await conProyectos([PJ('Excelente', { meta: 30 })]); antes('Excelente');
    alas('12:00'); await F.avisosDeRutinas();
    assert.strictEqual(mensajes().length, 0);
    assert.strictEqual(await responder('4'), null, 'antes de preguntar, un número suelto no es de aquí');
    alas('20:00'); await F.avisosDeRutinas(); await F.avisosDeRutinas();
    assert.deepStrictEqual(mensajes(), ['💼 ¿Cuántas horas trabajaste hoy en *Excelente*?']);
    alas('20:03');
    assert.strictEqual(await responder('4'), '💼 Excelente: 4 h hoy.\nSemana: 16 de 30 h. Mes: 76 h.\n✅ ¡Día completo! 🔥 Racha: 6 días seguidos.');
    assert.strictEqual(hecho('Excelente'), 4);
    assert.strictEqual(await responder('5'), null, 'ya respondido: un número suelto no lo cambia');
    assert.ok((await responder('excelente 5')).startsWith('💼 Corregido: Excelente 5 h hoy.\nSemana: 17 de 30 h. Mes: 77 h.'));
  });
  await prueba('"excelente 0" y las horas ya puestas en la app', async () => {
    await conProyectos([PJ('Excelente')]);
    alas('20:00'); await F.avisosDeRutinas();
    const r = await responder('Excelente 0');
    assert.ok(r.startsWith('Anotado: hoy 0 h en *Excelente*.\nSemana: 0 h. Mes: 0 h.'), r);
    assert.strictEqual(fila('Excelente').estado, 'no');
    await conProyectos([PJ('Excelente', { fila: { trabajadas: 3, estado: 'hecha' } })]);
    alas('20:00'); await F.avisosDeRutinas();
    assert.strictEqual(mensajes().length, 0, 'con horas registradas no pregunta');
  });
  await prueba('con rutinas va en el mismo mensaje y se contesta de una', async () => {
    await conProyectos([{ nombre: 'Gimnasio', hora: '06:00' }, { nombre: 'Leer', hora: '19:00' }, PJ('Excelente', { meta: 30 })]); antes('Excelente');
    alas('20:00'); await F.avisosDeRutinas();
    assert.deepStrictEqual(mensajes(), ['🌙 Te falta marcar hoy:\n• Gimnasio\n• Leer\n\n💼 ¿Cuántas horas trabajaste hoy en *Excelente*?\n\nResponde de una vez, por ejemplo: gimnasio 1, leer 2, excelente 4']);
    alas('20:05');
    for (const t of ['2', '4']) assert.ok(/Tienes varias pendientes: Gimnasio, Leer y Excelente/.test(await responder(t)), t);
    assert.strictEqual(await responder('gimnasio 1, leer 2, excelente 4,5'),
      '✅ Gimnasio: hecho\n✖️ Leer: no lo hiciste\n💼 Excelente: 4,5 h\nHoy llevas 2 de 3.\nSemana: 16,5 de 30 h.');
  });
  await prueba('dos proyectos: un número solo pregunta de cuál', async () => {
    await conProyectos([PJ('Excelente'), PJ('Tesis')]);
    alas('20:00'); await F.avisosDeRutinas();
    assert.deepStrictEqual(mensajes(), ['💼 ¿Cuántas horas trabajaste hoy?\n• Excelente\n• Tesis\n\nResponde, por ejemplo: excelente 4, tesis 2']);
    alas('20:05');
    assert.strictEqual(await responder('3'), '¿De cuál son las 3 horas? Responde, por ejemplo: excelente 3, tesis 0');
    assert.strictEqual(hecho('Excelente') ?? null, null);
    const r = await responder('excelente 3 y media, tesis 1');
    assert.ok(r.startsWith('💼 Excelente: 3,5 h\n💼 Tesis: 1 h\n¡Día completo! Hoy llevas 2 de 2.'), r);
  });
  await prueba('con un pago pendiente pregunta; "excelente" guarda las horas', async () => {
    await conProyectos([PJ('Excelente')]);
    alas('20:00'); await F.avisosDeRutinas(); alas('20:02');
    pagoHoy = { id: 9, nombre: 'Luz' };
    assert.strictEqual(await responder('2'), '¿Son 2 horas de *Excelente* o respondes el pago *Luz*?');
    assert.strictEqual(hecho('Excelente') ?? null, null);
    const r = await responder('excelente');
    assert.ok(r.startsWith('💼 Excelente: 2 h hoy.') && r.endsWith('El pago *Luz* sigue pendiente.'), r);
    assert.strictEqual(hecho('Excelente'), 2);
  });
  await prueba('al elegir el pago, las horas quedan sin registrar', async () => {
    await conProyectos([PJ('Excelente')]);
    alas('20:00'); await F.avisosDeRutinas(); pagoHoy = { id: 9, nombre: 'Luz' };
    await responder('1');
    assert.strictEqual(await responder('el pago'), 'PAGO');
    assert.deepStrictEqual(llamadas, [['pago', 9, true]]);
    assert.strictEqual(hecho('Excelente') ?? null, null);
  });
  await prueba('con un pago y "4": confirma; "sí" las guarda y "no" no', async () => {
    await conProyectos([PJ('Excelente')]);
    alas('20:00'); await F.avisosDeRutinas(); pagoHoy = { id: 9, nombre: 'Luz' };
    assert.ok((await responder('4')).startsWith('¿Son 4 horas de *Excelente*? Responde sí'));
    assert.ok(/No guardé/.test(await responder('no')));
    assert.strictEqual(hecho('Excelente') ?? null, null);
    await responder('4');
    assert.ok((await responder('sí')).startsWith('💼 Excelente: 4 h hoy.'));
    await conProyectos([PJ('Excelente')]);
    alas('20:00'); await F.avisosDeRutinas(); pagoHoy = { id: 9, nombre: 'Luz' };
    await responder('4');
    assert.ok((await responder('excelente 6')).startsWith('💼 Excelente: 6 h hoy.'));
  });
  await prueba('una rutina avisada después sigue recibiendo el "1"', async () => {
    await conProyectos([PJ('Excelente'), { nombre: 'Estirar', hora: '21:00' }]);
    alas('20:00'); await F.avisosDeRutinas(); alas('21:00'); await F.avisosDeRutinas(); alas('21:02');
    assert.ok((await responder('1')).startsWith('✅ ¡Listo! *Estirar* hecho.'));
    assert.ok((await responder('3')).startsWith('💼 Excelente: 3 h hoy.'), 'ya solo queda el proyecto');
  });
  await prueba('"4" con una rutina pendiente más nueva pregunta si son del proyecto', async () => {
    await conProyectos([PJ('Excelente'), { nombre: 'Estirar', hora: '21:00' }]);
    alas('20:00'); await F.avisosDeRutinas(); alas('21:00'); await F.avisosDeRutinas(); alas('21:02');
    assert.ok((await responder('4')).startsWith('¿Son 4 horas de *Excelente*?'));
    assert.strictEqual(fila('Estirar').estado, null);
  });
  await prueba('rutina, proyecto y pago a la vez: dice cómo contestar el pago', async () => {
    await conProyectos([{ nombre: 'Gimnasio', hora: '06:00' }, PJ('Excelente')]);
    alas('20:00'); await F.avisosDeRutinas(); pagoHoy = { id: 9, nombre: 'Luz' };
    assert.ok((await responder('1')).endsWith('Si es por el pago *Luz*, responde listo o aplazar.'));
    assert.strictEqual(await responder('listo'), null, 'el pago sigue su camino');
    assert.strictEqual(fila('Gimnasio').estado, null);
  });
  await prueba('ante "¿Es por…?" un "sí" no marca nada', async () => {
    await conProyectos([{ nombre: 'Gimnasio', hora: '06:00' }]);
    alas('06:00'); await F.avisosDeRutinas(); pagoHoy = { id: 9, nombre: 'Luz' };
    await responder('1');
    assert.ok(/^Dime cuál/.test(await responder('sí')));
    assert.strictEqual(fila('Gimnasio').estado, null);
  });
  await prueba('"sí" pide las horas y un mensaje cualquiera no se toma', async () => {
    await conProyectos([PJ('Excelente')]);
    alas('20:00'); await F.avisosDeRutinas();
    assert.ok(/Cuántas horas/.test(await responder('sí')));
    for (const t of ['agéndame odontólogo el 2', 'cuántas horas dormí', 'excelente trabajo']) assert.strictEqual(await responder(t), null, t);
  });

  console.log(`\n${pasadas} pruebas pasaron${process.exitCode ? ' (HAY FALLOS)' : ''}.`);
})();
