import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const workflow = readFileSync('.github/workflows/release.yml', 'utf8');
const publishJob = workflow.split('\n  publish:\n')[1].split('\n  bootstrap-finalize:')[0];
const version = '0.2.0';
const filename = `agntk-codegraph-mcp-${version}.tgz`;
const artifact = 'verified tarball';
const integrity = `sha512-${createHash('sha512').update(artifact).digest('base64')}`;

// Execute the workflow's Bash with local command doubles, never a live publish.
function runStep(name: string, commands: string) {
  const step = publishJob.split(`- name: ${name}\n`)[1].split('\n      - name:')[0];
  const script = step.split('run: ')[1].replace(/^\|\n/, '');
  const cwd = mkdtempSync(join(tmpdir(), 'publish-workflow-'));
  try {
    mkdirSync(join(cwd, 'tmp/release'), { recursive: true });
    writeFileSync(join(cwd, 'tmp/release', filename), artifact);
    return spawnSync('bash', ['-eo', 'pipefail', '-c', `
      npm() { echo "unexpected npm call" >&2; return 1; }
      gh() { echo "unexpected gh call" >&2; return 1; }
      sleep() { echo "sleep $1"; SECONDS=$((SECONDS + $1)); }
      ${commands}
      ${script}
    `], { cwd, encoding: 'utf8', timeout: 5000, env: { HOME: cwd, PATH: process.env.PATH, VERSION: version, FILENAME: filename } });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

describe('publish job', () => {
  it('continues when npm first lists the version after several minutes', () => {
    const result = runStep('Wait for registry propagation', `
      npm() { [[ "$2" == "@agntk/codegraph-mcp@$VERSION" && $SECONDS -ge 180 ]] && echo '"0.2.0"'; }
    `);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('sleep 15');
  });

  it('times out with the package and wait period', () => {
    const result = runStep('Wait for registry propagation', 'npm() { return 1; }');
    expect(result.status).toBe(1);
    expect(result.stdout.match(/sleep 15/g)).toHaveLength(60);
    expect(result.stderr).toContain('@agntk/codegraph-mcp@0.2.0');
    expect(result.stderr).toContain('15 minutes');
  });

  function publish(response: object | null, status: number) {
    return runStep('Publish with trusted publishing', `
      npm() {
        if [[ "$1" == publish ]]; then echo "$*"; return 0; fi
        [[ "$1" == view && "$2" == "@agntk/codegraph-mcp@$VERSION" ]] || return 1
        echo '${response ? JSON.stringify(response) : ""}'
        return ${status}
      }
    `);
  }

  it('publishes the verified tarball only on an explicit npm 404', () => {
    const result = publish({ error: { code: 'E404' } }, 1);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe(`publish tmp/release/${filename} --access public`);
  });

  it('skips publication when the exact version matches the verified tarball', () => {
    const result = publish({ version, 'dist.integrity': integrity }, 0);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain('publish tmp/');
  });

  it.each([
    [{ version, 'dist.integrity': 'sha512-other' }, 0],
    [{ version }, 0],
    [{ version: '0.2.1', 'dist.integrity': integrity }, 0],
    [{ error: { code: 'E401' } }, 1],
    [null, 1],
    [null, 0],
  ] as const)('refuses to publish on unsafe metadata %j', (response, status) => {
    const result = publish(response, status);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('@agntk/codegraph-mcp@0.2.0');
    expect(result.stdout).not.toContain('publish tmp/');
  });

  it('stops before the smoke test if npm serves a different tarball', () => {
    const result = runStep('Verify registry package', `
      npm() { echo different > "tmp/registry/$FILENAME"; }
      node() { echo "smoke ran"; }
    `);
    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain('smoke ran');
  });

  it('propagates a failure to create a missing release', () => {
    const result = runStep('Create verified GitHub release', 'gh() { return 1; }');
    expect(result.status).toBe(1);
  });

  it.each([0, 1])('creates only a missing GitHub release (view status %i)', (status) => {
    const result = runStep('Create verified GitHub release', `
      gh() {
        if [[ "$2" == view && "$3" == "v$VERSION" ]]; then return ${status}; fi
        echo "$*"
      }
    `);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.includes('release create v0.2.0')).toBe(status !== 0);
  });
});
