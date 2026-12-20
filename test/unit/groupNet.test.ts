import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkAccount, GroupApiError, KEY_SECONDS, mintKey, removeDevice, sameLogin, setUpNetwork } from '../../src/groupNet.ts';
import { memoryBackend, startFakeTailscaleApi } from '../fakes/tailscaleApi.ts';

test('one access token sets up the group network: its rules over the untouched ones, then the OAuth client', async (t) => {
  const mem = memoryBackend();
  const api = await startFakeTailscaleApi(mem.backend);
  t.after(api.close);
  await assert.rejects(setUpNetwork(api.url, 'tskey-auth-wrong-kind', 8788), /starts with tskey-api-/);
  await assert.rejects(setUpNetwork(api.url, 'tskey-api-nope-0000', 8788), /did not take that access token/);

  // A personal tailnet whose rules were never changed also passes If-Match "ts-default": its devices give it away.
  mem.own.push({ id: '1001', name: 'alex-laptop' });
  await assert.rejects(setUpNetwork(api.url, api.apiToken, 8788), (err) => err instanceof GroupApiError && /already has your own devices\. Use a new account made for the group\./.test(err.message));
  assert.equal(mem.policy(), undefined, 'nothing was written');
  assert.equal(api.calls.filter((c) => c.path === '/api/v2/tailnet/-/keys').length, 0, 'and no key made');
  mem.own.length = 0;

  const secret = await setUpNetwork(api.url, ` ${api.apiToken}\n`, 9123);
  assert.match(secret.clientSecret, /^tskey-client-/);
  assert.deepEqual(mem.policy(), { tagOwners: { 'tag:mediapeer': ['autogroup:admin'] }, grants: [{ src: ['tag:mediapeer'], dst: ['tag:mediapeer'], ip: ['tcp:9123'] }] });
  const [listed, users, acl, client] = api.calls.filter((c) => c.auth === 'api').slice(-4);
  assert.equal(listed!.path, '/api/v2/tailnet/-/devices', 'the devices are looked at first');
  assert.equal(users!.path, '/api/v2/tailnet/-/users', 'then its login');
  assert.equal(acl!.path, '/api/v2/tailnet/-/acl');
  assert.deepEqual(client!.body, { keyType: 'client', description: 'MediaPeer group', scopes: ['auth_keys', 'devices:core'], tags: ['tag:mediapeer'] });

  await assert.rejects(setUpNetwork(api.url, api.apiToken, 8788), (err) => err instanceof GroupApiError && /already has its own access rules/.test(err.message), 'a network whose rules were changed is never written over');

  const key = await mintKey(api.url, secret);
  assert.equal(key, mem.keys.at(-1));
  const keyCall = api.calls.at(-1)!;
  assert.equal(keyCall.auth, 'oauth', 'invite keys come from the OAuth client, not the token');
  assert.deepEqual(keyCall.body, { capabilities: { devices: { create: { reusable: false, ephemeral: false, preauthorized: true, tags: ['tag:mediapeer'] } } }, expirySeconds: KEY_SECONDS, description: 'MediaPeer invite' });

  mem.devices.add('nABC');
  await removeDevice(api.url, secret, 'nABC');
  assert.equal(mem.devices.has('nABC'), false);
  await removeDevice(api.url, secret, 'nABC');

  api.revokeClients();
  await assert.rejects(mintKey(api.url, secret), /no longer works in Tailscale/);
});

test("the start page's token check reads only: the token works, no devices of the account's own, its login is the group's email", async (t) => {
  const mem = memoryBackend();
  const api = await startFakeTailscaleApi(mem.backend);
  t.after(api.close);
  const email = 'sam.mediapeer.group@gmail.com';
  await assert.rejects(checkAccount(api.url, 'sam.mediapeer.group', email), /starts with tskey-api-/);
  await assert.rejects(checkAccount(api.url, 'tskey-api-nope-0000', email), /did not take that access token/);

  // Tailscale does not let the token read users: the rest is checked, the login is not known.
  assert.deepEqual(await checkAccount(api.url, api.apiToken, email), { login: null });
  api.owner = 'SamMediaPeerGroup@gmail.com';
  assert.deepEqual(await checkAccount(api.url, ` ${api.apiToken} `, email), { login: 'SamMediaPeerGroup@gmail.com' }, 'the same Gmail mailbox, typed with dots');
  assert.deepEqual(await checkAccount(api.url, api.apiToken, undefined), { login: 'SamMediaPeerGroup@gmail.com' }, 'no email to compare yet');
  api.owner = 'sam@example.com';
  await assert.rejects(checkAccount(api.url, api.apiToken, email), (err) => err instanceof GroupApiError && err.message.startsWith('This Tailscale account is sam@example.com, not sam.mediapeer.group@gmail.com.'));
  await assert.rejects(setUpNetwork(api.url, api.apiToken, 8788, email), /This Tailscale account is sam@example\.com/, 'Start checks the same, and writes nothing');

  mem.own.push({ id: '1001', name: 'sam-laptop' });
  await assert.rejects(checkAccount(api.url, api.apiToken, 'sam@example.com'), /already has your own devices/);
  assert.deepEqual([...new Set(api.calls.map((c) => c.method))], ['GET'], 'nothing but reads');
  assert.equal(mem.policy(), undefined);
  mem.own.length = 0;

  // A stuck Tailscale: the check still answers in time, and says so.
  api.delayMs = 3_000;
  const at = Date.now();
  await assert.rejects(checkAccount(api.url, api.apiToken, 'sam@example.com', 1_000), /did not answer in time/);
  assert.ok(Date.now() - at < 2_000, `answered in ${Date.now() - at} ms`);
});

test('one mailbox, however it is typed', () => {
  assert.ok(sameLogin('Sam.MediaPeer.Group@gmail.com', 'sammediapeergroup@googlemail.com'));
  assert.ok(sameLogin(' a.b@example.com ', 'A.B@EXAMPLE.COM'));
  assert.ok(!sameLogin('a.b@example.com', 'ab@example.com'), 'dots count outside Gmail');
  assert.ok(!sameLogin('sam.mediapeer.group@gmail.com', 'sam.mediapeer.group@example.com'));
});
