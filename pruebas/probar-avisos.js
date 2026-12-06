// Pruebas de varios avisos a la vez — se ejecuta con: npm run probar-avisos
//
// NO llama a Twilio ni a la base: Supabase va simulado en memoria y la hora está fija
// (sáb 5-dic-2026, 8:00 a. m. Colombia, salvo donde se cambia).
//   1. Leer respuestas: A1 B1 C2, "todas sí", "gimnasio 1", errores de tecleo y lo que NO es.
//   2. Textos: el mensaje con letras, la pregunta "¿Es por…?" y la confirmación.
//   3. Envío: los avisos del mismo minuto (o a menos de 5 min) salen en un solo mensaje.
//   4. Respuesta citada: el "1" va al aviso citado aunque haya otros.
//   5. Nunca perder una respuesta: se pregunta, se guarda y se resuelve después.

const assert = require('assert');
const path = require('path');

// ─── Hora fija ────────────────────────────────────────────────
const RealDate = Date;
let reloj = new RealDate('2026-12-05T08:00:00-05:00').getTime();
global.Date = class extends RealDate {
  constructor(...a) { super(...(a.length ? a : [reloj])); }
  static now() { return reloj; }
};
const alas = (hora, dia = '2026-12-05') => { reloj = new RealDate(`${dia}T${hora}:00-05:00`).getTime(); };
const iso = (hora, dia = '2026-12-05') => new RealDate(`${dia}T${hora}:00-05:00`).toISOString();

// ─── Supabase simulado en memoria ─────────────────────────────
const tablas = {};
let siguienteId = 1;
const vaciar = () => Object.assign(tablas, {
  rutinas: [], rutina_dias: [], payments: [], events: [], whatsapp_alerts: [], whatsapp_dudas: [], whatsapp_state: []
});
const juntar = (tabla, f) => (tabla === 'rutina_dias' ? { ...f, rutinas: tablas.rutinas.find(r => r.id === f.rutina_id) } : { ...f });
const comparable = v => (v === null || v === undefined ? null : String(v));
function consulta(tabla) {
  const filtros = [];
  let op = 'select', datos = null, uno = false, orden = null, limite = null;
  const filas = () => tablas[tabla].filter(f => filtros.every(fn => fn(f)));
  const ejecutar = () => {
    let data;
    if (op === 'insert') {
      data = [].concat(datos).map(d => ({ id: siguienteId++, created_at: new Date().toISOString(), resuelta_at: null, ...d }));
      tablas[tabla].push(...data);
    } else if (op === 'update') {
      data = filas();
      data.forEach(f => Object.assign(f, JSON.parse(JSON.stringify(datos))));
    } else if (op === 'delete') {
      data = filas();
      tablas[tabla] = tablas[tabla].filter(f => !data.includes(f));
    } else {
      data = filas().map(f => juntar(tabla, f));
    }
    data = data.map(f => JSON.parse(JSON.stringify(f)));
    if (orden) data.sort((a, b) => (comparable(a[orden.c]) < comparable(b[orden.c]) ? -1 : 1) * (orden.asc ? 1 : -1));
    if (limite) data = data.slice(0, limite);
    return { data: uno ? data[0] || null : data, error: null };
  };
  const q = {
    select() { return q; },
    insert(d) { op = 'insert'; datos = d; return q; },
    update(d) { op = 'update'; datos = d; return q; },
    upsert(d) {
      const i = tablas[tabla].findIndex(f => f.phone === d.phone);
      if (i >= 0) tablas[tabla].splice(i, 1);
      op = 'insert'; datos = d; return q;
    },
    delete() { op = 'delete'; return q; },
    eq(c, v) { filtros.push(f => f[c] === v); return q; },
    neq(c, v) { filtros.push(f => f[c] !== v); return q; },
    is(c, v) { filtros.push(f => (f[c] ?? null) === v); return q; },
    in(c, v) { filtros.push(f => v.includes(f[c])); return q; },
    gte(c, v) { filtros.push(f => comparable(f[c]) !== null && comparable(f[c]) >= v); return q; },
    gt(c, v) { filtros.push(f => comparable(f[c]) !== null && comparable(f[c]) > v); return q; },
    lt(c, v) { filtros.push(f => comparable(f[c]) !== null && comparable(f[c]) < v); return q; },
    order(c, o = {}) { orden = { c, asc: o.ascending !== false }; return q; },
    limit(n) { limite = n; return q; },
    single() { uno = true; return q; },
    maybeSingle() { uno = true; return q; },
    then(ok, mal) { return Promise.resolve(ejecutar()).then(ok, mal); }
  };
  return q;
}
const supabase = { from: consulta, rpc: async () => ({ data: 3, error: null }) };
const rutaSupabase = require.resolve(path.join(__dirname, '..', 'lib', 'supabase'));
require.cache[rutaSupabase] = { id: rutaSupabase, filename: rutaSupabase, loaded: true, exports: supabase };

