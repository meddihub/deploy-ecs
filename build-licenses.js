'use strict';

const fs = require('node:fs');
const path = require('node:path');

const metafile = 'dist/meta.json';
const inputs = Object.keys(
  JSON.parse(fs.readFileSync(metafile, 'utf8')).inputs,
);
const packages = new Set();
for (const input of inputs) {
  const match = input.match(/(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)/);
  if (match) packages.add(match[1]);
}

const notices = new Map();
for (const name of [...packages].sort()) {
  const directory = path.join('node_modules', name);
  const metadata = JSON.parse(
    fs.readFileSync(path.join(directory, 'package.json'), 'utf8'),
  );
  let license = ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'COPYING']
    .map((file) => path.join(directory, file))
    .find((file) => fs.existsSync(file));
  if (
    !license &&
    name.startsWith('@aws-sdk/') &&
    metadata.license === 'Apache-2.0'
  ) {
    license = 'node_modules/@aws-sdk/client-ecs/LICENSE';
  }
  if (!license) throw new Error(`Missing license file for ${name}`);
  const text = fs.readFileSync(license, 'utf8').trim();
  if (!notices.has(text)) notices.set(text, []);
  notices.get(text).push(`${name}@${metadata.version} (${metadata.license})`);
}
const sections = [...notices].map(
  ([text, names]) => `${names.join('\n')}\n\n${text}`,
);
fs.writeFileSync(
  'dist/LICENSES.txt',
  `${sections.join('\n\n--------------------\n\n')}\n`,
);
fs.unlinkSync(metafile);
