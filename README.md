# arthex-notam-sync

Copia de los **NOTAM de Chile** para ARTHEX Trace, en el plan gratuito.

Cada 10 minutos, GitHub Actions consulta la NOTAM Management Service API (NMS-API)
y guarda en la base D1 `trace-app` de Cloudflare **solo** los NOTAM con indicador OACI
`SC**` (aeródromos y FIR de Chile). La app lee esa tabla; nunca llama a la API.

> Fuente oficial de los NOTAM de Chile: AIS Chile (DGAC). Esta copia es informativa.
> Las condiciones de servicio de la NMS-API permiten redistribuir los datos, pero
> **prohíben presentarlos como datos de la FAA**: la app no los atribuye a la FAA.

## Cómo funciona

| Vuelta | Qué pide | Límite de la API |
|---|---|---|
| Carga completa | `/v1/notams/il/INTERNATIONAL` (donde van los NOTAM extranjeros) | 1 cada 24 h |
| Cambios | `/v1/notams?classification=INTERNATIONAL&lastUpdatedDate=…` | 1 cada 3 min, máx. 24 h atrás |

- Solo se escribe lo nuevo o distinto (huella SHA-256): D1 gratuita admite 100.000 escrituras al día.
- Lo que no viene en la carga completa queda `retirado`; lo vencido, cancelado o retirado
  se borra a los 3 días. Un NOTAMR o NOTAMC se conserva mientras siga guardado el que reemplaza
  o cancela: sin él, Trace volvería a mostrar el anterior si la FAA todavía lo entrega.
- Una carga completa fallida **no** se reintenta antes de 24 h (se arriesga el bloqueo de
  las claves). Mientras tanto el programa espera y lo deja anotado.
- El pedido de token se reintenta dos veces (a los 20 y a los 60 s) si la FAA responde
  403, 429 o 5xx, o no hay conexión: el servicio de token rechaza a veces credenciales
  válidas y la vuelta siguiente funciona. Un 401 no se reintenta. Solo se reintenta el
  token, nunca las consultas, que tienen su propio límite.
- Primero se pide el token y después se anota el intento de carga completa: un token
  rechazado no gasta la carga del día.
- Si solo falló el token (403, 429, 5xx o sin conexión) y la copia tiene menos de 30 minutos,
  la vuelta termina bien con un aviso (`OMITIDA`). Con 30 minutos o más, un 401 o cualquier
  otro error, falla y GitHub avisa.
- Si la carga completa trae NOTAM pero ninguno de Chile, no retira nada y registra el error.
- El estado (`notam_sync`) dice cuándo fue la última copia buena y el último error: la app
  avisa si la copia está atrasada.

## Puesta en marcha

1. En ARTHEX Trace, correr la migración `api/migrations/0003_notam.sql` en D1.
2. En Cloudflare: **My Profile → API Tokens → Create Token → Custom token** con
   permiso *Account · D1 · Edit* y solo esta cuenta.
3. En GitHub, **Settings → Secrets and variables → Actions → New repository secret**:

   | Secreto | Valor |
   |---|---|
   | `FAA_CLIENT_ID` | KEY de la planilla de la FAA |
   | `FAA_CLIENT_SECRET` | SECRET de la planilla de la FAA |
   | `CF_ACCOUNT_ID` | ID de la cuenta de Cloudflare |
   | `CF_API_TOKEN` | el token del paso 2 |
   | `D1_DATABASE_ID` | ID de la base `trace-app` |

   Opcionales, como *variables* (no secretos): `NMS_BASE_URL`
   (por defecto `https://api-nms.aim.faa.gov/nmsapi`) y `NMS_AUTH_URL`
   (por defecto `https://api-nms.aim.faa.gov/v1/auth/token`).
4. Hacer el repositorio **público** (Actions sin costo) y correr el flujo `notam` a mano
   una vez: **Actions → notam → Run workflow**.

Los secretos van solo en GitHub. Nunca en el código, en un commit ni en un chat.

## Respaldo del horario (Cloudflare)

El horario de GitHub (`schedule`) no se disparó nunca en este repositorio. El Worker
`arthex-notam-disparador` (`disparador/`, plan gratuito de Cloudflare) lanza `notam.yml`
cada 10 minutos por `workflow_dispatch`. Si el horario de GitHub vuelve a funcionar no hay
doble trabajo: el flujo tiene `concurrency` y la copia respeta los límites de la FAA.

1. **Token de GitHub.** Settings → Developer settings → Personal access tokens →
   Fine-grained tokens → Generate new token. Repository access: *Only select
   repositories* → `arthex-notam-sync`. Permissions → Repository → **Actions: Read and
   write** (nada más). Anotar el vencimiento: al vencer, la copia vuelve a detenerse.
2. **Worker.** Cloudflare → Workers & Pages → Create → Import a repository →
   `arthex-notam-sync`. Nombre: `arthex-notam-disparador` (igual que en
   `disparador/wrangler.jsonc`). Root directory: `disparador`. Build command: vacío.
   Deploy command: `npx wrangler deploy`.
3. **Secreto.** En el Worker: Settings → Variables and Secrets → Add → tipo *Secret*,
   nombre `GITHUB_TOKEN`, valor: el token. Nunca en el código ni en un chat.
4. **Comprobar.** En unos 10 minutos, Actions muestra vueltas `workflow_dispatch`. Si no,
   el registro del Worker (Observability) dice qué respondió GitHub.

## Desarrollo

```sh
npm ci
npm test   # lector AIXM, cliente de la API y la lógica de copia contra SQLite
```

GitHub apaga los horarios de un repositorio público tras 60 días sin actividad: el flujo
se vuelve a habilitar solo una vez al día (paso «Mantener activo el horario»).
