// Sharing and Settings, with Radarr and Sonarr set up from Settings.
import { progressBlock, running } from './jobs.js';
import { keepChoice, why } from './kept.js';
import { linkRow } from './link.js';
import { ownTailscale, tailscaleCard } from './tailscale.js';
import { ARR_NAMES, arrOn, busyBtn, bytes, canSave, cap, check, credField, diskPicture, esc, formError, friendName, LIB_TYPE, measured, pill, plural, serverLabel, tooMany, waitLeft } from './ui.js';

const LIMITS = [100e9, 250e9, 500e9, 1e12, 2e12, 4e12, null];
const FLOORS = [0.1, 0.15, 0.2];

const pct = (share) => `${Math.round(share * 100)}%`;

export function sharing(s) {
  const v = s.view;
  const f = friendName(v);
  const F = esc(cap(f));
  const sv = serverLabel(s);
  const shared = v.server.sharedLibraryIds;
  const rows = s.libraries
    ? s.libraries
        .map((l) => `<label class="row"><input type="checkbox" data-share="${esc(l.id)}"${shared.includes(l.id) ? ' checked' : ''}${s.busy ? ' disabled' : ''}><span class="grow">${esc(l.name)}</span><span class="mut">${LIB_TYPE[l.collectionType] ?? ''}</span></label>`)
        .join('') || `<p class="mut">Your ${sv} has no movie or TV libraries.</p>`
    : '<p class="mut">Reading your libraries…</p>';
  return `<div class="scr"><h1>Sharing</h1><p class="sub">What ${esc(f)} can see from your server.</p><div class="cols"><div>
  <div class="card">${linkRow(s)}</div><div class="card"><b>Your libraries ${esc(f)} sees</b>${rows}</div></div>
  <div>${tailscaleCard(s)}<div class="card"><b>On your ${sv}</b><div class="row"><span class="grow">One hidden user for MediaPeer: it can't change or delete anything</span>${pill('ok', 'OK')}</div>
  <p class="mut">${F} never signs in to your ${sv}. ${F}'s MediaPeer asks yours, and yours only shows the libraries ticked here.</p></div></div></div></div>`;
}

// The libraries picked on Settings for the friend's titles; the ones they are in until a pick changes.
export function placePicks(s) {
  const t = s.view.titles;
  return s.place ?? { movieLibraryId: t.movieLibraryId, tvLibraryId: t.tvLibraryId };
}

// One setting on one line: its name, its ? and its control, and its explanation under it while the ? is open. A
// checkbox comes before its name; a switch or a list after it.
function settingRow(id, name, control, w, { before = false, under = '' } = {}) {
  const label = `<span class="grow"><label for="${id}">${name}</label>${w.button}</span>`;
  return `<div class="row set">${before ? control + label : label + control}${w.text}${under}</div>`;
}

