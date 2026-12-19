import { checkLogin, checkNewLogin, checkNewPassword, checkResetCode, clearedCookie, makeLogin, makeResetCode, openSession, parseLoginBody, RESET_AGAIN_MS, sessionCookie } from './auth.ts';
import type { ResetCode, Throttle } from './auth.ts';
import { isRecord } from './domain.ts';
import { BadRequest } from './http.ts';
import type { Handler, Reply } from './http.ts';
import type { Store } from './store.ts';

// The page's one admin login (docs/screens.md). The gate has already let each of these through.
export function authRoutes(store: Store, throttle: Throttle, say: (line: string) => void = console.log): Record<string, Handler> {
  let reset: ResetCode | undefined;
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

    // Forgot the username or password: the code and the username go to the log, never to the page. The answer is the
    // same whatever happens, and a new code replaces the last one at most every 30 s.
    'POST /api/auth/forgot': async () => {
      const login = store.get('login');
      if (!login) return { status: 409, json: { error: 'No login yet. Choose one first.' } };
      const now = Date.now();
      if (!reset || now - reset.issuedAt >= RESET_AGAIN_MS) {
        const made = makeResetCode(now);
        reset = made.reset;
        say(`MediaPeer: someone asked to reset the page's login. Username: ${login.user}. Reset code: ${made.code} (works once, for 15 minutes). If it wasn't you, do nothing: the login stays as it is.`);
      }
      return { status: 200, json: { sent: true } };
    },

    // The code from the log and a new password: the username stays, every session ends, and this browser is logged in.
    'POST /api/auth/recover': async ({ body, remote }) => {
      const login = store.get('login');
      if (!login) return { status: 409, json: { error: 'No login yet. Choose one first.' } };
      if (!isRecord(body) || typeof body.code !== 'string' || typeof body.password !== 'string') throw new BadRequest('Send {"code": "...", "password": "..."}.');
      checkNewPassword(body.password);
      const result = checkResetCode(reset, body.code, Date.now());
      if (result !== 'ok') {
        throttle.failed(remote ?? '', Date.now());
        if (result === 'none') reset = undefined;
        return { status: 403, json: { error: result === 'wrong' ? "That code doesn't match. Check it in the log and try again." : 'That code has expired or was used. Ask for a new one.' } };
      }
      reset = undefined;
      throttle.cleared(remote ?? '');
      store.put({ login: await makeLogin(login.user, body.password), sessions: [] });
      say("MediaPeer: the page's password was reset with a code from the log. Anywhere else it was logged in is logged out.");
      return signedIn(login.user);
    },

    // Only the mediapeer command on this box (mediapeer reset-login): the next visit chooses a login again.
    'POST /api/auth/reset': async ({ who }) => {
      if (who.via !== 'cli') return { status: 403, json: { error: 'Only the mediapeer command on this box can reset the login: mediapeer reset-login.' } };
      store.put({ login: null, sessions: [] });
      return { status: 200, json: { state: 'setup' } };
    },
  };
}
