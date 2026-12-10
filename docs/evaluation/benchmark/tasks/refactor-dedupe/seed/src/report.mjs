export function formatUser(u) {
  const name = u.name.trim();
  const tag = name.length > 10 ? name.slice(0, 10) + '...' : name;
  return `[user] ${tag} <${u.email.toLowerCase()}>`;
}

export function formatOwner(o) {
  const name = o.name.trim();
  const tag = name.length > 10 ? name.slice(0, 10) + '...' : name;
  return `[owner] ${tag} <${o.email.toLowerCase()}>`;
}
