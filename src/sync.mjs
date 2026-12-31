/**
 * Una vuelta de la copia de NOTAM de Chile (la corre GitHub Actions cada 10 minutos).
 *
 * La FAA limita la NMS-API en producción: una consulta de cambios cada 3 minutos y
 * una carga completa cada 24 horas. Por eso:
 * - carga completa (`/v1/notams/il/INTERNATIONAL`, donde va Chile) solo si pasaron 24 h desde el último INTENTO
 *   (aunque haya fallado: reintentar antes arriesga el bloqueo de las claves);
 * - el resto de las vueltas, solo cambios (`/v1/notams?lastUpdatedDate=…`, máx. 24 h atrás).
 * De lo que llega se guarda solo lo de Chile, y solo se reescribe lo que cambió
 * (huella SHA-256): la base gratuita de D1 admite 100.000 escrituras al día.
 */
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { esDeChile, leerCambios, lectorAixm } from './aixm.mjs';
import { ClienteD1, guardar } from './d1.mjs';
import { ClienteFaa } from './faa.mjs';

const HORA = 3_600_000;
const DELTA_MAX = 23 * HORA; // la consulta de cambios no puede ir más de 24 h atrás
const TRASLAPE = 5 * 60_000; // margen por lo modificado mientras se generaba la carga completa
const ATRASO_MAX = 30 * 60_000; // desde aquí la app avisa que la copia está atrasada: la vuelta debe fallar
const LIMPIAR = 3 * 24 * HORA; // lo vencido (término firme), cancelado o retirado se borra a los 3 días (ver la excepción de los reemplazos)

const iso = (ms) => new Date(ms).toISOString();
const fechaFaa = (ms) => iso(ms).replace(/\.\d{3}Z$/, 'Z');
const ms = (v) => (v ? Date.parse(v) : NaN);

const CAMPOS = ['icao', 'ubicacion', 'referencia', 'tipo', 'clasificacion', 'emitido', 'desde', 'hasta', 'hasta_estimado', 'horario', 'texto', 'actualizado', 'cancelado'];
export const huella = (f) => createHash('sha256').update(JSON.stringify(CAMPOS.map((c) => f[c] ?? null))).digest('hex');

function preparar(filas, ahora) {
  // Si un mismo NOTAM viene dos veces, vale la última versión.
  const porId = new Map();
  for (const f of filas) if (esDeChile(f)) porId.set(f.nms_id, { ...f, huella: huella(f), guardado: iso(ahora) });
  return [...porId.values()];
}

/** Solo lo nuevo o distinto de lo guardado (o lo que estaba retirado). */
async function soloCambios(db, filas) {
  const guardadas = new Map();
  for (let i = 0; i < filas.length; i += 90) {
    const ids = filas.slice(i, i + 90).map((f) => f.nms_id);
    const r = await db.consultar(`SELECT nms_id, huella, retirado FROM notams WHERE nms_id IN (${ids.map(() => '?').join(', ')})`, ids);
    for (const x of r) guardadas.set(x.nms_id, x);
  }
  return filas.filter((f) => {
    const g = guardadas.get(f.nms_id);
    return !g || g.huella !== f.huella || g.retirado !== null;
  });
}

async function cargaCompleta(faa, db, ahora) {
  await db.consultar('UPDATE notam_sync SET intento_completa = ? WHERE id = 1', [iso(ahora)]);
  // Los NOTAM de Chile son de clasificación INTERNATIONAL: su archivo es mucho menor que el mundial.
  const p = await faa.json('/v1/notams/il/INTERNATIONAL', { allowRedirect: 'false' }, { nmsResponseFormat: 'AIXM' });
  const url = faa.urlContenido(p?.data?.url);
  const leidas = [];
  let total = 0;
  const lector = lectorAixm((f) => {
    total++;
    if (esDeChile(f)) leidas.push(f);
  });
  for await (const trozo of faa.descargar(url)) lector.escribir(trozo);
  const marca = lector.fin();
  if (total === 0) throw new Error('La carga completa no trajo ningún NOTAM: no se retira nada.');

  const filas = preparar(leidas, ahora);
  const activas = await db.consultar('SELECT nms_id FROM notams WHERE retirado IS NULL');
  if (filas.length === 0 && activas.length > 0) throw new Error(`La carga completa trajo ${total} NOTAM y ninguno de Chile: no se retira nada.`);
  const cambiadas = await soloCambios(db, filas);
  await guardar(db, cambiadas);
  // Lo que no vino en la carga completa ya no está vigente.
  const vinieron = new Set(filas.map((f) => f.nms_id));
  const retirar = activas.map((x) => x.nms_id).filter((id) => !vinieron.has(id));
  for (let i = 0; i < retirar.length; i += 90) {
    const ids = retirar.slice(i, i + 90);
    await db.consultar(`UPDATE notams SET retirado = ? WHERE nms_id IN (${ids.map(() => '?').join(', ')})`, [iso(ahora), ...ids]);
  }
  // Un término estimado (EST) no vence solo: se borra cuando la FAA deja de entregarlo o lo cancelan.
  const limite = iso(ahora - LIMPIAR);
  // Un NOTAMR o NOTAMC se conserva mientras siga guardado el que reemplaza o cancela: la app lo
  // necesita para no volver a mostrar el anterior si la FAA todavía lo entrega.
  await db.consultar(
    `DELETE FROM notams
     WHERE ((hasta IS NOT NULL AND hasta_estimado = 0 AND hasta < ?) OR (retirado IS NOT NULL AND retirado < ?) OR (cancelado IS NOT NULL AND cancelado < ?))
       AND NOT (tipo IN ('R', 'C') AND EXISTS (
         SELECT 1 FROM notams AS v WHERE v.icao = notams.icao AND v.referencia <> '' AND v.referencia <> notams.referencia AND instr(notams.texto, v.referencia) > 0))`,
    [limite, limite, limite],
  );
  const generada = Number.isNaN(ms(marca)) ? ahora : Math.min(ms(marca), ahora);
  await db.consultar('UPDATE notam_sync SET ultima_completa = ?, ultimo_ok = ?, cursor = ?, ultimo_error = NULL, vigentes = ? WHERE id = 1', [
    iso(ahora),
    iso(ahora),
    iso(Math.max(generada - TRASLAPE, ahora - DELTA_MAX)),
    filas.length,
  ]);
  return { tipo: 'COMPLETA', leidos: total, chile: filas.length, escritos: cambiadas.length, retirados: retirar.length };
}

