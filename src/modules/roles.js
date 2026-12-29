import { check } from '../lib/check.js';
import { ApiError, bad, missing } from '../lib/errors.js';

/** Roles and what they may do, from the database, kept for a few seconds in each process. */
export function makeRoles({ db }) {
  let kept = null, at = 0;
  async function all() {
    if (!kept || Date.now() - at > 5000) { kept = Object.fromEntries((await db.all('SELECT r.name, array_agg(p.permission) FILTER (WHERE p.permission IS NOT NULL) rights FROM roles r LEFT JOIN role_permissions p ON p.role = r.name GROUP BY 1')).map((r) => [r.name, r.rights ?? []])); at = Date.now(); }
    return kept;
  }
  const rights = async (role) => (await all())[role] ?? [];
  return {
    rights, may: async (role, right) => (await rights(role)).includes(right),
    list: async () => ({ permissions: await db.all('SELECT name, about FROM permissions ORDER BY sort'), roles: await db.all('SELECT r.name, r.title, r.builtin, COALESCE(array_agg(p.permission) FILTER (WHERE p.permission IS NOT NULL), \'{}\') rights, (SELECT count(*) FROM staff s WHERE s.role = r.name) people FROM roles r LEFT JOIN role_permissions p ON p.role = r.name GROUP BY r.name ORDER BY r.builtin DESC, r.title') }),
    async save(name, b, by) {
      const title = check.text(b.title, 'a name', { min: 2, max: 30 }), list = [...new Set(Array.isArray(b.rights) ? b.rights : [])];
      const mine = await rights(by); if (by !== 'owner' && list.some((r) => !mine.includes(r))) throw new ApiError(403, 'You can only give away what you may do yourself');
      if (name === by) bad('You cannot change your own role');
      if (name === 'owner') bad('The owner can always do everything');
      await db.tx(async (t) => {
        const known = new Set((await t.all('SELECT name FROM permissions')).map((p) => p.name)); if (!list.length || list.some((r) => !known.has(r))) bad('Choose what this role may do');
        if (name) { if (!(await t.run('UPDATE roles SET title = $2 WHERE name = $1', name, title))) missing(); }
        else { name = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30); if (name.length < 2) bad('Use English letters in the name'); if (!(await t.run('INSERT INTO roles (name, title) VALUES ($1,$2) ON CONFLICT DO NOTHING', name, title))) bad('This role already exists'); }
        await t.run('DELETE FROM role_permissions WHERE role = $1', name); await t.run('INSERT INTO role_permissions SELECT $1, unnest($2::text[])', name, list);
      });
      at = 0; return { name, title, rights: list };
    },
    async remove(name) { if (await db.get('SELECT 1 FROM staff WHERE role = $1', name)) throw new ApiError(409, 'Somebody still has this role. Give them another one first.'); if (!(await db.run('DELETE FROM roles WHERE name = $1 AND NOT builtin', name))) bad('This role cannot be deleted'); at = 0; },
  };
}
