import { check } from '../lib/check.js';
import { PERMISSIONS } from '../infra/db.js';
import { ApiError, bad, missing } from '../lib/errors.js';

/** Roles and what they may do, from the database, kept for a few seconds in each process. */
export function makeRoles({ db }) {
  let kept = null, at = 0;
  async function all() {
    if (!kept || Date.now() - at > 5000) { kept = Object.fromEntries((await db.list('roles', {})).map((r) => [r.id, r.rights])); at = Date.now(); }
    return kept;
  }
  const rights = async (role) => (await all())[role] ?? [];
  return {
    rights, may: async (role, right) => (await rights(role)).includes(right),
    list: async () => ({ permissions: PERMISSIONS, roles: await Promise.all((await db.list('roles', {})).sort((a, b) => b.builtin - a.builtin || a.title.localeCompare(b.title)).map(async (r) => ({ name: r.id, title: r.title, builtin: r.builtin, rights: r.rights, people: await db.count('staff', { role: r.id }) }))) }),
    async save(name, b, by) {
      const title = check.text(b.title, 'a name', { min: 2, max: 30 }), list = [...new Set(Array.isArray(b.rights) ? b.rights : [])];
      const mine = await rights(by); if (by !== 'owner' && list.some((r) => !mine.includes(r))) throw new ApiError(403, 'You can only give away what you may do yourself');
      if (name === by) bad('You cannot change your own role');
      if (name === 'owner') bad('The owner can always do everything');
      const known = new Set(PERMISSIONS.map((p) => p.name)); if (!list.length || list.some((r) => !known.has(r))) bad('Choose what this role may do');
      if (name) { if (!await db.set('roles', { id: name }, { title, rights: list })) missing(); }
      else { name = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30); if (name.length < 2) bad('Use English letters in the name'); if (!await db.addNew('roles', { id: name, title, rights: list })) bad('This role already exists'); }
      at = 0; return { name, title, rights: list };
    },
    async remove(name) { if (await db.exists('staff', { role: name })) throw new ApiError(409, 'Somebody still has this role. Give them another one first.'); if (!await db.del('roles', { id: name, builtin: false })) bad('This role cannot be deleted'); at = 0; },
  };
}