const settingSelect = (s, id, field, value, options) =>
  `<select id="${id}" data-set="${field}"${s.busy ? ' disabled' : ''}>${options.map(([val, l]) => `<option value="${esc(String(val))}"${String(val) === String(value) ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select>`;

// Whose hearts and watching count: each of the server's users, ticked when they count (protect.userIds; until it is
// set, every administrator). Settings and setup's last step.
export function whoList(s) {
  const p = s.view.protect;
  const counts = (u) => (p.userIds ? p.userIds.includes(u.id) : u.admin);
  return s.users
    ? `<div class="list">${s.users.map((u) => `<label class="row"><input type="checkbox" data-who="${esc(u.id)}"${counts(u) ? ' checked' : ''}${s.busy ? ' disabled' : ''}><span class="grow">${esc(u.name)}</span>${u.admin ? '<span class="mut">Admin</span>' : ''}</label>`).join('')}</div>`
    : '<p class="mut">Reading your people…</p>';
}

// The most space copies may take. Settings and setup's last step, which says it under the list, not behind a ?.
export function limitRow(s, { help = true } = {}) {
  const save = s.view.saving.settings;
  const limits = LIMITS.includes(save.limitBytes) ? LIMITS : [...LIMITS.slice(0, -1), save.limitBytes, null].sort((a, b) => (a ?? Infinity) - (b ?? Infinity));
  const options = limits.map((b) => [b === null ? 'null' : b, b === null ? 'Unlimited' : bytes(b)]);
  const w = help ? why(s, 'limit', 'Limit for copies', "When copies reach it, MediaPeer stops copying and tells you. It doesn't delete anything to make room.") : { button: '', text: '' };
  return settingRow('set-limit', '<b>Limit for copies</b>', settingSelect(s, 'set-limit', 'save.limitBytes', save.limitBytes, options), w);
}

export function settings(s) {
  const v = s.view;
  const f = esc(friendName(v));
  const p = v.protect;
  const save = v.saving.settings;
  const disk = v.saving.disk;
  const off = s.busy ? ' disabled' : '';
  const row = settingRow;
  const check = (id, field, on, { greyed = false, role = '' } = {}) =>
    `<input type="checkbox"${role ? ` role="${role}" class="switch"` : ''} id="${id}" data-set="${field}"${on ? ' checked' : ''}${greyed ? ' disabled' : off}>`;
  const select = (id, field, value, options) => settingSelect(s, id, field, value, options);
  const named = (name, until) => `<b>${name}</b> <span class="mut">· ${until}</span>`;
  const again = `Then the copy goes, and the title streams from ${f} again.`;
  const saved = why(s, 'saved', 'Saved by you', `Titles you save in ${f}'s library stay on your server for good, even if ${f} deletes them or goes offline. To let one go, use Stream instead on Kept safe.`);
  const whose = why(s, 'who', 'Whose count', "Only what the people ticked heart or watch is kept, so a family binge doesn't fill your drive.");

  const keep = `<div class="card"><h2>Keep safe</h2>
  ${row('set-hearted', named('Hearted', 'until un-hearted'), check('set-hearted', 'protect.hearted', p.hearted), why(s, 'hearted', 'Hearted', `Kept until you un-heart it. ${again}`), { before: true })}
  ${row('set-watching', named('Watching', 'until watched'), check('set-watching', 'protect.watching', p.watching), why(s, 'watching', 'Watching', `Kept until you finish it, or until it goes 30 days without playing. ${again} To let one go sooner, use Stream instead on Kept safe.`), { before: true })}
  <div class="row set"><span class="tick" aria-hidden="true">✓</span><span class="grow">${named('Saved by you', 'for good')}${saved.button}</span>${saved.text}</div>
  <div class="group"><span><b>Whose count</b>${whose.button}</span>${whose.text}${whoList(s)}</div>
  ${keepChoice(s)}
  </div>`;

  const floors = FLOORS.includes(save.freeFloor) ? FLOORS : [...FLOORS, save.freeFloor].sort((a, b) => a - b);
  const floorText = (x) => (disk ? `${pct(x)} (${bytes(x * disk.size)})` : pct(x));
  const anyArr = Object.keys(ARR_NAMES).some((id) => arrOn(v, id));
  const legend = why(s, 'legend', 'Used, Copies and Empty', 'Used is everything else on your drive. Copies are the titles MediaPeer saved for you. Empty is free space; the striped end of it is always kept empty.');
  const room = `<div class="card"><h2>Drive space</h2>
  ${measured(v.saving) ? diskPicture(v, true, legend) : `<p class="can">${canSave(v)}</p>`}
  ${limitRow(s)}
  ${row('set-floor', '<b>Keep empty</b>', select('set-floor', 'save.freeFloor', save.freeFloor, floors.map((x) => [x, floorText(x)])), why(s, 'floor', 'Keep empty', 'MediaPeer never fills your drive past this, so your own downloads always have room. Unraid calls this Minimum free space.'))}
  ${row(
    'set-handoff',
    '<b>Hand kept copies to Radarr/Sonarr</b>',
    check('set-handoff', 'save.handoff', anyArr && save.handoff, { greyed: !anyArr, role: 'switch' }),
    why(s, 'handoff', 'Hand kept copies to Radarr/Sonarr', "Copies kept for good go to Radarr or Sonarr, which rename and file them like your own downloads. From then on they count as your own files, not as copies. For a show that's still running, Sonarr doesn't fetch the rest unless you tell it to."),
    { under: `<span class="arrs">${Object.keys(ARR_NAMES).map((id) => arrChip(s, id)).join('')}</span>` },
  )}
  ${arrForm(s)}
  </div>`;

  const access = `<div class="card"><h2>Login and access</h2>
  <div class="row"><span class="grow">Logged in as <b>${esc(s.auth?.user ?? '')}</b></span><span class="btns">${s.open.has('password') ? '' : '<button type="button" class="btn slim" data-a="fold" data-key="password" aria-expanded="false">Change password</button>'}${busyBtn(s, 'logout', 'Log out', 'Logging out…', 'type="button" data-a="logout"', 'btn slim')}</span></div>
  ${s.open.has('password') ? passwordForm(s) : ''}
  ${ownTailscale(v) ? '' : row('set-tailscale', '<b>Only over Tailscale</b>', check('set-tailscale', 'access.tailscaleOnly', v.access.tailscaleOnly, { role: 'switch' }), why(s, 'tailscale', 'Only over Tailscale', "Off: anyone on your home network can reach the login. On: the page opens only from a Tailscale address. This box itself can always open it, so you can't lock yourself out."))}
  ${formError(s.accessError)}
  </div>`;

  return `<div class="scr"><h1>Settings</h1>
  <div class="cols"><div>${keep}</div><div>${room}${placeCard(s)}${access}</div></div></div>`;
}

