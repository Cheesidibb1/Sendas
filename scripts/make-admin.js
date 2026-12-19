'use strict';
// Usage: node scripts/make-admin.js <username> [--revoke]
// Honors SENDAS_DATA like the server does.
const { db } = require('../server/db');
const [name, flag] = process.argv.slice(2);
if (!name) { console.error('Usage: node scripts/make-admin.js <username> [--revoke]'); process.exit(1); }
const revoke = flag === '--revoke';
const r = db.prepare('UPDATE users SET is_admin=? WHERE username=?').run(revoke ? 0 : 1, name);
console.log(r.changes ? `${name} is ${revoke ? 'no longer' : 'now'} an admin.` : `No such user: ${name}`);
