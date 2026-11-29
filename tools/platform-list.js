'use strict';
// Finds the ids to put in .env:  npm run platform:list
// Logs in to the platform with SERVICE_EMAIL / SERVICE_PASSWORD (or the
// credentials given as arguments) and lists the experiences that account can
// see, with their experience and lab ids. Read-only.
//
//   npm run platform:list
//   npm run platform:list -- someone@fi.uba.ar 'their password'

const { loadEnvFile } = require('../server/config');
const { createPlatform } = require('../server/platform');

loadEnvFile();
const apiUrl = (process.env.PLATFORM_API_URL || '').replace(/\/+$/, '');
const email = process.argv[2] || process.env.SERVICE_EMAIL;
const password = process.argv[3] || process.env.SERVICE_PASSWORD;

(async () => {
  if (!apiUrl) throw new Error('PLATFORM_API_URL is not set in .env');
  if (!email || !password) throw new Error('Set SERVICE_EMAIL and SERVICE_PASSWORD in .env, or pass email and password as arguments');
  const platform = createPlatform({ apiUrl });
  console.log(`Platform: ${apiUrl}`);
  try {
    console.log(`API version: ${JSON.stringify(await platform.version())}`);
  } catch (e) {
    console.log(`API version: could not be read (${e.status || 'network'} ${e.message})`);
  }
  const login = await platform.login(email, password);
  const u = login.user_info || {};
  console.log(`Signed in as ${u.name || ''} ${u.surname || ''} <${u.email || email}>\n`);

  let page = 1, total = 0;
  for (;;) {
    const r = await platform.experiences(login.access_token, { page, per_page: 100 });
    const list = Array.isArray(r) ? r : r.data || [];
    for (const x of list) {
      total += 1;
      console.log(`${x.name}`);
      console.log(`  EXPERIENCE_ID=${x.id}`);
      console.log(`  LAB_ID=${x.lab ? x.lab.id : '(not given)'}   (${x.lab ? x.lab.name : ''})`);
      if (x.url) console.log(`  url: ${x.url}`);
      console.log('');
    }
    if (!r.pagination || !r.pagination.has_next) break;
    page += 1;
  }
  if (!total) console.log('No experiences visible to this account.');
})().catch((e) => {
  console.error(`Failed: ${e.status ? `HTTP ${e.status} ` : ''}${e.message}`);
  process.exit(1);
});
