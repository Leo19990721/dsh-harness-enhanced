// ELECTRON_RUN_AS_NODE=1 <Desktop executable> tests/fixtures/installed-desktop-peer.mjs
// Only the installation's libraries run. No profile, IPC, real credentials, shell or renderer.
import assert from 'node:assert/strict';
import { createRequire, registerHooks } from 'node:module';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { DIRECTORY_LINK_HEADER, DIRECTORY_LINK_PATH, RESTART_HEADER, RESTART_PATH } from '../../local-link-path.js';

assert.ok(process.versions.electron);
const anchor = pathToFileURL(join(dirname(process.execPath), 'resources/app.asar/dsh/package.json')).href;
const require = createRequire(anchor);
const installation = require('./package.json');
assert.equal(installation.name, '@deepseek-ai/dsh-desktop-runtime');
const bundle = new URL('../../', import.meta.url).href;
registerHooks({ resolve(specifier, context, next) {
  return next(specifier, specifier.startsWith('@deepseek-ai/') && context.parentURL?.startsWith(bundle)
    ? { ...context, parentURL: anchor } : context);
} });
const { Context } = await import('@deepseek-ai/cordis');
const connection = await import('@deepseek-ai/dsh-client-connection');
const { default: webServer } = await import('@deepseek-ai/dsh-host-webserver');
const { scopeOf } = await import('@deepseek-ai/dsh-scope');
const desktop = connection.ConnectionAuthentication && await import('@deepseek-ai/dsh-host-authentication-desktop');
const { LOCAL_BROWSER_SERVICES, localBrowser, registerDirectoryLinkHost } = await import('../../directory-link-host.js');
const { draftProbe } = await import('../../desktop-restart.js');
const secret = 'x'.repeat(43);
const version = `DSH ${installation.version} / Electron ${process.versions.electron}`;

// Exercise the old Host's browser/API distinction entirely in memory. No index is served.
function legacyCookie(ctx, base, api = false) {
  const url = new URL(ctx.connection.authenticatedUrl(base + (api ? '/connect' : '/')));
  const request = { headers: { host: url.host }, url: url.pathname + url.search, method: 'GET' };
  let cookie;
  const response = {
    writeHead(status, headers) {
      assert.equal(status, api ? 302 : 303);
      cookie = headers['set-cookie'].split(';')[0];
    },
    end() {},
  };
  if (api) ctx.connection.authorizeConnect(request, response);
  else ctx.connection.authorizeIndex(request, response);
  return cookie;
}

async function mount(t) {
  const ctx = new Context();
  const probe = draftProbe();
  t.after(async () => { probe.close(); await ctx.fiber.dispose(); });
  await ctx.plugin(webServer, { host: '127.0.0.1', port: 0 });
  if (!desktop) ctx.provide('credentials', { modifyRecord: (_key, create) => create(undefined) });
  await ctx.plugin(connection, {});
  const opened = [];
  registerDirectoryLinkHost(ctx, 'win32', async path => { opened.push(path); return 204; });
  await ctx.inject(LOCAL_BROWSER_SERVICES, scope => {
    scope.effect(() => scope.webServer.register(probe.route(scope.connection)));
  });
  // Desktop mounts its private verifier after loading the bundle tree.
  const provider = desktop && await ctx.plugin(desktop, { readSecret: () => secret });
  const base = `http://127.0.0.1:${ctx.webServer.port}`;
  const cookie = desktop ? `dsh-desktop-session=${secret}` : legacyCookie(ctx, base);
  const post = (route, extra = {}) => fetch(base + route, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(3000),
    headers: { cookie, [route === RESTART_PATH ? RESTART_HEADER : DIRECTORY_LINK_HEADER]: '1',
      'content-type': 'application/json', ...extra },
    body: route === DIRECTORY_LINK_PATH ? JSON.stringify({ path: 'D:\\fixture' }) : undefined,
  });
  return { ctx, base, cookie, probe, provider, opened, post };
}