function passwordForm(s) {
  return `<form class="stack slim-form" data-form="password">
  ${credField(s, 'p-current', 'current', 'Current password', 'password', 'current-password')}
  ${credField(s, 'p-new', 'password', 'New password', 'password', 'new-password', 'At least 10 characters. Every other place you are logged in is logged out.')}
  ${credField(s, 'p-again', 'again', 'New password again', 'password', 'new-password')}
  ${formError(waitLeft(s) > 0 ? tooMany(s) : s.cred.error)}
  <div class="btns">${busyBtn(s, 'password', 'Change password', 'Changing…', 'type="submit"')}<button type="button" class="btn" data-a="fold" data-key="password">Cancel</button></div></form>`;
}

// A chip says whether one is set up, and opens its form.
function arrChip(s, id) {
  const on = arrOn(s.view, id);
  const open = s.arrForm?.which === id;
  return `<button type="button" class="pill ${on ? 'ok' : 'off'} chip-btn${open ? ' open' : ''}" data-a="arr-open" data-which="${id}" aria-expanded="${open}">${ARR_NAMES[id]}: ${on ? 'set up' : 'not set up'}<i aria-hidden="true">›</i></button>`;
}

const ARR_PORTS = { radarr: 7878, sonarr: 8989 };

// Where the app sees MediaPeer's saves folder, as MediaPeer found it when the app was set up.
export const seesSaves = (name, at) => (at ? check('ok', `${name} sees MediaPeer's saves folder at <code>${esc(at)}</code>`) : '');

// The app can't see MediaPeer's saves folder anywhere MediaPeer looked: its root folders, and the Docker path to add,
// like the media server's not-seen help. missing: { roots, tried, inShare } from the failed Test and save.
function arrMissing(name, missing) {
  const roots = missing.roots.length ? `<div><b>${name}'s root folders</b>${missing.roots.map((r) => `<span class="mut"> <code>${esc(r)}</code></span>`).join('')}</div>` : '';
  const host = missing.inShare ? `your media share followed by <code>/mediapeer</code>, such as <code>/mnt/user/media/mediapeer</code>` : `the folder MediaPeer saves copies in`;
  return `<div class="badbox"><b>${name} can't see MediaPeer's saves folder</b>
  <span class="mut">${name} only sees the folders its Docker settings give it. MediaPeer looked next to its root folders.</span>${roots}
  <b>To fix it on Unraid</b>
  <ol class="tsteps"><li>In the <b>Docker</b> tab, click ${name}'s icon, then <b>Edit</b>.</li>
  <li>Click <b>Add another Path</b>: Container Path <code>${esc(missing.tried[0] ?? '/mediapeer')}</code>, Host Path ${host}. Click <b>Apply</b>.</li>
  <li>Press <b>Test and save</b> again. MediaPeer finds it.</li></ol></div>`;
}

