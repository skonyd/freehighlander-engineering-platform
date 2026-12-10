export function slugify(s) {
  return s.toLowerCase().replace(/[^a-z]+/g, '-');
}
