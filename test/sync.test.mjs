import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { esDeChile, leerCambios } from '../src/aixm.mjs';
import { ClienteD1 } from '../src/d1.mjs';
import { ErrorFaa } from '../src/faa.mjs';
import { paso } from '../src/sync.mjs';

const fx = (n) => readFileSync(new URL(`./fixtures/${n}`, import.meta.url), 'utf8');
// Las muestras reales de la FAA son de EE. UU. y Filipinas: se «chilenizan» para la prueba.
const CARGA = fx('nms_initial_load_sample.xml').replaceAll('KZBW', 'SCEL').replaceAll('>ZBW<', '>SCEL<');
const CANCEL = fx('nms_cancel_sample.xml').replaceAll('RPHI', 'SCFZ');
const HORA = 3_600_000;
const T0 = Date.parse('2025-09-12T18:00:00Z'); // fecha de las muestras de la FAA

/** D1 falsa: SQLite en memoria detrás del mismo protocolo HTTP de Cloudflare. */
function d1Falsa() {
  const s = new DatabaseSync(':memory:');
  s.exec(fx('esquema.sql'));
  const llamadas = [];
  const fetch = async (_url, init) => {
    const { sql, params } = JSON.parse(init.body);
    llamadas.push(sql);
    const st = s.prepare(sql);
    const results = /^\s*SELECT/i.test(sql) ? st.all(...params) : (st.run(...params), []);
    return new Response(JSON.stringify({ success: true, result: [{ results }] }));
  };
  return { s, llamadas, db: new ClienteD1({ cuenta: 'c', base: 'b', token: 't', fetch }) };
}

function faaFalsa({ carga = CARGA, cambios = [] } = {}) {
  const pedidos = [];
  return {
    pedidos,
    async autorizar() {},
    async json(ruta, params, headers) {
      pedidos.push({ ruta, params, headers });
      if (ruta === '/v1/notams/il/INTERNATIONAL') return { status: 'Success', data: { url: '/v1/content/abc' } };
      if (ruta === '/v1/notams') return { status: 'Success', data: { aixm: cambios } };
      throw new Error(`ruta inesperada ${ruta}`);
    },
    urlContenido: (r) => `https://faa.test/nmsapi${r}`,
    async *descargar() {
      for (let i = 0; i < carga.length; i += 500) yield carga.slice(i, i + 500);
    },
  };
}

test('filtro de Chile: solo códigos OACI SC**', () => {
  assert.ok(esDeChile({ icao: 'SCEL', ubicacion: 'SCEL' }));
  assert.ok(esDeChile({ icao: '', ubicacion: 'SCFZ' }));
  assert.ok(!esDeChile({ icao: 'KZBW', ubicacion: 'ZBW' }));
  assert.ok(!esDeChile({ icao: 'SAEZ', ubicacion: 'SAEZ' }));
  assert.ok(!esDeChile({ icao: 'SCELX', ubicacion: '' }));
});

test('primera vuelta: carga completa INTERNATIONAL, guarda solo Chile y deja el cursor', async () => {
  const { s, db } = d1Falsa();
  const faa = faaFalsa();
  const r = await paso(faa, db, T0);
  assert.equal(r.tipo, 'COMPLETA');
  assert.equal(r.leidos, 2);
  assert.equal(r.chile, 1);
  assert.equal(faa.pedidos[0].ruta, '/v1/notams/il/INTERNATIONAL');
  assert.equal(faa.pedidos[0].headers.nmsResponseFormat, 'AIXM');
  const filas = s.prepare('SELECT icao, referencia, retirado FROM notams').all();
  assert.deepEqual(filas.map((f) => ({ ...f })), [{ icao: 'SCEL', referencia: 'BDR 04/221', retirado: null }]);
  const e = s.prepare('SELECT * FROM notam_sync').get();
  assert.equal(e.ultima_completa, new Date(T0).toISOString());
  assert.equal(e.vigentes, 1);
  assert.equal(e.ultimo_error, null);
  assert.ok(Date.parse(e.cursor) >= T0 - 23 * HORA && Date.parse(e.cursor) <= T0);
});

