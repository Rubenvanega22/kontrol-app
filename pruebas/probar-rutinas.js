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
    if (op === 'update') { const af = filas(); af.forEach(f => Object.assign(f, datos)); return { data: af, error: null }; }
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
    tablas.rutinas.push({
      id, user_id: U, nombre: r.nombre, hora: r.hora, hora_aviso: r.aviso || r.hora,
      aviso_desde: r.desde || '2026-11-01T00:00:00-05:00', borrada: false
    });
    tablas.rutina_dias.push({
      rutina_id: id, user_id: U, fecha: dia, estado: null, avisado_hora: null, avisado_at: null,
      preguntar_at: null, resumen_at: null, ...(r.fila || {})
    });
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

  console.log(`\n${pasadas} pruebas pasaron${process.exitCode ? ' (HAY FALLOS)' : ''}.`);
})();
