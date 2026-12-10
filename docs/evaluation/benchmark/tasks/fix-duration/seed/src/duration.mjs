export function parseDuration(s) {
  const h = /(\d+)h/.exec(s);
  const sec = /(\d+)s/.exec(s);
  return (h ? Number(h[1]) * 3600 : 0) + (sec ? Number(sec[1]) : 0);
}
