import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GroupApiError, KEY_SECONDS, mintKey, removeDevice, setUpNetwork } from '../../src/groupNet.ts';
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
  const [listed, acl, client] = api.calls.filter((c) => c.auth === 'api').slice(-3);
  assert.equal(listed!.path, '/api/v2/tailnet/-/devices', 'the devices are looked at first');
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