test(`${version}: admitted local owner reaches both routes; source and credential refusals stand`, async t => {
  const { ctx, base, cookie, probe, opened, post } = await mount(t);
  const { peer } = ctx.connection.admit({ headers: { host: new URL(base).host, cookie } });
  assert.equal(peer.principal.kind, 'owner');
  assert.equal(peer === ctx.connection.browserPeer, !desktop);
  assert.equal(scopeOf(peer.ctx) === peer, true);
  const rejected = desktop ? `${cookie}; ${cookie}` : legacyCookie(ctx, base, true);
  if (!desktop) {
    const api = ctx.connection.admit({ headers: { host: new URL(base).host, cookie: rejected } }).peer;
    assert.equal(api.principal.kind, 'owner');
    assert.equal(api === peer, false);
  }
  for (const route of [DIRECTORY_LINK_PATH, RESTART_PATH]) {
    for (const headers of [{ cookie: '' }, { cookie: rejected }, { cookie: cookie.slice(0, -1) },
      { origin: 'https://example.org' }, { 'sec-fetch-site': 'cross-site' }, { 'x-real-ip': '127.0.0.1' },
      { forwarded: 'for=127.0.0.1' }, { 'x-forwarded-host': 'localhost' }, { 'x-forwarded-for': '127.0.0.1' },
      { 'x-forwarded-proto': 'http' }, { 'x-forwarded-port': '80' }, { [RESTART_HEADER]: '0', [DIRECTORY_LINK_HEADER]: '0' }]) {
      const response = await post(route, headers);
      assert.equal(response.status, desktop && 'cookie' in headers ? 401 : 403, `${route}: ${Object.keys(headers)[0]}`);
      assert.equal(response.headers.has('x-dsh-probe'), false);
    }
  }
  assert.equal((await post(RESTART_PATH, { origin: base })).status, 403);
  assert.equal((await post(DIRECTORY_LINK_PATH)).status, 204);
  assert.deepEqual(opened, ['D:\\fixture']);
  const pending = probe.ready('fixture', AbortSignal.timeout(5000));
  const response = await post(RESTART_PATH);
  assert.equal(response.status, 204);
  const nonce = response.headers.get('x-dsh-probe');
  assert.ok(nonce);
  assert.equal((await post(RESTART_PATH, { 'x-dsh-probe': nonce, 'x-dsh-draft': 'clear' })).status, 204);
  assert.equal(await pending, true);
});

if (desktop) test(`${version}: only this Host's live Desktop scope qualifies, not a Web owner or copied scope`, async t => {
  const { ctx, base, cookie, provider, opened, post } = await mount(t);
  const { peer } = ctx.connection.admit({ headers: { host: 'localhost', cookie } });
  assert.equal(peer.ctx.fiber.parent.fiber === provider, true);
  const other = new Context();
  t.after(() => other.fiber.dispose());
  await other.plugin(connection, {});
  await other.plugin(desktop, { readSecret: () => secret });
  const foreign = other.connection.admit({ headers: { host: 'localhost', cookie } }).peer;
  const candidates = new Map();
  await ctx.plugin({ name: desktop.name, inject: desktop.inject, apply(scope) {
    candidates.set('web', scope.connection.createPeer({ principal: { kind: 'owner' } }));
    candidates.set('in-process', scope.connection.browserPeer);
    candidates.set('copy', { ...peer });
    candidates.set('foreign', foreign);
    scope.connection.authentication.register({ authenticate: req => candidates.get(req.headers.cookie) });
  } });
  for (const key of candidates.keys()) {
    for (const route of [DIRECTORY_LINK_PATH, RESTART_PATH]) assert.equal((await post(route, { cookie: key })).status, 403, key);
  }
  // The outer WebServer already authenticated this request; the inner admission
  // must still reject if its caller lacks connection.authentication permission.
  await ctx.inject(['connection', 'webServer'], scope => {
    scope.effect(() => scope.webServer.register({ kind: 'exact', path: '/missing-injection', handler(req, res) {
      res.writeHead(localBrowser(req, scope.connection, RESTART_HEADER) ? 204 : 403).end();
    } }));
  });
  assert.equal((await post('/missing-injection')).status, 403);
  const sameOrigin = { cookie: 'web', origin: base, 'sec-fetch-site': 'same-origin' };
  assert.equal((await post(DIRECTORY_LINK_PATH, sameOrigin)).status, 403);
  const duplicate = await ctx.plugin(desktop, { readSecret: () => 'y'.repeat(43) });
  assert.equal((await post(DIRECTORY_LINK_PATH)).status, 403);
  await duplicate.dispose();
  await provider.dispose();
  assert.equal(peer.signal.aborted, true);
  assert.equal((await post(DIRECTORY_LINK_PATH)).status, 401);
  assert.deepEqual(opened, []);
});
