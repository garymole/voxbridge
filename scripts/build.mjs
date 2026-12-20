import fs from 'node:fs';
import path from 'node:path';
import esbuild from 'esbuild';

const staticFiles = [
  'src/offscreen/offscreen.html',
  'src/popup/popup.html',
  'src/popup/popup.css',
  'src/options/options.html',
  'src/options/options.css',
  'src/content/content.css',
  'src/shared/theme.css',
];

const scripts = {
  background: 'src/background/index.ts',
  offscreen: 'src/offscreen/index.ts',
  'pcm-capture-worklet': 'src/offscreen/pcm-capture-worklet.ts',
  popup: 'src/popup/index.ts',
  options: 'src/options/index.ts',
  theme: 'src/shared/theme.ts',
  content: 'src/content/index.ts',
};

fs.cpSync('public', 'dist', { recursive: true });
for (const file of staticFiles) fs.copyFileSync(file, path.join('dist', path.basename(file)));

const builds = Object.entries(scripts).map(([name, entry]) => ({
  entryPoints: [entry],
  outfile: `dist/${name}.js`,
  format: name === 'background' ? 'esm' : 'iife', // The manifest loads the worker as a module.
  bundle: true,
  target: ['chrome120'],
  logLevel: 'info',
}));

if (process.argv.includes('--watch')) {
  const contexts = await Promise.all(builds.map((options) => esbuild.context(options)));
  await Promise.all(contexts.map((context) => context.watch()));
  console.log('[VoxBridge] Watching for changes...');
} else {
  await Promise.all(builds.map((options) => esbuild.build(options)));
  console.log('[VoxBridge] Build completed -> dist/');
}
