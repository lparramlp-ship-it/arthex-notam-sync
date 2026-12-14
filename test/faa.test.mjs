import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { test } from 'node:test';
import { ClienteFaa } from '../src/faa.mjs';

function cliente(responder) {
  const pedidos = [];
  const fetch = async (url, init) => {
    pedidos.push({ url, headers: init?.headers ?? {} });
    if (url.endsWith('/v1/auth/token')) return Response.json({ access_token: 'tok', expires_in: '1799' });
    return responder(url, init);
  };
  return { pedidos, c: new ClienteFaa({ base: 'https://api-nms.aim.faa.gov/nmsapi', id: 'id', secreto: 'sec', fetch }) };
}

test('la ruta del archivo queda en el dominio de la FAA y con https', () => {
  const { c } = cliente();
  assert.equal(c.urlContenido('/v1/content/abc'), 'https://api-nms.aim.faa.gov/nmsapi/v1/content/abc');
  assert.equal(c.urlContenido('/nmsapi/v1/content/abc'), 'https://api-nms.aim.faa.gov/nmsapi/v1/content/abc');
  assert.throws(() => c.urlContenido('https://otro.example/x'), /fuera de su dominio/);
  assert.throws(() => c.urlContenido('http://api-nms.aim.faa.gov/x'), /fuera de su dominio/);
  assert.throws(() => c.urlContenido('v1/content'), /inválida/);
  assert.throws(() => c.urlContenido(undefined), /no entregó/);
});

test('pide token con Basic y usa Bearer en las consultas', async () => {
  const { c, pedidos } = cliente(() => Response.json({ status: 'Success', data: { aixm: [] } }));
  await c.json('/v1/notams', { lastUpdatedDate: '2026-12-14T00:00:00Z' }, { nmsResponseFormat: 'AIXM' });
  assert.match(pedidos[0].headers.Authorization, /^Basic /);
  assert.equal(pedidos[1].headers.Authorization, 'Bearer tok');
  assert.equal(pedidos[1].headers.nmsResponseFormat, 'AIXM');
  assert.match(pedidos[1].url, /lastUpdatedDate=2026-12-14T00%3A00%3A00Z/);
});

test('descarga y descomprime gzip por trozos; rechaza ZIP', async () => {
  const xml = '<a>' + 'ñ'.repeat(100_000) + '</a>';
  const { c } = cliente(() => new Response(gzipSync(xml)));
  let t = '';
  for await (const trozo of c.descargar('https://api-nms.aim.faa.gov/nmsapi/v1/content/x')) t += trozo;
  assert.equal(t, xml);
  const { c: c2 } = cliente(() => new Response(Buffer.from('PK\x03\x04resto')));
  await assert.rejects(async () => {
    for await (const _ of c2.descargar('https://api-nms.aim.faa.gov/nmsapi/v1/content/x'));
  }, /ZIP/);
});
