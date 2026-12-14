/**
 * Cliente mínimo de la API HTTP de Cloudflare D1 (la base «trace-app» de ARTHEX Trace).
 * Necesita un token de API con permiso «D1: Edit» SOLO sobre esa cuenta.
 * D1 admite hasta 100 parámetros por consulta: las inserciones van en lotes.
 */
export class ErrorD1 extends Error {}

export class ClienteD1 {
  /** @param {{cuenta: string, base: string, token: string, fetch?: typeof fetch, api?: string}} c */
  constructor(c) {
    if (!c.cuenta || !c.base || !c.token) throw new ErrorD1('Faltan CF_ACCOUNT_ID, D1_DATABASE_ID o CF_API_TOKEN.');
    this.url = `${c.api ?? 'https://api.cloudflare.com/client/v4'}/accounts/${c.cuenta}/d1/database/${c.base}/query`;
    this.token = c.token;
    this.fetch = c.fetch ?? globalThis.fetch;
  }

  /** Una consulta con parámetros → filas. */
  async consultar(sql, params = []) {
    let r;
    try {
      r = await this.fetch(this.url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ sql, params }),
        signal: AbortSignal.timeout(60_000),
      });
    } catch {
      throw new ErrorD1('No se pudo conectar con Cloudflare D1.');
    }
    let d = null;
    try {
      d = await r.json();
    } catch {
      // sin JSON
    }
    if (!r.ok || !d?.success) {
      const m = d?.errors?.map((e) => e.message).join('; ') || `HTTP ${r.status}`;
      throw new ErrorD1(`D1 rechazó la consulta: ${m}`);
    }
    return d.result?.[0]?.results ?? [];
  }
}

export const COLUMNAS = ['nms_id', 'icao', 'ubicacion', 'referencia', 'tipo', 'clasificacion', 'emitido', 'desde', 'hasta', 'hasta_estimado', 'horario', 'texto', 'actualizado', 'cancelado', 'huella', 'guardado'];
const POR_LOTE = Math.floor(100 / COLUMNAS.length); // 6 filas por consulta

/** Inserta o actualiza por nms_id. Lo que llega deja de estar retirado. */
export async function guardar(db, filas) {
  for (let i = 0; i < filas.length; i += POR_LOTE) {
    const lote = filas.slice(i, i + POR_LOTE);
    const marcas = lote.map(() => `(${COLUMNAS.map(() => '?').join(', ')}, NULL)`).join(', ');
    const sets = COLUMNAS.filter((c) => c !== 'nms_id').map((c) => `${c} = excluded.${c}`).join(', ');
    await db.consultar(
      `INSERT INTO notams (${COLUMNAS.join(', ')}, retirado) VALUES ${marcas} ON CONFLICT(nms_id) DO UPDATE SET ${sets}, retirado = NULL`,
      lote.flatMap((f) => COLUMNAS.map((c) => f[c] ?? null)),
    );
  }
}
