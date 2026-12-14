-- ARTHEX Trace: copia local de NOTAM de Chile (FAA NMS-API).
-- La llena el programa arthex-notam-sync (GitHub Actions) por la API HTTP de D1; la app solo lee.
-- Solo se guardan los de Chile (aeródromos y FIR con OACI que empieza con SC).

CREATE TABLE notams (
  nms_id         TEXT PRIMARY KEY,       -- identificador de la FAA (NMS_ID_…)
  icao           TEXT NOT NULL,          -- aeródromo o FIR (SCEL, SCEZ)
  ubicacion      TEXT NOT NULL,          -- «location» tal como viene
  referencia     TEXT NOT NULL,          -- B5578/26
  tipo           TEXT NOT NULL,          -- N nuevo, R reemplaza, C cancela
  clasificacion  TEXT NOT NULL,
  emitido        TEXT,                   -- ISO 8601
  desde          TEXT,
  hasta          TEXT,                   -- NULL = permanente
  hasta_estimado INTEGER NOT NULL DEFAULT 0,
  horario        TEXT NOT NULL,
  texto          TEXT NOT NULL,
  actualizado    TEXT,
  cancelado      TEXT,
  retirado       TEXT,                   -- no vino en la última carga completa
  huella         TEXT NOT NULL,          -- SHA-256 de los campos: solo se reescribe lo que cambia
  guardado       TEXT NOT NULL
);
CREATE INDEX notams_icao ON notams(icao);

-- Estado de la copia (una fila). La app lo usa para avisar si está desactualizada.
CREATE TABLE notam_sync (
  id               INTEGER PRIMARY KEY CHECK (id = 1),
  ultima_completa  TEXT,
  intento_completa TEXT,
  cursor           TEXT,
  ultimo_ok        TEXT,
  ultimo_error     TEXT,
  error_en         TEXT,
  vigentes         INTEGER
);
INSERT INTO notam_sync (id) VALUES (1);