const A = require('../lib/avisos-respuesta');
const F = require('../lib/avisos-flujo');

let pasadas = 0;
const prueba = async (nombre, fn) => {
  try { await fn(); pasadas++; console.log('  ✓', nombre); }
  catch (e) { console.error('  ✗', nombre, '\n', e.message); process.exitCode = 1; }
};

const U = 'u1', TEL = '+573000000000';
const HOY = '2026-12-05';
// Siembra rutinas de hoy, pagos y citas. Devuelve los items de cada uno.
function sembrar({ rutinas = [], pagos = [], citas = [] } = {}) {
  vaciar();
  const items = {};
  for (const r of rutinas) {
    const id = siguienteId++;
    const tomas = r.tomas || 1;
    tablas.rutinas.push({ id, user_id: U, nombre: r.nombre, tipo: r.tipo || 'rutina' });
    for (let t = 1; t <= tomas; t++) {
      tablas.rutina_dias.push({ rutina_id: id, user_id: U, fecha: HOY, toma: t, estado: null, avisado_at: iso('08:00'), resumen_at: null, marcado_at: null });
      const nombre = tomas > 1 ? `${r.nombre} (${t} de ${tomas})` : r.nombre;
      items[nombre] = { tipo: r.tipo === 'proyecto' ? 'proyecto' : 'rutina', rutina_id: id, toma: t, fecha: HOY, n: t, nombre };
    }
  }
  for (const p of pagos) {
    const id = siguienteId++;
    tablas.payments.push({ id, user_id: U, nombre: p, status: 'pendiente', notificado_fecha: HOY, monto: 80000 });
    items[p] = { tipo: 'pago', id, nombre: p, detalle: '$ 80.000, vence hoy' };
  }
  for (const c of citas) {
    const id = siguienteId++;
    tablas.events.push({ id, user_id: U, titulo: c, fecha: HOY, hora: '09:00', notificado_15min: false });
    items[c] = { tipo: 'actividad', id, nombre: c, detalle: 'a las 9:00 am' };
  }
  return items;
}
// Un aviso ya enviado (estado aceptado), con su sid.
function enviado(items, { sid = `SM${siguienteId}`, hora = '08:00', grupo = null, tipo = 'rutina_aviso' } = {}) {
  const fila = {
    id: siguienteId++, tipo, telefono: TEL, mensaje: 'aviso', enviado: true, estado: 'aceptado',
    items, grupo, respondidos: [], twilio_sid: sid, created_at: iso(hora), ultimo_intento_at: iso(hora)
  };
  tablas.whatsapp_alerts.push(fila);
  return fila;
}
// Por encolar (estado enviando: send-whatsapp ya lo reclamó).
function porEnviar(items, { hora = '08:00', tipo = 'rutina_aviso' } = {}) {
  const fila = { id: siguienteId++, tipo, telefono: TEL, mensaje: `MENSAJE ${tipo}`, enviado: false, estado: 'enviando', items, created_at: iso(hora), intentos: 1 };
  tablas.whatsapp_alerts.push(fila);
  return fila;
}
const estadoRutina = nombre => {
  const [base, toma] = nombre.match(/^(.*?)(?: \((\d) de \d\))?$/).slice(1);
  const r = tablas.rutinas.find(x => x.nombre === base);
  return tablas.rutina_dias.find(d => d.rutina_id === r.id && d.toma === Number(toma || 1)).estado;
};
const pago = nombre => tablas.payments.find(p => p.nombre === nombre);
let anaPregunto = false;
const deps = {
  saveState: async (phone, userId, awaiting, context) => {
    tablas.whatsapp_state = [{ phone, user_id: userId, awaiting, context, created_at: new Date().toISOString() }];
    return true;
  },
  clearState: async () => { tablas.whatsapp_state = []; },
  anaPregunta: async () => anaPregunto
};
const estado = () => tablas.whatsapp_state[0] || null;
const responder = (texto, citado = '') => F.responderAvisos(U, TEL, texto, estado(), citado, deps);
const red = texto => F.redDeAvisos(U, TEL, texto, estado(), deps);

