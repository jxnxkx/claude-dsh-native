import fs from 'node:fs';
import path from 'node:path';

// Copy only the installed plugin code into the test home. Do not read real
// session data, .env, credentials, profile patches, or the user's Bili config.
export function stageBiliPackage(dsh, sourceModules) {
  const profile = path.join(dsh, 'profiles', 'desktop');
  const source = path.join(sourceModules, 'billion-context');
  const target = path.join(profile, 'node_modules', 'billion-context');
  const { version } = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8'));
  fs.mkdirSync(target, { recursive: true });
  for (const part of ['package.json', 'dsh.bundle.patch.yml', 'dist']) {
    fs.cpSync(path.join(source, part), path.join(target, part), { recursive: true });
  }
  const zod = path.join(sourceModules, 'zod');
  if (fs.existsSync(zod)) fs.cpSync(zod, path.join(profile, 'node_modules', 'zod'), { recursive: true });
  fs.writeFileSync(path.join(profile, 'package.json'), JSON.stringify({
    dependencies: { 'billion-context': version },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'billion-context'] } },
  }));
  return version;
}