// The form for one server. finding: MediaPeer looks for its address; testing: Test and save is running; missing: the
// server can't see MediaPeer's saves folder where MediaPeer looked; folder: the saves folder typed by hand, asked
// once the server can't see it; saved: the last test passed, with where the server sees the saves folder.
export function arrForm(s) {
  const f = s.arrForm;
  if (!f) return '';
  const name = ARR_NAMES[f.which];
  const state = s.view.arr[f.which];
  const on = state.state === 'set-up';
  if (f.phase === 'saved') {
    return `<div class="arrform okbox" role="status"><b>${name} is set up.</b>${seesSaves(name, f.savesAt)}<span>MediaPeer uses it from the next sync.</span><div class="btns"><button type="button" class="btn" data-a="arr-close">Done</button></div></div>`;
  }
  const field = (id, key, label, attrs, hint) =>
    `<label class="lab" for="${id}">${label}</label><input class="inp" id="${id}" data-r="${key}" value="${esc(f[key] ?? '')}" autocomplete="off" spellcheck="false" ${attrs}>${hint ? `<span class="mut">${hint}</span>` : ''}`;
  const where =
    f.phase === 'finding'
      ? `Looking for ${name}…`
      : on && f.url === state.url
        ? `Set up${state.version ? `: ${name} ${esc(state.version)}` : ''}.`
        : f.found?.length && f.url === f.found[0]
          ? `Found ${name} at this address.`
          : f.found && !f.found.length
            ? `MediaPeer didn't find ${name}. Type its address, like http://192.168.1.10:${ARR_PORTS[f.which]}.`
            : '';
  const folder =
    f.folder === null
      ? ''
      : f.missing
        ? field('r-folder', 'folder', `Or type where ${name} sees MediaPeer's saves folder`, `placeholder="${esc(f.missing.tried[0] ?? '/mediapeer')}/saved"`, 'Leave it empty to let MediaPeer find it.')
        : field('r-folder', 'folder', `Where does ${name} see MediaPeer's saves folder?`, 'required', `If ${name} runs in its own container, type the path it uses for that same folder.`);
  const testing = s.busy === 'arr-connect';
  return `<form class="arrform stack" data-form="arr-connect" aria-label="${on ? name : `Set up ${name}`}"${testing ? ' aria-busy="true"' : ''}>
  <b>${on ? name : `Set up ${name}`}</b>
  ${field('r-url', 'url', 'Address', `inputmode="url" placeholder="http://192.168.1.10:${ARR_PORTS[f.which]}" required`, where)}
  ${field('r-key', 'key', 'API key', `required${on ? ' placeholder="Saved. Type it again to make a change."' : ''}`, `In ${name}: Settings → General → API Key`)}
  ${on && f.url === state.url ? seesSaves(name, state.savesAt) : ''}
  ${f.missing ? arrMissing(name, f.missing) : formError(f.error)}${folder}
  <div class="btns">${busyBtn(s, 'arr-connect', 'Test and save', 'Testing…', 'type="submit"')}${on ? busyBtn(s, 'arr-remove', 'Remove', 'Removing…', 'type="button" data-a="arr-remove"', 'btn') : ''}<button type="button" class="btn" data-a="arr-close">Cancel</button></div>
  </form>`;
}

function placeCard(s) {
  const v = s.view;
  const t = v.titles;
  const [moving, out] = [running(v, 'move'), running(v, 'unhook')];
  if (v.friend.state !== 'paired' || !(t.writing || out)) return '';
  const f = esc(friendName(v));
  const F = esc(cap(friendName(v)));
  const sv = serverLabel(s);
  if (!s.libraries) return `<div class="card"><h2>Where titles show</h2><p class="mut">Reading your ${sv} libraries…</p></div>`;
  const picks = placePicks(s);
  const changed = picks.movieLibraryId !== t.movieLibraryId || picks.tvLibraryId !== t.tvLibraryId;
  const working = moving ?? out;
  const select = (id, field, type, label) =>
    `<div class="row set"><label class="grow" for="${id}"><b>${label}</b></label><select class="pick" id="${id}" data-place="${field}"${s.busy || working ? ' disabled' : ''}>${s.libraries
      .filter((l) => l.collectionType === type)
      .map((l) => `<option value="${esc(l.id)}"${l.id === picks[field] ? ' selected' : ''}>${esc(l.name)}</option>`)
      .join('')}</select></div>`;
  if (working) {
    return `<div class="card"><h2>Where titles show</h2>
  ${out ? '' : `${select('set-movies', 'movieLibraryId', 'movies', `${F}'s movies in`)}${select('set-tv', 'tvLibraryId', 'tvshows', `${F}'s shows in`)}`}
  ${progressBlock(s, out ? 'unhook' : 'move', working.progress)}
  </div>`;
  }
  const confirm = s.confirmUnhook
    ? `<div class="badbox"><b>Take ${f}'s titles out of your ${sv}?</b>
    <span>This removes ${plural(t.movies, 'movie')} and ${plural(t.episodes, 'episode')} from your ${sv}, and MediaPeer's folder from your libraries. Your own files, and the copies saved for you, stay. You can add ${f}'s titles again any time.</span>
    <div class="btns"><button class="btn" data-a="unhook-cancel" autofocus>Cancel</button>${busyBtn(s, 'unhook', 'Take them out', 'Taking them out…', 'data-a="unhook"', 'btn danger')}</div></div>`
    : '';
  return `<div class="card"><h2>Where titles show</h2>
  ${select('set-movies', 'movieLibraryId', 'movies', `${F}'s movies in`)}
  ${select('set-tv', 'tvLibraryId', 'tvshows', `${F}'s shows in`)}
  <div class="btns">${busyBtn(s, 'move', 'Move', 'Moving…', `data-a="move"${changed ? '' : ' disabled'}`)}${s.confirmUnhook ? '' : '<button class="btn" data-a="unhook-ask">Take titles out…</button>'}</div>
  ${confirm}
  </div>`;
}
