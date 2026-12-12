// Library entry sources. A source is `get(name) -> Promise<Response>` for files of one library entry
// (manifest.json, sdf.bin, kinematics.json, ...). The runtime never assumes where data lives: entries
// come from a URL folder (`?lib=` / server mount) or from a folder the user picks on disk.

/** files under a base URL (trailing slash optional) */
export function urlSource(base) {
  const b = String(base).endsWith('/') ? String(base) : String(base) + '/';
  const get = (name, init) => fetch(b + name, init);
  get.base = b;
  get.label = b;
  return get;
}

/**
 * Entries from a user-picked folder: <input type=file webkitdirectory> FileList, drag-and-drop File[]
 * (with webkitRelativePath), or [{path, file}] pairs. The picked folder may be one entry (contains
 * manifest.json) or a library (subfolders with manifest.json).
 * @returns {{ids:string[], entry(id):get}}  id '' = the picked folder itself is an entry
 */
export function filesLibrary(files) {
  const map = new Map(); // relative path below the picked folder -> File
  for (const f of files) {
    const file = f.file || f;
    const rel = String(f.path || file.webkitRelativePath || file.name).replace(/\\/g, '/');
    map.set(rel.split('/').slice(1).join('/') || rel, file); // drop the picked folder's own name
  }
  const ids = [];
  if (map.has('manifest.json')) ids.push('');
  for (const k of map.keys()) { const m = k.match(/^([^/]+)\/manifest\.json$/); if (m) ids.push(m[1]); }
  ids.sort((a, b) => (a.startsWith('_') - b.startsWith('_')) || a.localeCompare(b));
  const entry = (id) => {
    const pre = id ? id + '/' : '';
    const get = async (name) => {
      const f = map.get(pre + name);
      if (!f) return new Response(null, { status: 404, statusText: 'not in picked folder' });
      return new Response(f, { headers: { 'Content-Length': String(f.size) } });
    };
    get.label = id || '(picked folder)';
    return get;
  };
  return { ids, entry };
}

/** library index for a URL root: <root>index.json if served, else [] */
export async function fetchIndex(root) {
  try {
    const r = await fetch(String(root).replace(/\/?$/, '/') + 'index.json', { cache: 'no-store' });
    if (!r.ok) return [];
    const j = await r.json();
    return Array.isArray(j) ? j : Array.isArray(j.models) ? j.models : [];
  } catch { return []; }
}
