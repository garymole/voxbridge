import fs from 'node:fs';
import path from 'node:path';
import esbuild from 'esbuild';

const watch = process.argv.includes('--watch');
const rootDir = process.cwd();
const distDir = path.join(rootDir, 'dist');

function copyStaticAssets() {
  fs.mkdirSync(distDir, { recursive: true });
  fs.cpSync(path.join(rootDir, 'public'), distDir, { recursive: true });

  const staticFiles = [
    ['src/offscreen/offscreen.html', 'offscreen.html'],
    ['src/popup/popup.html', 'popup.html'],
    ['src/popup/popup.css', 'popup.css'],
    ['src/options/options.html', 'options.html'],
    ['src/options/options.css', 'options.css'],
    ['src/content/content.css', 'content.css'],
  ];

  for (const [srcRel, destRel] of staticFiles) {
    const srcPath = path.join(rootDir, srcRel);
    const destPath = path.join(distDir, destRel);
    if (fs.existsSync(srcPath)) {
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

const builds = [
  {
    entryPoints: ['src/background/index.ts'],
    outfile: 'dist/background.js',
    format: 'esm',
  },
  {
    entryPoints: ['src/offscreen/index.ts'],
    outfile: 'dist/offscreen.js',
    format: 'iife',
  },
  {
    entryPoints: ['src/offscreen/pcm-capture-worklet.ts'],
    outfile: 'dist/pcm-capture-worklet.js',
    format: 'iife',
  },
  {
    entryPoints: ['src/popup/index.ts'],
    outfile: 'dist/popup.js',
    format: 'iife',
  },
  {
    entryPoints: ['src/options/index.ts'],
    outfile: 'dist/options.js',
    format: 'iife',
  },
  {
    entryPoints: ['src/content/index.ts'],
    outfile: 'dist/content.js',
    format: 'iife',
  },
];

const commonOptions = {
  bundle: true,
  sourcemap: false,
  target: ['chrome120'],
  logLevel: 'info',
  define: {
    'process.env.NODE_ENV': '"production"',
  },
};

async function run() {
  copyStaticAssets();

  if (watch) {
    const contexts = await Promise.all(
      builds.map((cfg) => esbuild.context({ ...commonOptions, ...cfg }))
    );
    await Promise.all(contexts.map((ctx) => ctx.watch()));
    console.log('[VoxBridge] Watching for changes...');
    return;
  }

  await Promise.all(
    builds.map((cfg) => esbuild.build({ ...commonOptions, ...cfg }))
  );
  console.log('[VoxBridge] Build completed -> dist/');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
