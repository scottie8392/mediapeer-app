import { checkLogin, checkNewLogin, checkNewPassword, clearedCookie, makeLogin, openSession, parseLoginBody, sessionCookie } from './auth.ts';
import type { Throttle } from './auth.ts';
import { isRecord } from './domain.ts';
import { BadRequest } from './http.ts';
import type { Handler, Reply } from './http.ts';
import type { Store } from './store.ts';

// The page's one admin login (docs/step4-screens.md, round 4). The gate has already let each of these through.
export function authRoutes(store: Store, throttle: Throttle): Record<string, Handler> {
  const signedIn = (user: string): Reply => {
    const { token, sessions } = openSession(store.get('sessions'), Date.now());
    store.put({ sessions });
    return { status: 200, json: { state: 'in', user }, headers: { 'set-cookie': sessionCookie(token) } };
  };
  return {
    'GET /api/auth': async ({ who }) => {
      const login = store.get('login');
      if (!login) return { status: 200, json: { state: 'setup' } };
      return { status: 200, json: who.via === 'nobody' ? { state: 'login' } : { state: 'in', user: login.user } };
    },

    'POST /api/auth/setup': async ({ body }) => {
      const taken: Reply = { status: 409, json: { error: 'A login exists already. Log in with it.' } };
      if (store.get('login')) return taken;
      const { user, password } = parseLoginBody(body);
      checkNewLogin(user, password);
      const login = await makeLogin(user, password);
      // Two first visits at once: the first to finish hashing wins.
      if (store.get('login')) return taken;
      store.put({ login, sessions: [] });
      return signedIn(user);
    },

    'POST /api/auth/login': async ({ body, remote }) => {
      const login = store.get('login');
      if (!login) return { status: 409, json: { error: 'No login yet. Choose one first.' } };
      const { user, password } = parseLoginBody(body);
      if (!(await checkLogin(login, user, password))) {
        throttle.failed(remote ?? '', Date.now());
        return { status: 401, json: { error: 'Wrong username or password.', login: true } };
      }
      throttle.cleared(remote ?? '');
      return signedIn(login.user);
    },

    'POST /api/auth/logout': async ({ who }) => {
      if (who.via === 'session') store.put({ sessions: store.get('sessions').filter((s) => s.id !== who.session) });
      return { status: 200, json: { state: store.get('login') ? 'login' : 'setup' }, headers: { 'set-cookie': clearedCookie } };
    },

    // Ends every other session; this one stays logged in.
    'POST /api/auth/password': async ({ body, who, remote }) => {
      const login = store.get('login');
      if (!login) return { status: 409, json: { error: 'No login yet. Choose one first.' } };
      if (!isRecord(body) || typeof body.current !== 'string' || typeof body.password !== 'string') throw new BadRequest('Send {"current": "...", "password": "..."}.');
      if (!(await checkLogin(login, login.user, body.current))) {
        throttle.failed(remote ?? '', Date.now());
        return { status: 403, json: { error: 'The current password is wrong.' } };
      }
      throttle.cleared(remote ?? '');
      checkNewPassword(body.password);
      const next = await makeLogin(login.user, body.password);
      store.put({ login: next, sessions: store.get('sessions').filter((s) => who.via === 'session' && s.id === who.session) });
      return { status: 200, json: { state: 'in', user: login.user } };
    },

    // Only the mediapeer command on this box (mediapeer reset-login): the next visit chooses a login again.
    'POST /api/auth/reset': async ({ who }) => {
      if (who.via !== 'cli') return { status: 403, json: { error: 'Only the mediapeer command on this box can reset the login: mediapeer reset-login.' } };
      store.put({ login: null, sessions: [] });
      return { status: 200, json: { state: 'setup' } };
    },
  };
}
