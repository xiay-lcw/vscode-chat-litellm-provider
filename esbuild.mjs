import * as esbuild from 'esbuild';
import { copyFileSync, mkdirSync } from 'fs';

const watch = process.argv.includes('--watch');
const minify = process.argv.includes('--minify');

// Copy wslBridgeWorker.js to dist/ as a static resource (not bundled)
mkdirSync('dist', { recursive: true });
copyFileSync('src/wslBridgeWorker.js', 'dist/wslBridgeWorker.js');

const ctx = await esbuild.context({
  entryPoints: ['src/extension.ts'],
  bundle: true,
  outfile: 'dist/extension.js',
  external: ['vscode'],
  format: 'cjs',
  platform: 'node',
  sourcemap: true,
  minify,
});

if (watch) {
  await ctx.watch();
} else {
  await ctx.rebuild();
  await ctx.dispose();
}
