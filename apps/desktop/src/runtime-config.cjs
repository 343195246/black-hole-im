const { readFile } = require('node:fs/promises');
const { join } = require('node:path');
const { parseEnv } = require('node:util');

async function desktopConfig({
  packaged,
  env = process.env,
  envFile = join(__dirname, '..', '..', '..', '.env'),
}) {
  let local = {};
  if (!packaged) {
    try {
      local = parseEnv(await readFile(envFile, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  const setting = name => env[name] || local[name];
  const fixtures = !packaged && setting('BLACK_HOLE_IM_DESKTOP_FIXTURES') === '1';
  const explicitUrl = setting('BLACK_HOLE_IM_API_URL');
  const url = explicitUrl || (fixtures
    ? 'http://' + (setting('IM_ADDR') || '127.0.0.1:8080')
    : 'https://localhost:8080');
  return { url, fixtures };
}

module.exports = { desktopConfig };
