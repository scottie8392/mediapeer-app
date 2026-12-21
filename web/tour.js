// The tour: after Walk through setup again's last step, the page shows where things are on the real tabs, one stop at a
// time. Each stop opens its tab, lights up the card a thing lives on (the card's data-tour), and says what it is in a
// caption with Back, Next and Skip the tour. The tour changes no setting. This file says which stops there are and
// what each caption says; app.js opens the tabs and draws the light. The setup steps keep only the real choices; what
// is on a tab is shown on the tab.
import { bytes, esc } from './ui.js';

const onOff = (on) => (on ? 'on' : 'off');
const libName = (s, id) => s.libraries?.find((l) => l.id === id)?.name;

// Each stop: its card's data-tour, the tab it is on, whether this MediaPeer shows that card, and the caption's words.
const STOPS = [
  {
    id: 'group',
    route: 'sharing',
    has: () => true,
    title: (s) => (s.view.group ? 'Your group' : 'Groups'),
    text: (s) =>
      s.view.group
        ? "Everyone in your group, and who invited whom. Here you invite a friend, and here you'd leave the group."
        : 'Here you start a group, or join one with the invite a friend texted you.',
  },
  {
    id: 'place',
    route: 'settings',
    has: (s) => s.view.friends.length > 0 && s.view.titles.writing,
    title: () => "Where your friends' titles go",
    text: (s) => {
      const t = s.view.titles;
      const [movies, shows] = [libName(s, t.movieLibraryId), libName(s, t.tvLibraryId)];
      const where = movies && shows ? `Their movies go into your <b>${esc(movies)}</b> library and their shows into <b>${esc(shows)}</b>` : 'They go into the libraries picked here';
      return `${where}, mixed in with your own. To use other libraries, pick them here and press Move.`;
    },
  },
  {
    id: 'keep',
    route: 'settings',
    has: () => true,
    title: () => 'What MediaPeer keeps safe',
    text: (s) => {
      const p = s.view.protect;
      const save = s.view.saving.settings;
      const how =
        save.mode === 'ask'
          ? "It doesn't copy them ahead: when a friend deletes one, Home asks whether to download it again."
          : save.enabled
            ? 'It copies them to your server ahead of time, so a friend deleting one takes nothing from you.'
            : "You haven't picked yet whether it copies them ahead. Nothing is copied until you pick.";
      return `When a friend deletes a title you hearted or are watching, MediaPeer keeps it for you. Hearted: ${onOff(p.hearted)}. Watching: ${onOff(p.watching)}. ${how} You change these here.`;
    },
  },
  {
    id: 'room',
    route: 'settings',
    has: () => true,
    title: () => 'Room for copies',
    text: (s) => {
      const { limitBytes, freeFloor } = s.view.saving.settings;
      const floor = `${Math.round(freeFloor * 100)}%`;
      return limitBytes === null
        ? `Copies can use any free space, but MediaPeer always leaves ${floor} of your drive empty. You change both here.`
        : `Copies use at most ${bytes(limitBytes)} of your drive, and MediaPeer always leaves ${floor} of it empty. You change both here.`;
    },
  },
  {
    id: 'setup',
    route: 'settings',
    has: () => true,
    title: () => 'Come back any time',
    text: () => 'Walk through setup again shows the setup steps, then this tour. If you skip the tour part way, Resume the tour here picks it up where you left off.',
  },
];

// The stops this MediaPeer has, in order. s.tour, and s.tourLeft where a skipped tour picks up, are a stop's id: the
// stops can change under a tour (a friend's titles arrive), and an id still names the same card.
export const tourStops = (s) => STOPS.filter((x) => x.has(s));
export const tourIndex = (s, id = s.tour) => tourStops(s).findIndex((x) => x.id === id);
const stopOf = (s) => tourStops(s)[tourIndex(s)];
// The tab the stop on screen is on, and its card's data-tour (app.js); null when it isn't one of this MediaPeer's.
export const tourRoute = (s) => stopOf(s)?.route ?? null;
export const tourTarget = (s) => stopOf(s)?.id ?? null;

// Settings' way back in: Resume the tour while one was skipped part way, else Show me around.
export const tourButton = (s) =>
  tourIndex(s, s.tourLeft) > 0
    ? `<button type="button" class="btn" data-a="tour-start" data-stop="${esc(s.tourLeft)}">Resume the tour</button>`
    : '<button type="button" class="btn" data-a="tour-start">Show me around</button>';

// The caption of the stop on screen: its name, which names the dialog, and what is there, which describes it (a screen
// reader says both as Next takes the focus); where the tour is, and the way on.
export function tourCaption(s) {
  const stops = tourStops(s);
  const at = tourIndex(s);
  const stop = stops[at];
  if (!stop) return '';
  const last = at === stops.length - 1;
  const back = at > 0 ? '<button type="button" class="btn slim" data-a="tour-back">Back</button>' : '';
  const go = `<button type="button" class="btn pri slim" id="tour-go" data-a="${last ? 'tour-done' : 'tour-next'}">${last ? 'Done' : 'Next'}</button>`;
  const skip = last ? '' : '<button type="button" class="linkbtn" data-a="tour-skip">Skip the tour</button>';
  return `<h2 id="tour-title">${stop.title(s)}</h2><p id="tour-text">${stop.text(s)}</p>
  <div class="tour-foot"><span class="mut">${at + 1} of ${stops.length}</span>${skip}<span class="btns">${back}${go}</span></div>`;
}
