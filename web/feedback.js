// Send feedback (docs/feedback.md).
import { esc } from './ui.js';

// MediaPeer sends nothing itself: Open on GitHub opens the repository's issue form, filled in, in a new tab, where the
// user reads it and presses Submit. The details come from GET /api/feedback/details; the page adds nothing to them.
// form and field name the issue form in .github/ISSUE_TEMPLATE and its text box's id. The form sets the label: GitHub
// answers 404 to a labels= link from anyone who may not label issues.
export const FEEDBACK_KINDS = {
  bug: { name: "Something's wrong", title: 'Bug', form: 'bug_report.yml', field: 'what-happened', ask: 'What happened?' },
  idea: { name: 'An idea', title: 'Idea', form: 'feature_request.yml', field: 'idea', ask: "What would you like?" },
};
export const DETAILS_FIELD = 'details';
export const URL_LIMIT = 7000;
export const MIN_TEXT = 10;
export const FEEDBACK_LINK = '<button type="button" class="fbl" data-a="feedback">Send feedback</button>';
const CUT = {
  details: 'Too long for one link, so some details were left out. Copy instead keeps all of it.',
  text: 'Too long for one link, so the details were left out and your words were cut short. Copy instead keeps all of it.',
};

// A draft: what kind, the words, whether the details go too, and the answer of GET /api/feedback/details (repo and
// details stay null until it comes).
export const blankFeedback = () => ({ kind: 'bug', text: '', include: true, repo: null, details: null, detailsError: null });

export const feedbackReady = (fb) => fb.text.trim().length >= MIN_TEXT;

// The first 60 characters of the words on one line, ending at a word where one ends in the last 20.
function headline(text) {
  const chars = [...text.replace(/\s+/g, ' ')];
  if (chars.length <= 60) return chars.join('');
  const head = chars.slice(0, 60).join('');
  const space = chars[60] === ' ' ? 60 : head.lastIndexOf(' ');
  return `${(space >= 40 ? head.slice(0, space) : head).trimEnd()}…`;
}

// The issue: title and body in full (what Copy instead copies), and the link Open on GitHub opens, cut to fit
// URL_LIMIT if need be (cut: 'details' or 'text'). url is null until the repo is known. The form puts the details in a
// code block itself, so the link sends them bare.
export function feedbackIssue(fb) {
  const kind = FEEDBACK_KINDS[fb.kind];
  const text = fb.text.trim();
  const title = `${kind.title}: ${headline(text)}`;
  const details = fb.kind === 'bug' && fb.include && fb.details ? fb.details : '';
  const body = (t, d) => (d ? `${t}\n\n**Details from MediaPeer**\n\n\`\`\`\n${d}\n\`\`\`` : t);
  const link = (t, d) => `https://github.com/${fb.repo}/issues/new?${new URLSearchParams({ template: kind.form, title, [kind.field]: t, ...(d ? { [DETAILS_FIELD]: d } : {}) })}`;
  const full = { title, body: body(text, details) };
  if (!fb.repo) return { ...full, url: null, cut: null };
  if (link(text, details).length <= URL_LIMIT) return { ...full, url: link(text, details), cut: null };
  // The details lose lines from the end first; then they go, and the words lose characters from the end.
  const lines = details.split('\n');
  while (lines.length > 1) {
    lines.pop();
    const cutDetails = `${lines.join('\n')}\n(the rest was cut to fit the link)`;
    if (link(text, cutDetails).length <= URL_LIMIT) return { ...full, url: link(text, cutDetails), cut: 'details' };
  }
  const chars = [...text];
  const words = (n) => `${chars.slice(0, n).join('')}…`;
  let [lo, hi] = [0, chars.length];
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (link(words(mid), '').length <= URL_LIMIT) lo = mid;
    else hi = mid - 1;
  }
  return { ...full, url: link(words(lo), ''), cut: 'text' };
}

export function feedbackDialog(s) {
  const fb = s.feedback;
  if (!fb) return '';
  const kind = (id) =>
    `<label class="opt${fb.kind === id ? ' on' : ''}"><input type="radio" name="fb-kind" id="fb-kind-${id}" data-fb-kind="${id}"${fb.kind === id ? ' checked' : ''}>${esc(FEEDBACK_KINDS[id].name)}</label>`;
  const box = fb.detailsError ? `Couldn't read the details: ${fb.detailsError}` : (fb.details ?? 'Reading the details…');
  const details =
    fb.kind !== 'bug'
      ? ''
      : `<label class="opt"><input type="checkbox" id="fb-include" data-fb-include${fb.include ? ' checked' : ''}>Include details to help fix it</label>
  ${fb.include ? `<pre class="fb-details" id="fb-details" tabindex="0" aria-label="The details, exactly as they will be sent">${esc(box)}</pre>` : ''}`;
  return `<form method="dialog" class="dlg">
  <div class="head"><h1 id="feedback-title">Send feedback</h1><button class="q" value="close" aria-label="Close">✕</button></div>
  <div class="opts" role="radiogroup" aria-label="What kind">${kind('bug')}${kind('idea')}</div>
  <label class="lab" for="fb-text">${FEEDBACK_KINDS[fb.kind].ask}</label>
  <textarea class="inp fb-text" id="fb-text" rows="5" required>${esc(fb.text)}</textarea>
  ${details}
  <div class="fb-foot" id="fb-foot">${feedbackFoot(s)}</div>
  </form>`;
}

// The buttons and what they say: redrawn on each key typed, without the box being typed in.
export function feedbackFoot(s) {
  const fb = s.feedback;
  const ready = feedbackReady(fb);
  const issue = feedbackIssue(fb);
  const open =
    ready && issue.url
      ? `<a class="btn pri" id="fb-open" data-a="fb-open" href="${esc(issue.url)}" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">Open on GitHub</a>`
      : '<button type="button" class="btn pri" id="fb-open" disabled>Open on GitHub</button>';
  const note = !ready ? `<p class="mut">Write at least ${MIN_TEXT} characters.</p>` : issue.url && issue.cut ? `<p class="mut" role="status">${CUT[issue.cut]}</p>` : '';
  return `${note}<div class="btns">${open}<button class="btn" id="fb-cancel" value="cancel">Cancel</button></div>
  <p class="mut">Opens GitHub in a new tab with this filled in. You check it and press Submit there. You'll need a free GitHub account. <button type="button" class="linkbtn" id="fb-copy" data-a="fb-copy"${ready ? '' : ' disabled'}>Copy instead</button></p>`;
}
