/**
 * Lector de NOTAM en AIXM 5.1 (formato de la FAA NMS-API).
 *
 * Mismas reglas que el lector de ARTHEX CORE (backend/apps/trace/nms.py), ya
 * probado contra el ambiente de prueba de la FAA. Lee en streaming: la carga
 * completa trae los NOTAM del mundo entero y no se carga entera en memoria;
 * solo se arma un árbol pequeño por cada AIXMBasicMessage.
 *
 * Seguridad: se rechaza cualquier DOCTYPE (sin entidades, sin expansión).
 */
import { SaxesParser } from 'saxes';

const CANCELA = new Set(['canceled', 'cancelationdate', 'cancellationdate']);

/** Nodo mínimo: nombre local, atributos por nombre local, hijos y texto. */
function nodo(nombre, attrs) {
  return { nombre, attrs, hijos: [], texto: '' };
}
function* recorrer(n) {
  yield n;
  for (const h of n.hijos) yield* recorrer(h);
}
const hijo = (n, nombre) => n?.hijos.find((h) => h.nombre === nombre) ?? null;
const primero = (n, nombre) => {
  if (!n) return null;
  for (const x of recorrer(n)) if (x.nombre === nombre) return x;
  return null;
};
/** Texto propio y de los descendientes (formattedText trae un <html:div>). */
function textoTodo(n) {
  let t = n.texto;
  for (const h of n.hijos) t += textoTodo(h);
  return t;
}
const texto = (n, nombre) => {
  const h = n ? hijo(n, nombre) : null;
  return h ? textoTodo(h).trim() : '';
};

/** ISO 8601 → ISO normalizado, o null. */
export function aIso(v) {
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** «202508210234», «202510012359EST», «PERM» o ISO 8601 → [ISO | null, estimada]. */
export function horaNotam(v) {
  let s = String(v ?? '').trim().toUpperCase();
  if (!s || s === 'PERM') return [null, false];
  const estimada = s.endsWith('EST');
  if (estimada) s = s.slice(0, -3).trim();
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(s);
  if (m) {
    const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]));
    const valida = d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3] && +m[4] < 24 && +m[5] < 60;
    return [valida ? d.toISOString() : null, estimada];
  }
  return [aIso(s), estimada];
}

function referencia(notam, simple) {
  const serie = texto(notam, 'series');
  const numero = texto(notam, 'number');
  const anio = texto(notam, 'year');
  if (serie && /^\d+$/.test(numero) && anio.length >= 2) return `${serie}${String(+numero).padStart(4, '0')}/${anio.slice(-2)}`;
  // Formato doméstico de EE. UU.: «!STL 08/430 8WC …» → «STL 08/430».
  const t = simple.split(/\s+/);
  if (t.length >= 2 && t[0].startsWith('!') && /^\d{2}\/\d+$/.test(t[1])) return `${t[0].slice(1)} ${t[1]}`;
  return numero && anio ? `${numero}/${anio}` : numero;
}