async function cambios(faa, db, estado, ahora) {
  const desde = Math.max(ms(estado.cursor), ahora - DELTA_MAX);
  const p = await faa.json('/v1/notams', { classification: 'INTERNATIONAL', lastUpdatedDate: fechaFaa(desde) }, { nmsResponseFormat: 'AIXM' });
  const todas = leerCambios(p);
  const filas = preparar(todas, ahora);
  const cambiadas = await soloCambios(db, filas);
  await guardar(db, cambiadas);
  await db.consultar('UPDATE notam_sync SET cursor = ?, ultimo_ok = ?, ultimo_error = NULL WHERE id = 1', [iso(ahora - 30_000), iso(ahora)]);
  return { tipo: 'CAMBIOS', leidos: todas.length, chile: filas.length, escritos: cambiadas.length };
}

/**
 * Una vuelta: carga completa si toca, si no, cambios. Registra el error y lo vuelve a lanzar.
 * Única excepción: si solo falló el token por algo pasajero y la copia tiene menos de 30 minutos,
 * devuelve OMITIDA (la vuelta siguiente se pone al día). Todo otro error se lanza siempre.
 * `reloj` da la hora al fallar: los reintentos del token tardan más de un minuto.
 */
export async function paso(faa, db, ahora = Date.now(), reintentoHoras = 24, reloj = () => ahora) {
  const [estado] = await db.consultar('SELECT * FROM notam_sync WHERE id = 1');
  if (!estado) throw new Error('Falta la fila de notam_sync: corra la migración 0003 de ARTHEX Trace.');
  let conToken = false;
  try {
    const tocaCompleta = !estado.ultima_completa || ahora - ms(estado.ultima_completa) >= 24 * HORA || !estado.cursor || ahora - ms(estado.cursor) > DELTA_MAX;
    const puedeCompleta = !estado.intento_completa || ahora - ms(estado.intento_completa) >= reintentoHoras * HORA;
    const completa = tocaCompleta && puedeCompleta;
    if (completa || (estado.cursor && ahora - ms(estado.cursor) <= DELTA_MAX)) {
      // Primero el token: si falla, la carga completa NO se anota como intentada y la
      // vuelta siguiente la repite, en vez de esperar 24 horas.
      await faa.autorizar();
      conToken = true;
      return completa ? await cargaCompleta(faa, db, ahora) : await cambios(faa, db, estado, ahora);
    }
    return { tipo: 'ESPERA', motivo: 'La última carga completa falló y la FAA admite una cada 24 horas: se reintenta cuando se cumpla el plazo.' };
  } catch (e) {
    const msj = String(e?.message ?? e).slice(0, 500);
    await db.consultar('UPDATE notam_sync SET ultimo_error = ?, error_en = ? WHERE id = 1', [msj, iso(ahora)]).catch(() => undefined);
    if (!conToken && e?.pasajero && reloj() - ms(estado.ultimo_ok) < ATRASO_MAX) return { tipo: 'OMITIDA', motivo: msj };
    throw e;
  }
}

async function principal() {
  const env = process.env;
  const faa = new ClienteFaa({
    base: env.NMS_BASE_URL || 'https://api-nms.aim.faa.gov/nmsapi',
    auth: env.NMS_AUTH_URL || 'https://api-nms.aim.faa.gov/v1/auth/token',
    id: env.FAA_CLIENT_ID,
    secreto: env.FAA_CLIENT_SECRET,
  });
  const db = new ClienteD1({ cuenta: env.CF_ACCOUNT_ID, base: env.D1_DATABASE_ID, token: env.CF_API_TOKEN });
  const r = await paso(faa, db, Date.now(), Number(env.NMS_REINTENTO_HORAS) || 24, Date.now);
  if (r.tipo === 'OMITIDA') console.log(`::warning::${r.motivo} La copia sigue al día: se repite en la vuelta siguiente.`);
  console.log(JSON.stringify(r));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  principal().catch((e) => {
    console.error(`Error: ${e?.message ?? e}`);
    process.exit(1);
  });
}
