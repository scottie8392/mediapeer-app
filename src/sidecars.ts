// Files Emby and Jellyfin write into a media folder when a library saves NFO files and artwork with the media.
// Names seen on Emby 4.10 and Jellyfin 12.4 (2026-12-11), plus thumbnail (.bif), trickplay, extrafanart and
// metadata folders, which either server can be set to save there.

// What to delete in one folder: files by name, and inside a folder of that name, files by name.
export type Sidecars = {
  file(name: string): boolean;
  folder(name: string): ((name: string) => boolean) | undefined;
};

const ART = 'poster|folder|cover|fanart|backdrop|background|banner|clearart|clearlogo|logo|landscape|thumb|disc|discart|art';
const IMAGE = 'jpe?g|png|webp';
const MEDIA_FILE_SUFFIX = new RegExp(`^(?:\\.nfo|-(?:${ART})\\d*\\.(?:${IMAGE})|(?:-\\d+)+\\.bif)$`, 'i');
const IMAGE_SUFFIX = new RegExp(`^\\.(?:${IMAGE})$`, 'i');
const TITLE_FILE = new RegExp(`^(?:\\.DS_Store|Thumbs\\.db|desktop\\.ini|(?:movie|tvshow|season)\\.nfo|(?:${ART})\\d*\\.(?:${IMAGE})|season(?:\\d+|-specials|-all)-(?:${ART})\\.(?:${IMAGE}))$`, 'i');
const TITLE_FOLDER = /^(?:extrafanart|extrathumbs|metadata)$/i;
const IMAGE_FILE = new RegExp(`\\.(?:${IMAGE})$`, 'i');

// Named after one media file: "Film (2001).nfo", "Show - S01E01-thumb.jpg", "Film (2001)-320-10.bif",
// "Film (2001).trickplay/", "metadata/Show - S01E01.jpg". A longer name, such as "Show - S01E01-E02.nfo", is another file's.
export function mediaFileSidecars(stem: string): Sidecars {
  const named = (name: string, suffix: RegExp) => name.startsWith(stem) && suffix.test(name.slice(stem.length));
  return {
    file: (name) => named(name, MEDIA_FILE_SUFFIX),
    folder: (name) => {
      if (name === `${stem}.trickplay`) return (inside) => IMAGE_FILE.test(inside);
      if (name.toLowerCase() === 'metadata') return (inside) => named(inside, IMAGE_SUFFIX);
      return undefined;
    },
  };
}

// For the movie, show or season a folder holds: "movie.nfo", "tvshow.nfo", "season.nfo", "poster.jpg",
// "fanart1.jpg", "season01-poster.jpg", and the extrafanart, extrathumbs and metadata folders.
export const TITLE_SIDECARS: Sidecars = {
  file: (name) => TITLE_FILE.test(name),
  folder: (name) => (TITLE_FOLDER.test(name) ? (inside) => IMAGE_FILE.test(inside) : undefined),
};
