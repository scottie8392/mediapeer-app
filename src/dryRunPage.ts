import type { DryRun, Item, SkipReason } from './domain.ts';

// The page "mediapeer dry-run --html" writes: what MediaPeer would add, and what it skips and why.

const WHY: Record<SkipReason, string> = {
  owned: 'You already have it',
  duplicate: 'Your friend has it twice; one pointer is enough',
  'disc-image': 'Disc image: does not play through a pointer',
  'no-provider-id': 'No TMDB, IMDb or TVDB id to match on',
  'special-season': 'Special (season 0): left out in v1',
  'below-bar': 'Below TRaSH quality: a better copy is needed',
};

export function renderDryRunPage(title: string, rows: [string, string][], dryRun: DryRun): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>MediaPeer: ${esc(title)}</title>
<style>
  body { font: 15px/1.45 system-ui, sans-serif; margin: 2rem auto; max-width: 70rem; padding: 0 1rem; color: #1d1d1f; }
  h1 { font-size: 1.5rem; margin-bottom: .25rem; }
  h2 { font-size: 1.15rem; margin-top: 2rem; }
  .note { color: #555; margin-top: 0; }
  table { border-collapse: collapse; width: 100%; }
  th, td { text-align: left; padding: .3rem .6rem; border-bottom: 1px solid #e3e3e3; vertical-align: top; }
  th { background: #f6f6f6; font-weight: 600; }
  td.path { font-family: ui-monospace, monospace; font-size: 13px; word-break: break-all; }
  details { margin: .4rem 0; }
  summary { cursor: pointer; font-weight: 600; }
  .counts { font-size: 1.05rem; }
</style>
</head>
<body>
<h1>MediaPeer: what it would add</h1>
<p class="note">Dry run. Nothing has been written to your library.</p>
<table>
${rows.map(([label, value]) => `<tr><th>${esc(label)}</th><td>${esc(value)}</td></tr>`).join('\n')}
</table>
${renderDryRun(dryRun)}
</body>
</html>
`;
}

function renderDryRun(dryRun: DryRun): string {
  const { counts } = dryRun;
  const skippedTotal = Object.values(counts.skipped).reduce((a, b) => a + b, 0);
  const movies = dryRun.pointers.filter((p) => p.item.kind === 'movie');
  const shows = groupBy(
    dryRun.pointers.filter((p) => p.item.kind === 'episode'),
    (p) => p.relPath.split('/')[1]!,
  );
  const row = (p: DryRun['pointers'][number]) =>
    `<tr><td class="path">${esc(p.relPath)}</td><td>${esc(describe(p.item))}</td><td>${esc(p.mtime.slice(0, 10))}</td></tr>`;
  const head = '<tr><th>Pointer file</th><th>Title</th><th>Friend added</th></tr>';
  const skippedByReason = groupBy(dryRun.skipped, (s) => s.reason);

  return `<h2>Would add</h2>
<p class="counts">${counts.movies} movies and ${counts.episodes} episodes in ${shows.size} shows. ${skippedTotal} of your friend's titles skipped.</p>
<h2>Movies (${movies.length})</h2>
<table>${head}${movies.map(row).join('\n')}</table>
<h2>Episodes (${counts.episodes})</h2>
${[...shows]
  .map(([, rows]) => `<details><summary>${esc(showName(rows[0]!.item))}: ${rows.length} episodes</summary><table>${head}${rows.map(row).join('\n')}</table></details>`)
  .join('\n')}
<h2>Skipped (${skippedTotal})</h2>
${[...skippedByReason]
  .map(
    ([reason, rows]) =>
      `<details><summary>${esc(WHY[reason as SkipReason])}: ${rows.length}</summary><table><tr><th>Title</th><th>Why</th></tr>${rows
        .map((s) => `<tr><td>${esc(describe(s.item))}</td><td>${esc(WHY[s.reason])}</td></tr>`)
        .join('\n')}</table></details>`,
  )
  .join('\n')}`;
}

function showName(item: Item): string {
  if (item.kind === 'movie') return item.title;
  return item.series.year ? `${item.series.title} (${item.series.year})` : item.series.title;
}

function describe(item: Item): string {
  if (item.kind === 'movie') return item.year ? `${item.title} (${item.year})` : item.title;
  const se = `S${String(item.season).padStart(2, '0')}E${String(item.episode).padStart(2, '0')}`;
  return `${item.series.title} ${se}${item.title ? `: ${item.title}` : ''}`;
}

function groupBy<T>(rows: T[], key: (row: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const group = groups.get(key(row));
    if (group) group.push(row);
    else groups.set(key(row), [row]);
  }
  return groups;
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}