/** Un AIXMBasicMessage (árbol) → fila de NOTAM, o null si no es un NOTAM. */
export function leerMensaje(msg) {
  const m = /^NMS_ID_(\d{1,20})$/.exec(msg.attrs.id ?? '');
  const evento = primero(msg, 'EventTimeSlice');
  const notam = evento ? primero(evento, 'NOTAM') : null;
  if (!m || !notam) return null;
  const trad = {};
  for (const x of recorrer(notam)) {
    if (x.nombre !== 'NOTAMTranslation') continue;
    const tipo = texto(x, 'type').toUpperCase().replace(/^OTHER:/, '');
    const cuerpo = texto(x, 'formattedText') || texto(x, 'simpleText');
    if (tipo && cuerpo) trad[tipo] = cuerpo;
  }
  const simple = trad.LOCAL_FORMAT ?? '';
  const cuerpo = (trad.ICAO || simple || texto(notam, 'text'))
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .join('\n')
    .trim();
  if (!cuerpo) return null;
  const ext = primero(evento, 'EventExtension');
  const [desde] = horaNotam(texto(notam, 'effectiveStart'));
  const [hasta, estimada] = horaNotam(texto(notam, 'effectiveEnd'));
  // La FAA marca la cancelación en la extensión: <fnse:canceled>fecha</fnse:canceled>.
  let cancelado = null;
  for (const x of recorrer(evento)) {
    if (CANCELA.has(x.nombre.toLowerCase())) {
      const t = textoTodo(x).trim();
      if (t) cancelado = aIso(t);
    }
  }
  const ubicacion = texto(notam, 'location').toUpperCase().slice(0, 8);
  let icao = ext ? texto(ext, 'icaoLocation').toUpperCase().slice(0, 8) : '';
  if (!icao && ubicacion.length === 4) icao = ubicacion;
  return {
    nms_id: m[1],
    icao: icao || ubicacion,
    ubicacion,
    referencia: referencia(notam, simple).slice(0, 64),
    tipo: texto(notam, 'type').toUpperCase().slice(0, 1),
    clasificacion: (ext ? texto(ext, 'classification') : '').slice(0, 16),
    emitido: aIso(texto(notam, 'issued')),
    desde,
    hasta,
    hasta_estimado: estimada ? 1 : 0,
    horario: texto(notam, 'schedule').slice(0, 250),
    texto: cuerpo.slice(0, 8000),
    actualizado: ext ? aIso(texto(ext, 'lastUpdated')) : null,
    cancelado,
  };
}

/**
 * Lector en streaming. `escribir(trozo)` recibe texto; cada NOTAM leído se entrega
 * a `alLeer(fila)`. `fin()` cierra y devuelve el timeStamp de la colección, si venía.
 */
export function lectorAixm(alLeer) {
  const p = new SaxesParser({ xmlns: true });
  const pila = [];
  let mensaje = null;
  let marcaTiempo = null;
  p.on('doctype', () => {
    throw new Error('AIXM con DOCTYPE: rechazado');
  });
  p.on('opentag', (t) => {
    const attrs = {};
    for (const a of Object.values(t.attributes)) attrs[a.local] = a.value;
    if (!mensaje && t.local === 'FeatureCollection' && attrs.timeStamp) marcaTiempo = aIso(attrs.timeStamp);
    if (!mensaje && t.local !== 'AIXMBasicMessage') return;
    const n = nodo(t.local, attrs);
    if (!mensaje) mensaje = n;
    else pila.at(-1).hijos.push(n);
    pila.push(n);
  });
  p.on('text', (s) => {
    if (pila.length) pila.at(-1).texto += s;
  });
  p.on('cdata', (s) => {
    if (pila.length) pila.at(-1).texto += s;
  });
  p.on('closetag', () => {
    if (!pila.length) return;
    const n = pila.pop();
    if (n === mensaje) {
      mensaje = null;
      const fila = leerMensaje(n);
      if (fila) alLeer(fila);
    }
  });
  p.on('error', (e) => {
    throw e;
  });
  return {
    escribir: (trozo) => p.write(trozo),
    fin: () => {
      p.close();
      return marcaTiempo;
    },
  };
}

/** Lee un documento completo (un mensaje de cambios o un archivo pequeño). */
export function leerDocumento(xml) {
  const filas = [];
  const l = lectorAixm((f) => filas.push(f));
  l.escribir(xml);
  const marca = l.fin();
  return { filas, marcaTiempo: marca };
}

/** Respuesta JSON de /v1/notams con nmsResponseFormat: AIXM → filas. */
export function leerCambios(payload) {
  if (!payload || typeof payload !== 'object' || String(payload.status ?? '').toLowerCase() !== 'success') throw new Error('La FAA respondió con un error.');
  const items = payload.data?.aixm ?? [];
  if (!Array.isArray(items)) throw new Error('La FAA entregó un formato inesperado.');
  const filas = [];
  for (const raw of items) if (typeof raw === 'string') filas.push(...leerDocumento(raw).filas);
  return filas;
}

/** Solo Chile: aeródromos y FIR con indicador OACI que empieza con SC. */
export const esDeChile = (f) => /^SC[A-Z0-9]{2}$/.test(f.icao) || /^SC[A-Z0-9]{2}$/.test(f.ubicacion);
