/**
 * Cliente de la FAA NMS-API: OAuth2 client credentials, JSON con tope de tamaño y
 * descarga en streaming de la carga completa (posiblemente gzip).
 * Mismas reglas que el cliente de ARTHEX CORE (nms.py).
 */
import { createGunzip } from 'node:zlib';
import { Readable } from 'node:stream';

const JSON_MAX = 32 * 1024 * 1024;
const DESCARGA_MAX = 1024 * 1024 * 1024; // 1 GB comprimido o no
const ESPERA_MIN = 1100; // ms entre llamadas (preproducción admite 1 por segundo)
// El servicio de token de la FAA responde a veces 403 (o 429/5xx) con credenciales
// válidas: la vuelta siguiente funciona. Se reintenta solo el token, tras estas esperas.
const ESPERAS_TOKEN = [20_000, 60_000];
const TRANSITORIO = (s) => s === 403 || s === 429 || s >= 500;

export class ErrorFaa extends Error {
  /** true si el token falló por algo transitorio (403, 429, 5xx, sin conexión): aún no se consultó nada. */
  pasajero = false;
}

export class ClienteFaa {
  /** @param {{base: string, auth?: string, id: string, secreto: string, fetch?: typeof fetch, esperasToken?: number[], dormir?: (ms: number) => Promise<void>}} c */
  constructor(c) {
    const u = new URL(c.base);
    if (u.protocol !== 'https:') throw new ErrorFaa('NMS_BASE_URL debe ser https.');
    if (!c.id || !c.secreto) throw new ErrorFaa('Faltan FAA_CLIENT_ID o FAA_CLIENT_SECRET.');
    this.base = c.base.replace(/\/+$/, '');
    this.origen = u.origin;
    this.auth = c.auth || `${this.origen}/v1/auth/token`;
    this.id = c.id;
    this.secreto = c.secreto;
    this.fetch = c.fetch ?? globalThis.fetch;
    this.esperasToken = c.esperasToken ?? ESPERAS_TOKEN;
    this.dormir = c.dormir ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.token = null;
    this.vence = 0;
    this.ultima = 0;
  }

