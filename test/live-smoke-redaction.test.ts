import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createCommandReport, createFinding, sanitizeReport } from '../src/lib/reporting.ts';

// A synthetic token in the GitHub classic PAT shape, built here so no literal token is committed.
const token = `ghp_${'A'.repeat(36)}`;
const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

function liveSmoke(target: string) {
	const result = Bun.spawnSync({
		cmd: [process.execPath, path.resolve('scripts/live-smoke.ts'), target],
		env: {
			...process.env,
			GITHUB_TOKEN: 'test-token',
			STARSYNC_LIVE_SMOKE: '1',
			TARGET_PATH: '',
		},
		stderr: 'pipe',
		stdout: 'pipe',
	});
	return {
		exitCode: result.exitCode,
		output: `${result.stdout.toString()}${result.stderr.toString()}`,
		stderr: result.stderr.toString(),
	};
}

describe('live smoke output redaction', () => {
	test('a caught error naming a credential-bearing path prints it redacted', () => {
		const root = mkdtempSync(path.join(tmpdir(), 'starsync-live-smoke-error-'));
		roots.push(root);
		const result = liveSmoke(path.join(root, `missing-${token}`));
		expect(result.exitCode).toBe(1);
		expect(result.stderr).toContain('[REDACTED]');
		expect(result.output).not.toContain(token);
	});

	test('a usage refusal naming a credential-bearing path prints it redacted', () => {
		const root = mkdtempSync(path.join(tmpdir(), 'starsync-live-smoke-usage-'));
		roots.push(root);
		const file = path.join(root, `archive-${token}`);
		writeFileSync(file, 'not a directory', 'utf8');
		const result = liveSmoke(file);
		expect(result.exitCode).toBe(2);
		expect(result.stderr).toContain('Live smoke target is not a directory');
		expect(result.stderr).toContain('Usage: STARSYNC_LIVE_SMOKE=1 bun run smoke:live');
		expect(result.output).not.toContain(token);
	});

	test('the report aggregate is redacted in every string field and keeps its shape', () => {
		const report = createCommandReport({
			command: 'verify',
			exitCode: 1,
			findings: [createFinding('error', 'verify-failed', `Cannot read ${token}`)],
			targetPath: `C:/archives/${token}`,
		});
		const sanitized = sanitizeReport(report);
		expect(Object.keys(sanitized)).toEqual(Object.keys(report));
		expect(JSON.stringify(sanitized)).not.toContain(token);
		expect(sanitized.targetPath).toBe('C:/archives/[REDACTED]');
		expect(sanitized.findings[0]?.message).toBe('Cannot read [REDACTED]');
		expect(sanitized.exitCode).toBe(1);
	});
});
