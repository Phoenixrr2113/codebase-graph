#!/usr/bin/env node

import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { createPublishedManifest } from './lib/package-metadata.mjs';

const packageDirectory = dirname(fileURLToPath(import.meta.url));
const rootDirectory = resolve(packageDirectory, '../..');
const outputDirectory = resolve(packageDirectory, 'dist');
const serverEntry = resolve(rootDirectory, 'packages/mcp-server/dist/index.js');
const dashboardServerEntry = resolve(rootDirectory, 'packages/api/dist/index.js');
const dashboardEsmLoader = resolve(rootDirectory, 'packages/api/dist/esm-loader.js');
const dashboardAssets = resolve(rootDirectory, 'packages/dashboard/dist');

function readManifest(relativePath) {
  const path = resolve(rootDirectory, relativePath);
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new TypeError(`${relativePath} must contain a JSON object`);
  }
  return parsed;
}

if (!existsSync(serverEntry)) {
  throw new Error(
    'Missing packages/mcp-server/dist/index.js. Build workspace packages before creating the npm distribution.',
  );
}

if (!existsSync(dashboardServerEntry)) {
  throw new Error(
    'Missing packages/api/dist/index.js. Build workspace packages before creating the npm distribution.',
  );
}

if (!existsSync(dashboardEsmLoader)) {
  throw new Error(
    'Missing packages/api/dist/esm-loader.js. Build the API package before creating the npm distribution.',
  );
}

if (!existsSync(resolve(dashboardAssets, 'index.html'))) {
  throw new Error(
    'Missing packages/dashboard/dist/index.html. Run "pnpm --filter @codegraph/dashboard build" first.',
  );
}

const packageManifest = readManifest('packages/npm-package/package.json');
const dependencyManifests = Object.fromEntries(
  [
    'packages/mcp-server/package.json',
    'packages/plugin-nlp/package.json',
    'packages/plugin-go/package.json',
    'packages/plugin-python/package.json',
    'packages/plugin-rust/package.json',
    'packages/plugin-typescript/package.json',
    'packages/plugin-languages/package.json',
    'packages/graph/package.json',
  ].map((path) => {
    const manifest = readManifest(path);
    if (typeof manifest.name !== 'string') {
      throw new TypeError(`${path} must define a package name`);
    }
    return [manifest.name, manifest];
  }),
);
const publishedManifest = createPublishedManifest({ packageManifest, dependencyManifests });
const externalPackages = [
  ...Object.keys(publishedManifest.dependencies),
  // Keep the external driver bundled even when npm omits embedded storage.
  ...Object.keys(publishedManifest.optionalDependencies).filter((name) => name !== 'falkordb'),
];

rmSync(outputDirectory, { recursive: true, force: true });
mkdirSync(resolve(outputDirectory, 'server'), { recursive: true });
mkdirSync(resolve(outputDirectory, 'bin'), { recursive: true });

// One split build: the MCP server and the dashboard server share almost all of
// their code (parsers, graph layer, plugins). Bundling them separately emitted
// that payload twice and roughly doubled the published package.
await build({
  entryPoints: {
    index: serverEntry,
    dashboard: dashboardServerEntry,
  },
  outdir: resolve(outputDirectory, 'server'),
  outExtension: { '.js': '.mjs' },
  bundle: true,
  splitting: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  sourcemap: false,
  conditions: ['import', 'node'],
  banner: {
    js: 'import { createRequire as __bundleRequire } from "node:module"; const require = __bundleRequire(import.meta.url);',
  },
  external: externalPackages,
  logLevel: 'info',
});

cpSync(dashboardEsmLoader, resolve(outputDirectory, 'server', 'esm-loader.js'));

// The dashboard is served from <package>/dashboard, which is what
// resolveDashboardDir() looks for relative to the bundled server.
cpSync(dashboardAssets, resolve(outputDirectory, 'dashboard'), { recursive: true });

for (const binName of ['codegraph-mcp.mjs', 'codegraph-dashboard.mjs']) {
  const source = resolve(packageDirectory, 'bin', binName);
  const destination = resolve(outputDirectory, 'bin', binName);
  cpSync(source, destination);
  chmodSync(destination, 0o755);
}
cpSync(resolve(rootDirectory, 'LICENSE'), resolve(outputDirectory, 'LICENSE'));

writeFileSync(
  resolve(outputDirectory, 'package.json'),
  `${JSON.stringify(publishedManifest, null, 2)}\n`,
);
cpSync(resolve(packageDirectory, 'README.md'), resolve(outputDirectory, 'README.md'));

const bundleBytes = readFileSync(resolve(outputDirectory, 'server/index.mjs')).byteLength;
console.log(`Built @agntk/codegraph-mcp staging directory (${(bundleBytes / 1024 / 1024).toFixed(1)} MB bundle).`);
console.log('Canonical package command: pnpm pack:npm');
