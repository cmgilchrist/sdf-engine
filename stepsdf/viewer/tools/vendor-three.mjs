// npm postinstall: keeps vendor/ in sync with node_modules/three. Cross-platform, zero dependencies.
// vendor/three.module.min.js is a committed single-file minified ESM bundle (three.module.js +
// three.core.js, built once with `esbuild --bundle --minify --format=esm`), so the viewer works
// without `npm install`. three >= r17x publishes no *.min.js, so if the installed three version
// differs from the vendored one we fall back to copying the unminified build plus a re-export shim.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = path.join(root, 'node_modules', 'three');
const dst = path.join(root, 'vendor');

if (!fs.existsSync(path.join(src, 'package.json'))) {
  console.warn('[vendor-three] node_modules/three not found; keeping existing vendor/ files.');
  process.exit(0);
}
const version = JSON.parse(fs.readFileSync(path.join(src, 'package.json'), 'utf8')).version;
const verFile = path.join(dst, 'VERSION-three.txt');
const vendored = fs.existsSync(verFile) ? fs.readFileSync(verFile, 'utf8').trim() : '';
const copy = (from, to) => {
  const a = path.join(src, from), b = path.join(dst, to);
  if (!fs.existsSync(a)) return console.warn(`[vendor-three] missing ${from} (three ${version})`);
  fs.mkdirSync(path.dirname(b), { recursive: true });
  fs.copyFileSync(a, b);
};
copy('examples/jsm/controls/OrbitControls.js', 'addons/controls/OrbitControls.js');
copy('LICENSE', 'LICENSE-three.txt');
if (vendored === `three ${version}` && fs.existsSync(path.join(dst, 'three.module.min.js'))) {
  console.log(`[vendor-three] vendor/three.module.min.js already matches three ${version}`);
} else {
  copy('build/three.module.js', 'three.module.js');
  copy('build/three.core.js', 'three.core.js');
  fs.writeFileSync(path.join(dst, 'three.module.min.js'),
    `// three ${version}: no minified build available; re-export the unminified module.\nexport * from './three.module.js';\n`);
  fs.writeFileSync(verFile, `three ${version}\n`);
  console.log(`[vendor-three] three ${version}: copied unminified build + shim into vendor/`);
}
