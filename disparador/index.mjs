/**
 * Respaldo del horario de la copia de NOTAM (dic-2026).
 *
 * El horario de GitHub Actions (`schedule`) no se disparó nunca en este repositorio.
 * Este Worker de Cloudflare (plan gratuito, tarea programada cada 10 minutos) pide a
 * GitHub que ejecute el flujo `notam.yml` por `workflow_dispatch`. Si el horario de
 * GitHub vuelve a funcionar, no hay doble trabajo: el flujo tiene `concurrency` y las
 * vueltas se encolan; la copia respeta por sí misma los límites de la FAA.
 *
 * Secreto (panel de Cloudflare, nunca en el código): GITHUB_TOKEN, un token
 * fine-grained con acceso SOLO a este repositorio y permiso «Actions: read and write».
 * No ejecuta nada por HTTP: cualquier visita responde 404.
 */
export const REPO = 'lparramlp-ship-it/arthex-notam-sync';
export const FLUJO = 'notam.yml';

export async function disparar(env, fetcher = fetch) {
  if (!env.GITHUB_TOKEN) {
    console.error('Falta el secreto GITHUB_TOKEN: no se lanza la copia.');
    return { ok: false, estado: 0 };
  }
  const r = await fetcher(`https://api.github.com/repos/${REPO}/actions/workflows/${FLUJO}/dispatches`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'arthex-notam-disparador',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ ref: 'main' }),
  });
  if (r.status !== 204) {
    const texto = await r.text().catch(() => '');
    console.error(`GitHub respondió ${r.status} al lanzar la copia: ${texto.slice(0, 300)}`);
    return { ok: false, estado: r.status };
  }
  return { ok: true, estado: 204 };
}

export default {
  async scheduled(_evento, env, ctx) {
    ctx.waitUntil(disparar(env));
  },
  async fetch() {
    return new Response('No encontrado', { status: 404 });
  },
};
