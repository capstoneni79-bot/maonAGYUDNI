/**
 * Creates the first Super Admin account.
 *
 * The app only lets a signed-in administrator create accounts, so a fresh
 * database with an empty `users` table has no way to sign in. Run this once:
 *
 *   SUPER_ADMIN_EMAIL=you@example.com \
 *   SUPER_ADMIN_PASSWORD='a strong password' \
 *   SUPER_ADMIN_NAME='Your Name' \
 *   SUPER_ADMIN_USERNAME=superadmin \
 *   npx tsx --env-file=.env.local scripts/create-super-admin.ts
 *
 * Needs DATABASE_URL, SUPABASE_URL and SUPABASE_SECRET_KEY (server-only key)
 * in the environment. If the Supabase Auth user already exists, its id is
 * reused and only the application profile is created or promoted.
 */
import 'dotenv/config';
import { supabaseAdminClient, getSupabaseAdminConfigError } from '../src/lib/supabaseServer.ts';
import { getUserByAuthUserId, insertUserProfile, upsertUser } from '../src/db/users.ts';
import { initPostgresTables, pool } from '../src/db/index.ts';

async function findAuthUserIdByEmail(email: string): Promise<string | null> {
  for (let page = 1; page <= 50; page += 1) {
    const { data, error } = await supabaseAdminClient!.auth.admin.listUsers({ page, perPage: 200 });
    if (error) throw new Error(`Could not list Supabase Auth users: ${error.message}`);
    const authUsers = (data?.users || []) as Array<{ id: string; email?: string }>;
    const match = authUsers.find(user => user.email?.toLowerCase() === email);
    if (match) return match.id;
    if (authUsers.length < 200) return null;
  }
  return null;
}

async function main() {
  const email = process.env.SUPER_ADMIN_EMAIL?.trim().toLowerCase();
  const password = process.env.SUPER_ADMIN_PASSWORD || '';
  const name = process.env.SUPER_ADMIN_NAME?.trim() || 'Super Administrator';
  const username = (process.env.SUPER_ADMIN_USERNAME?.trim() || 'superadmin').toLowerCase();

  if (!email) throw new Error('Set SUPER_ADMIN_EMAIL.');
  const configError = getSupabaseAdminConfigError();
  if (configError || !supabaseAdminClient) throw new Error(configError || 'Supabase admin client is not configured.');

  await initPostgresTables();

  let authUserId = await findAuthUserIdByEmail(email);
  if (!authUserId) {
    if (password.length < 8) throw new Error('Set SUPER_ADMIN_PASSWORD (at least 8 characters) to create the Auth user.');
    const { data, error } = await supabaseAdminClient.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      user_metadata: { username, full_name: name },
    });
    if (error || !data.user) throw new Error(`Could not create the Supabase Auth user: ${error?.message || 'no user returned'}`);
    authUserId = data.user.id;
    console.log(`Created Supabase Auth user ${email}.`);
  } else {
    console.log(`Supabase Auth user ${email} already exists; reusing it.`);
  }

  const existing = await getUserByAuthUserId(authUserId);
  if (existing) {
    await upsertUser({ ...existing, role: 'super_admin', active: true, isActive: true, status: 'active' });
    console.log(`Promoted existing profile "${existing.username}" to super_admin.`);
  } else {
    await insertUserProfile({
      uid: username,
      username,
      email,
      authUserId,
      name,
      role: 'super_admin',
      active: true,
      isActive: true,
      status: 'active',
      permissions: [],
    });
    console.log(`Created super_admin profile "${username}". Sign in at /superadmin.`);
  }
}

main()
  .catch(error => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => pool.end().catch(() => {}));