(async () => {
  // ─── 1. Leer respuestas ─────────────────────────────────────
  console.log('\n1. Leer respuestas');
  const it = sembrar({ rutinas: [{ nombre: 'Gimnasio' }, { nombre: 'Creatina' }], pagos: ['Luz'] });
  const tres = [it.Gimnasio, it.Creatina, it.Luz];
  const lee = t => {
    const l = A.leerRespuesta(t, tres);
    if (!l) return null;
    if (l.simple) return `simple ${l.simple}`;
    const partes = l.pares.map(p => `${p.item.nombre}=${p.r}`);
    if (l.seleccion.length) partes.push(`elige ${l.seleccion.map(i => i.nombre).join('+')}`);
    for (const d of l.dudas) partes.push(`duda ${d.items.map(i => i.nombre).join('/')}=${d.r}`);
    return partes.join(' ');
  };
  const casos = [
    ['A1 B1 C2', 'Gimnasio=1 Creatina=1 Luz=2'],
    ['a1b1c2', 'Gimnasio=1 Creatina=1 Luz=2'],
    ['A1, B1, C2', 'Gimnasio=1 Creatina=1 Luz=2'],
    ['A sí', 'Gimnasio=1'],
    ['A sí, B no', 'Gimnasio=1 Creatina=2'],
    ['A y B 1', 'Gimnasio=1 Creatina=1'],
    ['todas 1', 'Gimnasio=1 Creatina=1 Luz=1'],
    ['todas sí', 'Gimnasio=1 Creatina=1 Luz=1'],
    ['Todas si', 'Gimnasio=1 Creatina=1 Luz=1'],
    ['gimnasio 1', 'Gimnasio=1'],
    ['gym sí', 'Gimnasio=1'],
    ['gimnasio 1 creatina 2', 'Gimnasio=1 Creatina=2'],
    ['Gimnasio ya lo hice', 'Gimnasio=1'],
    ['creatina no lo hice', 'Creatina=2'],
    ['el pago 1', 'Luz=1'],
    ['pago de la luz 2', 'Luz=2'],
    ['luz 1', 'Luz=1'],
    ['Gimnacio 1', 'Gimnasio=1'],
    ['1', 'simple 1'],
    ['Sí', 'simple 1'],
    ['no', 'simple 2'],
    ['1️⃣', 'simple 1'],
    ['B', 'elige Creatina'],
    ['gimnasio', 'elige Gimnasio'],
    ['las dos', 'elige Gimnasio+Creatina+Luz'],
    ['ambas', 'elige Gimnasio+Creatina+Luz'],
    ['agéndame odontólogo el 2', null],
    ['2 pm', null],
    ['a las 8', null],
    ['excelente 4', null]
  ];
  await prueba('las formas de responder', async () => {
    for (const [t, esperado] of casos) assert.strictEqual(lee(t), esperado, t);
  });
  await prueba('errores de tecleo reales de los logs: "Minoxiden 1", "Mininoxidin 1"', async () => {
    const m = sembrar({ rutinas: [{ nombre: 'Minoxidin', tomas: 2 }, { nombre: 'Creatina' }] });
    const items = [m['Minoxidin (1 de 2)'], m['Minoxidin (2 de 2)'], m.Creatina];
    for (const t of ['Minoxiden 1', 'Mininoxidin 1', 'minoxidon 1']) {
      const l = A.leerRespuesta(t, items);
      assert.deepStrictEqual(l.dudas.map(d => [d.items.map(i => i.nombre), d.r]), [[['Minoxidin (1 de 2)', 'Minoxidin (2 de 2)'], '1']], t);
    }
    const l = A.leerRespuesta('minoxidin segunda 1', items);
    assert.deepStrictEqual(l.pares.map(p => p.item.nombre), ['Minoxidin (2 de 2)']);
    assert.strictEqual(A.leerRespuesta('minoxidin 2 de 2 sí', items).pares[0].item.nombre, 'Minoxidin (2 de 2)');
  });
  await prueba('¿parece respuesta a un aviso?', async () => {
    for (const t of ['1', 'no', 'A1', 'todas 1', 'gimnasio 1', 'Gimnacio 1', 'Minoxidon 2 ya lo ise'.replace('Minoxidon', 'Creatina')]) {
      assert.ok(A.pareceRespuesta(t, tres), t);
    }
    for (const t of ['agéndame odontólogo el 2', '2 pm', 'búscame un gimnasio cerca', 'cuánto gasté en luz', 'hola']) {
      assert.ok(!A.pareceRespuesta(t, tres), t);
    }
  });

  // ─── 2. Textos ──────────────────────────────────────────────
  console.log('\n2. Textos');
  await prueba('el mensaje con letras', async () => {
    assert.strictEqual(A.textoGrupo(tres),
      '📋 Tienes 3 pendientes:\nA) Gimnasio\nB) Creatina\nC) Pago Luz · $ 80.000, vence hoy\n\n' +
      'Responde: A1 B1 C2, o "todas 1".\n(rutina: 1 hecho, 2 no, 3 más tarde · pago: 1 pagado, 2 lo aplazo)');
  });
  await prueba('la pregunta "¿Es por…?" y la confirmación', async () => {
    assert.strictEqual(A.textoDuda([it.Gimnasio, it.Creatina], '1'),
      '🤔 Tu "1", ¿es por *Gimnasio* o *Creatina*?\nResponde con la letra o el nombre: A) Gimnasio · B) Creatina. También vale "todas".');
    assert.strictEqual(A.textoConfirmacion(['✅ Gimnasio hecho', '✅ Creatina hecho'], [it.Luz]),
      '✅ Gimnasio hecho · ✅ Creatina hecho · Pago Luz sigue pendiente');
  });

  // ─── 3. Envío agrupado ──────────────────────────────────────
  console.log('\n3. Envío');
  await prueba('tres avisos del mismo minuto salen en un solo mensaje con letras', async () => {
    const i = sembrar({ rutinas: [{ nombre: 'Gimnasio' }, { nombre: 'Creatina' }], pagos: ['Luz'] });
    const a = [porEnviar([i.Gimnasio]), porEnviar([i.Creatina]), porEnviar([i.Luz], { tipo: 'pago_recordatorio' })];
    const otro = porEnviar(null, { tipo: 'recordatorio_agenda' });
    const envios = await F.armarEnvios([...a, otro], { [TEL]: U });
    assert.strictEqual(envios.length, 2);
    const grupo = envios.find(e => e.grupo);
    assert.deepStrictEqual(grupo.alertas.map(x => x.id), a.map(x => x.id));
    assert.ok(grupo.texto.startsWith('📋 Tienes 3 pendientes:\nA) Gimnasio\nB) Creatina\nC) Pago Luz'), grupo.texto);
    assert.strictEqual(envios.find(e => !e.grupo).texto, null, 'el resumen de agenda sale con su propio texto');
  });
  await prueba('un aviso solo sale como siempre', async () => {
    const i = sembrar({ rutinas: [{ nombre: 'Gimnasio' }] });
    const envios = await F.armarEnvios([porEnviar([i.Gimnasio])], { [TEL]: U });
    assert.deepStrictEqual(envios.map(e => [e.texto, e.grupo]), [[null, null]]);
  });
  await prueba('con menos de 5 minutos de diferencia se juntan con lo que sigue pendiente', async () => {
    const i = sembrar({ rutinas: [{ nombre: 'Gimnasio' }, { nombre: 'Creatina' }] });
    enviado([i.Gimnasio], { hora: '07:57' });
    let envios = await F.armarEnvios([porEnviar([i.Creatina])], { [TEL]: U });
    assert.ok(envios[0].texto.startsWith('📋 Tienes 2 pendientes:\nA) Gimnasio\nB) Creatina'), envios[0].texto);
    // Ya respondido, no se repite.
    tablas.rutina_dias[0].estado = 'hecha';
    envios = await F.armarEnvios([porEnviar([i.Creatina])], { [TEL]: U });
    assert.strictEqual(envios[0].grupo, null);
  });
  await prueba('a más de 5 minutos sale solo; un atrasado se junta con lo nuevo', async () => {
    const i = sembrar({ rutinas: [{ nombre: 'Gimnasio' }, { nombre: 'Creatina' }, { nombre: 'Leer' }] });
    enviado([i.Gimnasio], { hora: '07:54' });
    let envios = await F.armarEnvios([porEnviar([i.Creatina])], { [TEL]: U });
    assert.strictEqual(envios[0].grupo, null);
    envios = await F.armarEnvios([porEnviar([i.Creatina], { hora: '06:30' }), porEnviar([i.Leer])], { [TEL]: U });
    assert.strictEqual(envios.length, 1);
    assert.ok(envios[0].texto.startsWith('📋 Tenías 2 avisos pendientes:\nA) Creatina\nB) Leer'), envios[0].texto);
  });
  await prueba('a las 8 pm: rutinas con letras y las horas del proyecto aparte', async () => {
    const i = sembrar({ rutinas: [{ nombre: 'Gimnasio' }, { nombre: 'Minoxidin', tomas: 2 }, { nombre: 'Excelente', tipo: 'proyecto' }] });
    const envios = await F.armarEnvios([
      porEnviar([i.Gimnasio, i['Minoxidin (1 de 2)'], i.Excelente], { tipo: 'rutina_resumen' }),
      porEnviar([i['Minoxidin (2 de 2)']])
    ], { [TEL]: U });
    assert.strictEqual(envios.length, 1);
    assert.ok(envios[0].texto.includes('C) Minoxidin (2 de 2)'), envios[0].texto);
    assert.ok(envios[0].texto.endsWith('💼 ¿Cuántas horas trabajaste hoy en *Excelente*? Responde, por ejemplo: excelente 4'), envios[0].texto);
    assert.ok(!envios[0].grupo.some(x => x.tipo === 'proyecto'));
  });

  // ─── 4. Respuesta citada ────────────────────────────────────
  console.log('\n4. Respuesta citada');
  await prueba('el "1" citado va al aviso citado, aunque haya uno más nuevo', async () => {
    const i = sembrar({ rutinas: [{ nombre: 'Gimnasio' }, { nombre: 'Creatina' }] });
    enviado([i.Gimnasio], { sid: 'SMgym', hora: '05:30' });
    enviado([i.Creatina], { sid: 'SMcre', hora: '08:00' });
    alas('08:10');
    const r = await responder('1', 'SMgym');
    assert.ok(r.texto.startsWith('✅ Gimnasio hecho'), r.texto);
    assert.strictEqual(estadoRutina('Gimnasio'), 'hecha');
    assert.strictEqual(estadoRutina('Creatina'), null);
  });
  await prueba('citando el mensaje con letras: "A1 C2" y lo demás sigue pendiente', async () => {
    const i = sembrar({ rutinas: [{ nombre: 'Gimnasio' }, { nombre: 'Creatina' }], pagos: ['Luz'] });
    const g = [i.Gimnasio, i.Creatina, i.Luz];
    enviado([i.Gimnasio], { sid: 'SMg', grupo: g }); enviado([i.Creatina], { sid: 'SMg', grupo: g });
    alas('08:05');
    const r = await responder('A1 C2', 'SMg');
    assert.ok(r.texto.startsWith('✅ Gimnasio hecho · 🗓️ Pago Luz: aplazado · Creatina sigue pendiente'), r.texto);
    assert.ok(r.texto.includes('¿Para cuándo aplazas *Luz*?'));
    assert.deepStrictEqual(estado().awaiting, 'payment_date');
    assert.strictEqual(pago('Luz').status, 'pendiente');
  });
  await prueba('citar un aviso ya respondido lo dice y no cambia nada', async () => {
    const i = sembrar({ rutinas: [{ nombre: 'Gimnasio' }] });
    enviado([i.Gimnasio], { sid: 'SMgym' });
    tablas.rutina_dias[0].estado = 'no';
    const r = await responder('1', 'SMgym');
    assert.strictEqual(r.texto, 'Ese aviso ya estaba respondido: Gimnasio. No cambié nada.');
    assert.strictEqual(estadoRutina('Gimnasio'), 'no');
  });
  await prueba('citar un aviso y escribir otra cosa sigue su camino', async () => {
    const i = sembrar({ rutinas: [{ nombre: 'Gimnasio' }] });
    enviado([i.Gimnasio], { sid: 'SMgym' });
    assert.strictEqual(await responder('¿a qué hora era?', 'SMgym'), null);
  });

  // ─── 5. Mensaje con letras y nunca perder una respuesta ─────
  console.log('\n5. Letras, dudas y la red final');
  const conGrupo = () => {
    const i = sembrar({ rutinas: [{ nombre: 'Gimnasio' }, { nombre: 'Creatina' }], pagos: ['Luz'] });
    const g = [i.Gimnasio, i.Creatina, i.Luz];
    for (const x of g) enviado([x], { sid: 'SMg', grupo: g });
    alas('08:05');
    anaPregunto = false;
    return i;
  };
  await prueba('"A1 B1 C2" sin citar marca las tres y confirma', async () => {
    conGrupo();
    const r = await responder('A1 B1 C2');
    assert.ok(r.texto.startsWith('✅ Gimnasio hecho · ✅ Creatina hecho · 🗓️ Pago Luz: aplazado'), r.texto);
    assert.deepStrictEqual([estadoRutina('Gimnasio'), estadoRutina('Creatina')], ['hecha', 'hecha']);
  });
  await prueba('"todas sí" marca todo; con un pago pagado pregunta el medio', async () => {
    conGrupo();
    const r = await responder('todas sí');
    assert.ok(r.texto.startsWith('✅ Gimnasio hecho · ✅ Creatina hecho · ✅ Pago Luz pagado'), r.texto);
    assert.strictEqual(pago('Luz').status, 'pagado');
    assert.strictEqual(estado().awaiting, 'pago_medio');
  });
  await prueba('"gimnasio 1" marca solo el gimnasio y dice qué sigue pendiente', async () => {
    conGrupo();
    const r = await responder('gimnasio 1');
    assert.ok(r.texto.startsWith('✅ Gimnasio hecho · Creatina y Pago Luz siguen pendientes'), r.texto);
    assert.strictEqual(estadoRutina('Creatina'), null);
  });
  await prueba('un "1" con varios pendientes pregunta, guarda y se resuelve con el nombre', async () => {
    conGrupo();
    const q = await responder('1');
    assert.ok(q.texto.startsWith('🤔 Tu "1", ¿es por *Gimnasio*, *Creatina* o el pago *Luz*?'), q.texto);
    assert.ok(q.dudaId);
    assert.strictEqual(tablas.whatsapp_dudas.filter(d => !d.resuelta_at).length, 1, 'la respuesta queda guardada');
    assert.strictEqual(estadoRutina('Gimnasio'), null, 'no adivina');
    alas('08:20');
    const r = await responder('el gimnasio');
    assert.ok(r.texto.startsWith('✅ Gimnasio hecho · Creatina y Pago Luz siguen pendientes'), r.texto);
    assert.strictEqual(tablas.whatsapp_dudas.filter(d => !d.resuelta_at).length, 0);
  });
  await prueba('la duda se resuelve con la letra, con "las dos" o citando la pregunta', async () => {
    conGrupo();
    await responder('1');
    let r = await responder('B');
    assert.ok(r.texto.startsWith('✅ Creatina hecho'), r.texto);
    conGrupo();
    await responder('no');
    r = await responder('todas');
    assert.ok(r.texto.startsWith('✖️ Gimnasio: no lo hiciste · ✖️ Creatina: no lo hiciste · 🗓️ Pago Luz: aplazado'), r.texto);
    conGrupo();
    const q = await responder('1');
    tablas.whatsapp_dudas.find(d => d.id === q.dudaId).pregunta_sid = 'SMduda';
    r = await responder('Creatina', 'SMduda');
    assert.ok(r.texto.startsWith('✅ Creatina hecho'), r.texto);
  });
  await prueba('mientras tanto otra cosa sigue su camino y la duda no se pierde', async () => {
    conGrupo();
    await responder('1');
    assert.strictEqual(await responder('agéndame odontólogo el martes'), null);
    const recuerdo = await F.recordarDuda(TEL);
    assert.ok(recuerdo.includes('Sigo con tu "1" de antes'), recuerdo);
    assert.strictEqual(await F.recordarDuda(TEL), '', 'se recuerda una sola vez');
    const r = await responder('A');
    assert.ok(r.texto.startsWith('✅ Gimnasio hecho'), r.texto);
  });
  await prueba('repetir "1" ante la duda vuelve a preguntar', async () => {
    conGrupo();
    await responder('1');
    const r = await responder('sí');
    assert.ok(r.texto.startsWith('🤔 Tu "sí", ¿es por'), r.texto);
    assert.strictEqual(estadoRutina('Gimnasio'), null);
  });
  await prueba('con una sola cosa pendiente del mensaje, el "1" va a esa', async () => {
    conGrupo();
    await responder('A1 C1');
    tablas.whatsapp_state = [];
    const r = await responder('1');
    assert.ok(r.texto.startsWith('✅ Creatina hecho'), r.texto);
  });
  await prueba('una pregunta más nueva (factura, Ana) se queda con su "sí"', async () => {
    conGrupo();
    await deps.saveState(TEL, U, 'factura_confirmar', { nombre: 'Agua' });
    assert.strictEqual(await responder('sí'), null);
    tablas.whatsapp_state = [];
    anaPregunto = true;
    assert.strictEqual(await responder('1'), null);
    anaPregunto = false;
    assert.ok((await responder('A1')).texto.startsWith('✅ Gimnasio hecho'), 'con letras no hay duda de a qué responde');
  });
  await prueba('la cita: "1" la deja con aviso y "2" quita el de 15 min', async () => {
    const i = sembrar({ rutinas: [{ nombre: 'Creatina' }], citas: ['Masaje'] });
    const g = [i.Creatina, i.Masaje];
    for (const x of g) enviado([x], { sid: 'SMg', grupo: g });
    alas('08:02');
    const r = await responder('A1 B2');
    assert.ok(r.texto.startsWith('✅ Creatina hecho · 👍 Masaje: sin aviso de salida'), r.texto);
    assert.strictEqual(tablas.events[0].notificado_15min, true);
  });
  await prueba('red final, caso real: "Minoxiden 1" con dos tomas pregunta cuál', async () => {
    sembrar({ rutinas: [{ nombre: 'Minoxidin', tomas: 2 }] });
    alas('20:05');
    const r = await red('Minoxiden 1');
    assert.ok(r.texto.startsWith('🤔 Tu "Minoxiden 1", ¿es por *Minoxidin (1 de 2)* o *Minoxidin (2 de 2)*?'), r.texto);
    const r2 = await responder('la segunda');
    assert.ok(r2.texto.startsWith('✅ Minoxidin (2 de 2) hecho'), r2.texto);
  });
  await prueba('red final: "1" con rutina y pago avisados hoy pregunta; sin avisos no hace nada', async () => {
    sembrar({ rutinas: [{ nombre: 'Creatina' }], pagos: ['Luz'] });
    const r = await red('1');
    assert.ok(r.texto.startsWith('🤔 Tu "1", ¿es por *Creatina* o el pago *Luz*?'), r.texto);
    sembrar({});
    assert.strictEqual(await red('1'), null);
    sembrar({ rutinas: [{ nombre: 'Creatina' }] });
    assert.strictEqual(await red('agéndame odontólogo el 2'), null);
  });
  await prueba('red final: una respuesta que no se entiende igual pregunta con la lista', async () => {
    sembrar({ rutinas: [{ nombre: 'Minoxidin', tomas: 2 }, { nombre: 'Creatina' }] });
    const r = await red('Minoxidon 2 ya lo ise');
    assert.ok(r.texto.startsWith('🤔 No supe a qué aviso respondes. Pendientes: A) Minoxidin (1 de 2)'), r.texto);
    const r2 = await responder('B1');
    assert.ok(r2.texto.startsWith('✅ Minoxidin (2 de 2) hecho'), r2.texto);
  });

  // ─── 6. Atrasados: la prueba real del 5-dic ─────────────────
  // Fallaron por 63016 en la mañana (antes de "avisos juntos": sin items) y salieron a las
  // 7:38 pm, cuando escribió "Hola": uno por uno, y el pago citado no se reconoció.
  console.log('\n6. Avisos atrasados (prueba real del 5-dic)');
  const legado = (tipo, mensaje, hora, extra = {}) => {
    const fila = { id: siguienteId++, tipo, telefono: TEL, mensaje, enviado: false, estado: 'enviando', items: [], created_at: iso(hora), intentos: 2, ...extra };
    tablas.whatsapp_alerts.push(fila);
    return fila;
  };
  const real5dic = () => {
    const i = sembrar({ rutinas: [{ nombre: 'GYM' }, { nombre: 'creatina' }, { nombre: 'minoxidin', tomas: 2 }], pagos: ['Eps ludfy', 'EPS', 'Miguel'] });
    const filas = [
      legado('rutina_aviso', '⏰ Recuerda: GYM. Responde 1 cuando lo hagas, 2 si no lo hiciste, 3 si lo harás más tarde', '05:30'),
      legado('rutina_aviso', '⏰ Recuerda: creatina. Responde 1 cuando lo hagas, 2 si no lo hiciste, 3 si lo harás más tarde', '08:00'),
      legado('rutina_aviso', '⏰ Recuerda: minoxidin (1 de 2). Responde 1 cuando lo hagas, 2 si no lo hiciste, 3 si lo harás más tarde', '08:00'),
      legado('pago_recordatorio', '🔔 *Eps ludfy* por $ 130.000 venció el 2026-12-04 y sigue pendiente.\n\n¿Lo pagaste?\n\n1️⃣ Sí, ya está pagado\n2️⃣ No, lo aplazaré', '08:00'),
      legado('pago_recordatorio', '🔔 *Miguel* por $ 200.000 venció el 2026-12-04 y sigue pendiente.\n\n¿Lo pagaste?', '08:00'),
      legado('recordatorio_15min', '🕐 *En 15 min:* Comprar ropa niños a las 3:00 pm', '14:45')
    ];
    return { i, filas };
  };
  await prueba('al reabrirse WhatsApp: UN mensaje "Tenías 5 avisos pendientes" con letras', async () => {
    const { filas } = real5dic();
    alas('19:38');
    const envios = await F.armarEnvios(filas, { [TEL]: U });
    const grupo = envios.filter(e => e.texto);
    assert.strictEqual(grupo.length, 1, 'un solo mensaje');
    assert.strictEqual(grupo[0].texto.split('\n\n')[0],
      '📋 Tenías 5 avisos pendientes:\nA) GYM\nB) creatina\nC) minoxidin (1 de 2)\nD) Pago Eps ludfy\nE) Pago Miguel');
    assert.ok(grupo[0].texto.includes('Responde: '), grupo[0].texto);
    assert.strictEqual(grupo[0].alertas.length, 5, 'el sid queda en los 5 avisos');
    assert.ok(!grupo[0].grupo.some(x => x.nombre === 'EPS'), '"Eps ludfy" no es el pago "EPS"');
    assert.deepStrictEqual(envios.filter(e => e.descartar).map(e => e.alertas[0].tipo), ['recordatorio_15min'], 'el "en 15 min" ya pasó');
    assert.ok(!envios.some(e => !e.texto && !e.descartar), 'nada sale suelto');
    alas('08:00');
  });
  await prueba('lo ya marcado (por la notificación) y las rutinas de otro día no se reenvían', async () => {
    const { i, filas } = real5dic();
    tablas.rutina_dias.find(d => d.rutina_id === i.GYM.rutina_id).estado = 'hecha';       // botón "Hecho" de la push
    tablas.payments.find(p => p.nombre === 'Miguel').status = 'pagado';
    tablas.rutina_dias.push({ rutina_id: i.creatina.rutina_id, user_id: U, fecha: '2026-12-04', toma: 1, estado: null });
    const ayer = porEnviar([{ ...i.creatina, fecha: '2026-12-04' }], { hora: '20:00' });
    ayer.created_at = iso('20:00', '2026-12-04');
    alas('19:38');
    const envios = await F.armarEnvios([...filas, ayer], { [TEL]: U });
    const grupo = envios.find(e => e.texto);
    assert.strictEqual(grupo.texto.split('\n\n')[0], '📋 Tenías 3 avisos pendientes:\nA) creatina\nB) minoxidin (1 de 2)\nC) Pago Eps ludfy');
    const fuera = envios.filter(e => e.descartar).map(e => e.alertas[0]);
    assert.deepStrictEqual(fuera.map(a => a.mensaje.slice(0, 16)).sort(),
      ['MENSAJE rutina_a', '⏰ Recuerda: GYM.', '🔔 *Miguel* por ', '🕐 *En 15 min:* '].sort());
    alas('08:00');
  });
  await prueba('un solo atrasado que sigue pendiente sale solo, con sus items guardados', async () => {
    const i = sembrar({ pagos: ['Eps ludfy'] });
    const f = legado('pago_recordatorio', '🔔 *Eps ludfy* por $ 130.000 venció el 2026-12-04 y sigue pendiente.', '08:00');
    alas('19:38');
    const [e] = await F.armarEnvios([f], { [TEL]: U });
    assert.deepStrictEqual([e.texto, e.grupo, e.items.map(x => x.id)], [null, null, [i['Eps ludfy'].id]]);
    alas('08:00');
  });
  await prueba('citar el aviso del pago (sin items) y responder 1: lo reconoce por su texto', async () => {
    const i = sembrar({ rutinas: [{ nombre: 'GYM' }], pagos: ['Eps ludfy', 'EPS'] });
    const f = enviado([], { sid: 'SMluffy', tipo: 'pago_recordatorio' });
    f.mensaje = '🔔 *Eps ludfy* por $ 130.000 venció el 2026-12-04 y sigue pendiente.\n\n¿Lo pagaste?';
    enviado([i.GYM], { sid: 'SMgym', hora: '08:01' });
    const r = await responder('1', 'SMluffy');
    assert.ok(r.texto.startsWith('✅ Pago Eps ludfy pagado'), r.texto);
    assert.strictEqual(tablas.payments.find(p => p.nombre === 'Eps ludfy').status, 'pagado');
    assert.strictEqual(tablas.payments.find(p => p.nombre === 'EPS').status, 'pendiente');
    assert.strictEqual(estadoRutina('GYM'), null, 'el GYM no se tocó');
  });
  await prueba('citar un mensaje que no está entre los avisos: se lee su texto en Twilio', async () => {
    const i = sembrar({ rutinas: [{ nombre: 'minoxidin', tomas: 2 }, { nombre: 'creatina' }] });
    const pedidos = [];
    const conTwilio = { ...deps, textoCitado: async sid => { pedidos.push(sid); return '🌙 Te falta marcar hoy:\n• creatina\n• minoxidin (2 de 2)'; } };
    const r = await F.responderAvisos(U, TEL, 'minoxidin 1', estado(), 'SMdesconocido', conTwilio);
    assert.deepStrictEqual(pedidos, ['SMdesconocido']);
    assert.ok(r.texto.startsWith('✅ minoxidin (2 de 2) hecho'), r.texto);
    assert.strictEqual(estadoRutina('minoxidin (2 de 2)'), 'hecha');
    assert.strictEqual(estadoRutina('minoxidin (1 de 2)'), null);
    assert.strictEqual(estadoRutina('creatina'), null);
    void i;
  });
  await prueba('citar el mensaje "Tenías N avisos" con A1 D1: marca esos y dice qué sigue', async () => {
    const { filas } = real5dic();
    alas('19:38');
    const [g] = (await F.armarEnvios(filas, { [TEL]: U })).filter(e => e.texto);
    for (const a of g.alertas) Object.assign(tablas.whatsapp_alerts.find(x => x.id === a.id), { estado: 'aceptado', twilio_sid: 'SMgrupo', grupo: g.grupo, ultimo_intento_at: iso('19:38') });
    alas('19:40');
    const r = await responder('A1 D1', 'SMgrupo');
    assert.ok(r.texto.startsWith('✅ GYM hecho · ✅ Pago Eps ludfy pagado · creatina, minoxidin (1 de 2) y Pago Miguel siguen pendientes'), r.texto);
    assert.ok(r.texto.includes('sigue'), r.texto);
    alas('08:00');
  });

  console.log(`\n${pasadas} pruebas pasaron${process.exitCode ? ' (HAY FALLOS)' : ''}.`);
})();
