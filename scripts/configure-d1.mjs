import { readFile, writeFile } from 'node:fs/promises';

const id = process.env.CLOUDFLARE_D1_DATABASE_ID;
if (!id || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id) || /^0+(?:-0+)+$/.test(id)) {
  throw new Error('CLOUDFLARE_D1_DATABASE_ID должен содержать UUID базы Cloudflare D1.');
}
const path = new URL('../wrangler.toml', import.meta.url);
const config = await readFile(path, 'utf8');
const entry = /^database_id = "[0-9a-f-]+"$/mi;
if (!entry.test(config)) throw new Error('В wrangler.toml отсутствует database_id.');
await writeFile(path, config.replace(entry, `database_id = "${id.toLowerCase()}"`));
