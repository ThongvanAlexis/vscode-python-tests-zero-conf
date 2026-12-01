// Bundles src/extension.ts into dist/extension.js (one CommonJS file, `vscode` left external).
//   node esbuild.mjs               development build with source map
//   node esbuild.mjs --production  minified build used for the .vsix
//   node esbuild.mjs --watch       rebuild on every change
//   node esbuild.mjs --tests       integration tests into dist-test/
import * as esbuild from 'esbuild';

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');
const tests = process.argv.includes('--tests');

const options = {
  ...(tests
    ? {
        entryPoints: ['test/integration/suite.ts', 'test/integration/runTest.ts'],
        outdir: 'dist-test',
        external: ['vscode', '@vscode/test-electron'],
      }
    : { entryPoints: ['src/extension.ts'], outfile: 'dist/extension.js', external: ['vscode'] }),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  sourcemap: !production,
  minify: production,
  logLevel: 'info',
};

if (watch) {
  const context = await esbuild.context(options);
  await context.watch();
} else {
  await esbuild.build(options);
}
