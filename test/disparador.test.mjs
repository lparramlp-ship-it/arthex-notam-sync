import assert from 'node:assert/strict';
import { test } from 'node:test';
import trabajador, { disparar } from '../disparador/index.mjs';

const respuesta = (status, cuerpo = '') => ({ status, text: async () => cuerpo });

test('disparador: pide a GitHub ejecutar notam.yml en main, con el token', async () => {
  const pedidos = [];
  const r = await disparar({ GITHUB_TOKEN: 'tkn' }, async (url, op) => (pedidos.push({ url, op }), respuesta(204)));
  assert.deepEqual(r, { ok: true, estado: 204 });
  assert.equal(pedidos.length, 1);
  assert.equal(pedidos[0].url, 'https://api.github.com/repos/lparramlp-ship-it/arthex-notam-sync/actions/workflows/notam.yml/dispatches');
  assert.equal(pedidos[0].op.method, 'POST');
  assert.equal(pedidos[0].op.headers.Authorization, 'Bearer tkn');
  assert.deepEqual(JSON.parse(pedidos[0].op.body), { ref: 'main' });
});

test('disparador: sin token no llama a GitHub; un error de GitHub se informa', async () => {
  let llamadas = 0;
  const contar = async () => (llamadas++, respuesta(401, 'Bad credentials'));
  const errores = [];
  const original = console.error;
  console.error = (m) => errores.push(String(m));
  try {
    assert.deepEqual(await disparar({}, contar), { ok: false, estado: 0 });
    assert.equal(llamadas, 0);
    assert.deepEqual(await disparar({ GITHUB_TOKEN: 'x' }, contar), { ok: false, estado: 401 });
  } finally {
    console.error = original;
  }
  assert.match(errores.join('\n'), /GITHUB_TOKEN/);
  assert.match(errores.join('\n'), /401/);
});

test('disparador: por HTTP no hace nada', async () => {
  assert.equal((await trabajador.fetch()).status, 404);
});