test('vueltas siguientes: solo cambios, y no reescribe lo que no cambió', async () => {
  const { s, db, llamadas } = d1Falsa();
  await paso(faaFalsa(), db, T0);
  const faa = faaFalsa({ cambios: [CANCEL] });
  const r = await paso(faa, db, T0 + 10 * 60_000);
  assert.equal(r.tipo, 'CAMBIOS');
  assert.equal(r.escritos, 1);
  assert.equal(faa.pedidos[0].ruta, '/v1/notams');
  assert.equal(faa.pedidos[0].params.classification, 'INTERNATIONAL');
  assert.match(faa.pedidos[0].params.lastUpdatedDate, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  const c = s.prepare("SELECT tipo, cancelado FROM notams WHERE icao = 'SCFZ'").get();
  assert.equal(c.tipo, 'R');
  assert.ok(c.cancelado);
  // El mismo cambio otra vez no escribe nada.
  const antes = llamadas.filter((q) => q.startsWith('INSERT')).length;
  const r2 = await paso(faaFalsa({ cambios: [CANCEL] }), db, T0 + 20 * 60_000);
  assert.equal(r2.escritos, 0);
  assert.equal(llamadas.filter((q) => q.startsWith('INSERT')).length, antes);
});

test('la carga completa del día siguiente retira lo que ya no viene', async () => {
  const { s, db } = d1Falsa();
  await paso(faaFalsa(), db, T0);
  await paso(faaFalsa({ cambios: [CANCEL] }), db, T0 + HORA);
  const r = await paso(faaFalsa(), db, T0 + 25 * HORA);
  assert.equal(r.tipo, 'COMPLETA');
  assert.equal(r.retirados, 1);
  assert.ok(s.prepare("SELECT retirado FROM notams WHERE icao = 'SCFZ'").get().retirado);
  assert.equal(s.prepare("SELECT retirado FROM notams WHERE icao = 'SCEL'").get().retirado, null);
});

test('si la carga trae NOTAM pero ninguno de Chile, no retira nada', async () => {
  const { s, db } = d1Falsa();
  await paso(faaFalsa(), db, T0);
  await assert.rejects(paso(faaFalsa({ carga: fx('nms_initial_load_sample.xml') }), db, T0 + 25 * HORA), /ninguno de Chile/);
  assert.equal(s.prepare('SELECT COUNT(*) n FROM notams WHERE retirado IS NULL').get().n, 1);
  assert.match(s.prepare('SELECT ultimo_error FROM notam_sync').get().ultimo_error, /ninguno de Chile/);
});

test('una carga completa fallida no se reintenta antes de 24 h (límite de la FAA)', async () => {
  const { s, db } = d1Falsa();
  const mala = faaFalsa();
  mala.descargar = async function* () {
    throw new Error('corte de red');
  };
  await assert.rejects(paso(mala, db, T0), /corte de red/);
  const e = s.prepare('SELECT intento_completa, error_en FROM notam_sync').get();
  assert.equal(e.intento_completa, new Date(T0).toISOString());
  const faa = faaFalsa();
  const r = await paso(faa, db, T0 + HORA);
  assert.equal(r.tipo, 'ESPERA');
  assert.equal(faa.pedidos.length, 0);
  assert.equal((await paso(faaFalsa(), db, T0 + 24 * HORA)).tipo, 'COMPLETA');
});

function sinToken(pasajero = true) {
  const faa = faaFalsa();
  faa.autorizar = async () => {
    throw Object.assign(new ErrorFaa('token HTTP 403'), { pasajero });
  };
  return faa;
}
const MIN = 60_000;

test('si falla el token, la carga completa no cuenta como intentada y se repite en la vuelta siguiente', async () => {
  const { s, db } = d1Falsa();
  await paso(faaFalsa(), db, T0);
  await paso(faaFalsa(), db, T0 + 12 * HORA);
  await paso(faaFalsa(), db, T0 + 24 * HORA - 10 * MIN);
  const r = await paso(sinToken(), db, T0 + 24 * HORA);
  assert.equal(r.tipo, 'OMITIDA');
  assert.equal(s.prepare('SELECT intento_completa i FROM notam_sync').get().i, new Date(T0).toISOString());
  assert.equal((await paso(faaFalsa(), db, T0 + 24 * HORA + 10 * MIN)).tipo, 'COMPLETA');
});

test('un token fallido pasa sin error solo si la copia tiene menos de 30 minutos', async () => {
  const { s, db } = d1Falsa();
  await assert.rejects(paso(sinToken(), db, T0), /403/); // nunca hubo copia
  await paso(faaFalsa(), db, T0);
  assert.equal((await paso(sinToken(), db, T0 + 10 * MIN)).tipo, 'OMITIDA');
  assert.match(s.prepare('SELECT ultimo_error e FROM notam_sync').get().e, /403/);
  assert.equal((await paso(sinToken(), db, T0 + 20 * MIN)).tipo, 'OMITIDA');
  await assert.rejects(paso(sinToken(), db, T0 + 30 * MIN), /403/);
  // Cuenta la hora al terminar los reintentos, no la del comienzo.
  await assert.rejects(paso(sinToken(), db, T0 + 29 * MIN, 24, () => T0 + 31 * MIN), /403/);
});

test('las credenciales malas y los errores de las consultas fallan siempre', async () => {
  const { db } = d1Falsa();
  await paso(faaFalsa(), db, T0);
  await assert.rejects(paso(sinToken(false), db, T0 + 10 * MIN), /403/);
  const mala = faaFalsa();
  mala.json = async () => {
    throw Object.assign(new ErrorFaa('token en plena consulta'), { pasajero: true });
  };
  await assert.rejects(paso(mala, db, T0 + 10 * MIN), /plena consulta/);
});

test('limpia lo vencido hace más de 3 días y conserva lo vigente', async () => {
  const { s, db } = d1Falsa();
  await paso(faaFalsa(), db, T0);
  s.prepare("INSERT INTO notams (nms_id, icao, ubicacion, referencia, tipo, clasificacion, hasta, horario, texto, huella, guardado) VALUES ('viejo', 'SCIE', 'SCIE', 'A0001/25', 'N', 'INTL', ?, '', 'x', 'h', 'g')").run(new Date(T0 - 4 * 24 * HORA).toISOString());
  await paso(faaFalsa(), db, T0 + 25 * HORA);
  assert.deepEqual(s.prepare('SELECT icao FROM notams').all().map((f) => f.icao), ['SCEL']);
});

test('un término estimado (EST) ya pasado se conserva mientras la FAA lo siga entregando', async () => {
  for (const [estimado, quedan] of [[1, 1], [0, 0]]) {
    const { s, db } = d1Falsa();
    await paso(faaFalsa(), db, T0);
    s.prepare('UPDATE notams SET hasta = ?, hasta_estimado = ?').run(new Date(T0 - 4 * 24 * HORA).toISOString(), estimado);
    await paso(faaFalsa(), db, T0 + 25 * HORA);
    assert.equal(s.prepare('SELECT COUNT(*) n FROM notams').get().n, quedan);
  }
});

test('el lector de cambios rechaza respuestas sin éxito', () => {
  assert.throws(() => leerCambios({ status: 'Failure', message: 'x' }));
});

test('un reemplazo vencido no se borra mientras siga guardado el NOTAM que reemplaza', async () => {
  const aviso = (id, numero, tipo, texto, fin, icao = 'SCEL') =>
    `<m:AIXMBasicMessage xmlns:m="m" id="NMS_ID_${id}"><EventTimeSlice><NOTAM><series>A</series><number>${numero}</number><year>2026</year><type>${tipo}</type><effectiveStart>202612010000</effectiveStart><effectiveEnd>${fin}</effectiveEnd><text>${texto}</text><location>${icao}</location></NOTAM></EventTimeSlice></m:AIXMBasicMessage>`;
  const viejo = aviso(1, 201, 'N', 'A0201/26 NOTAMN RWY CLSD', 'PERM');
  const todos = [
    viejo,
    aviso(2, 202, 'R', 'A0202/26 NOTAMR A0201/26 RWY CLSD', '202612020000'),
    aviso(3, 203, 'N', 'A0203/26 NOTAMN TWY CLSD', '202612020000'),
    // La misma referencia en otro aeródromo no cuenta: este reemplazo sí se borra.
    aviso(4, 204, 'R', 'A0204/26 NOTAMR A0201/26 TWY CLSD', '202612020000', 'SCTB'),
  ];
  const { s, db } = d1Falsa();
  const inicio = Date.parse('2026-12-01T00:00:00Z');
  const dia = async (n, avisos) => {
    await paso(faaFalsa({ carga: `<c>${avisos.join('')}</c>` }), db, inicio + n * 24 * HORA);
    return s.prepare('SELECT referencia FROM notams ORDER BY referencia').all().map((f) => f.referencia);
  };
  const otro = aviso(9, 209, 'N', 'A0209/26 NOTAMN ILS U/S', 'PERM');
  assert.equal((await dia(0, todos)).length, 4);
  assert.deepEqual(await dia(6, [viejo]), ['A0201/26', 'A0202/26']);
  assert.deepEqual(await dia(30, [viejo]), ['A0201/26', 'A0202/26']);
  // Cuando la FAA deja de entregar el anterior, se van los dos.
  await dia(31, [otro]);
  await dia(35, [otro]);
  assert.deepEqual(await dia(36, [otro]), ['A0209/26']);
});