  async #llamar(url, init) {
    const espera = this.ultima + ESPERA_MIN - Date.now();
    if (espera > 0) await new Promise((r) => setTimeout(r, espera));
    this.ultima = Date.now();
    try {
      return await this.fetch(url, { ...init, signal: AbortSignal.timeout(init?.timeout ?? 60_000) });
    } catch {
      throw new ErrorFaa('No se pudo conectar con la NMS-API.');
    }
  }

  /** Pide el token (o reusa el vigente). No cuenta para los límites de las consultas. */
  async autorizar() {
    if (this.token && Date.now() < this.vence) return this.token;
    let r;
    for (let i = 0; ; i++) {
      let fallo = null;
      r = null;
      try {
        r = await this.#llamar(this.auth, {
          method: 'POST',
          headers: {
            Authorization: `Basic ${Buffer.from(`${this.id}:${this.secreto}`).toString('base64')}`,
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json',
          },
          body: 'grant_type=client_credentials',
        });
      } catch (e) {
        fallo = e; // sin conexión: también es transitorio
      }
      const transitorio = fallo !== null || !r.ok && TRANSITORIO(r.status);
      if (!transitorio || i >= this.esperasToken.length) {
        if (fallo) {
          fallo.pasajero = true;
          throw fallo;
        }
        break;
      }
      const espera = this.esperasToken[i];
      console.warn(`Aviso: el token de la NMS-API falló (${fallo ? 'sin conexión' : `HTTP ${r.status}`}); se reintenta en ${Math.round(espera / 1000)} s.`);
      await this.dormir(espera);
    }
    if (!r.ok) {
      const e = new ErrorFaa(`La FAA rechazó las credenciales de la NMS-API (HTTP ${r.status}).`);
      e.pasajero = TRANSITORIO(r.status);
      throw e;
    }
    let d;
    try {
      d = await r.json();
    } catch {
      throw new ErrorFaa('La NMS-API no entregó un token legible.');
    }
    if (!d?.access_token) throw new ErrorFaa('La NMS-API no entregó un token de acceso.');
    this.token = d.access_token;
    // Se renueva un minuto antes de que venza.
    this.vence = Date.now() + Math.max((Number(d.expires_in) || 0) - 60, 60) * 1000;
    return this.token;
  }

  async #pedir(url, headers = {}, timeout) {
    for (const intento of [1, 2]) {
      const r = await this.#llamar(url, {
        headers: { Authorization: `Bearer ${await this.autorizar()}`, Accept: 'application/json', 'User-Agent': 'ARTHEX-Trace-NOTAM/1', ...headers },
        timeout,
      });
      if (r.status === 401 && intento === 1) {
        // Token vencido antes de lo previsto: se pide otro una vez.
        this.token = null;
        continue;
      }
      if (!r.ok) throw new ErrorFaa(`La NMS-API respondió HTTP ${r.status}.`);
      return r;
    }
    throw new ErrorFaa('La NMS-API rechazó el token de acceso.');
  }

  async json(ruta, params = {}, headers = {}) {
    const q = new URLSearchParams(params).toString();
    const r = await this.#pedir(`${this.base}${ruta}${q ? `?${q}` : ''}`, headers);
    const cuerpo = Buffer.from(await r.arrayBuffer());
    if (cuerpo.length > JSON_MAX) throw new ErrorFaa('La respuesta de la NMS-API excede el tamaño permitido.');
    try {
      return JSON.parse(cuerpo.toString('utf8'));
    } catch {
      throw new ErrorFaa('La NMS-API entregó una respuesta que no es JSON.');
    }
  }

  /** La ruta del archivo de la carga completa debe quedar en el mismo dominio. */
  urlContenido(rel) {
    if (typeof rel !== 'string' || !rel) throw new ErrorFaa('La NMS-API no entregó la ruta del archivo.');
    let url;
    if (/^https?:\/\//.test(rel)) url = rel;
    else if (rel.startsWith('/nmsapi/')) url = this.origen + rel;
    else if (rel.startsWith('/')) url = this.base + rel;
    else throw new ErrorFaa('La NMS-API entregó una ruta de archivo inválida.');
    const u = new URL(url);
    if (u.host !== new URL(this.origen).host || u.protocol !== 'https:') throw new ErrorFaa('La NMS-API entregó un archivo fuera de su dominio.');
    return url;
  }

  /** Descarga en streaming y entrega el texto por trozos (descomprime gzip si viene). */
  async *descargar(url) {
    const r = await this.#pedir(url, { Accept: '*/*' }, 600_000);
    if (!r.body) throw new ErrorFaa('La carga completa llegó vacía.');
    let total = 0;
    const limitado = async function* (cuerpo) {
      for await (const trozo of cuerpo) {
        total += trozo.length;
        if (total > DESCARGA_MAX) throw new ErrorFaa('La carga completa excede el tamaño permitido.');
        yield trozo;
      }
    };
    const fuente = Readable.from(limitado(r.body));
    // Se mira el primer trozo para saber si viene comprimido.
    const it = fuente[Symbol.asyncIterator]();
    const primero = await it.next();
    if (primero.done) return;
    const resto = (async function* () {
      yield primero.value;
      for (;;) {
        const n = await it.next();
        if (n.done) return;
        yield n.value;
      }
    })();
    if (primero.value[0] === 0x50 && primero.value[1] === 0x4b) throw new ErrorFaa('La carga completa llegó en ZIP: este programa solo lee gzip o XML.');
    const gzip = primero.value[0] === 0x1f && primero.value[1] === 0x8b;
    const flujo = gzip ? Readable.from(resto).pipe(createGunzip()) : Readable.from(resto);
    const dec = new TextDecoder('utf-8');
    for await (const t of flujo) yield dec.decode(t, { stream: true });
    const final = dec.decode();
    if (final) yield final;
  }
}
