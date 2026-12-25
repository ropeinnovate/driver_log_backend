/**
 * npm run migrate | migrate:rollback | seed | create-admin -- --name "..." --phone 080... [--email ...]
 */
import { parseArgs } from 'node:util';
import { db } from './knex.js';
import { migrate, rollback } from './migrator.js';
import { seedDev } from './seed.js';
import { isProd } from '../config/env.js';
import { normalisePhone } from '../lib/phone.js';
import { issueOneTimePassword } from '../modules/auth/otp.js';

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  switch (command) {
    case 'migrate': {
      const [batch, names] = await migrate(db);
      console.log(names.length ? `Batch ${batch}: ${names.join(', ')}` : 'Already up to date.');
      break;
    }
    case 'rollback': {
      const [, names] = await rollback(db);
      console.log(names.length ? `Rolled back: ${names.join(', ')}` : 'Nothing to roll back.');
      break;
    }
    case 'seed': {
      if (isProd) throw new Error('Refusing to seed demo data in production. Use create-admin.');
      await seedDev(db);
      break;
    }
    case 'create-admin': {
      // The first account on a new server: a super admin, who then adds everyone else.
      const { values } = parseArgs({ args: rest, options: { name: { type: 'string' }, phone: { type: 'string' }, email: { type: 'string' }, role: { type: 'string', default: 'super_admin' } } });
      if (!values.name || !values.phone) throw new Error('Usage: create-admin --name "Full Name" --phone 0803... [--email a@b.com] [--role admin|super_admin]');
      if (values.role !== 'admin' && values.role !== 'super_admin') throw new Error('--role must be admin or super_admin');
      const phone = normalisePhone(values.phone);
      if (!phone) throw new Error('Invalid phone number');
      const exists = await db('users').where({ phone }).first();
      if (exists) throw new Error(`A user with ${phone} already exists (id ${exists.id})`);
      const [id] = await db('users').insert({ name: values.name, phone, email: values.email ?? null, role: values.role, must_change_password: true });
      const { otp, expiresAt } = await issueOneTimePassword(db, id);
      await db('audit_log').insert({ action: 'user.create_admin_cli', entity_type: 'user', entity_id: String(id), after: JSON.stringify({ name: values.name, phone, role: values.role }) });
      console.log(`${values.role === 'super_admin' ? 'Super admin' : 'Admin'} created (id ${id}). One-time password: ${otp}  (expires ${expiresAt.toISOString()})`);
      console.log(`Log in with the phone number${values.email ? ' or email' : ''} and this password; you will be asked to set a new one.`);
      break;
    }
    default:
      throw new Error(`Unknown command "${command}". Use migrate, rollback, seed or create-admin.`);
  }
}

main()
  .then(() => db.destroy())
  .catch(async (err) => {
    console.error(err instanceof Error ? err.message : err);
    await db.destroy();
    process.exit(1);
  });
