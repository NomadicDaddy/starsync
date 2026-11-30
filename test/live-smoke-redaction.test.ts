import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { writeArchiveConfig } from '../src/lib/archive-config.ts';

// A synthetic token in the GitHub classic PAT shape, built here so no literal token is committed.
const token = `ghp_${'A'.repeat(36)}`;
const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

function temporaryRoot(label: string): string {
	const root = mkdtempSync(path.join(tmpdir(), `starsync-live-smoke-${label}-`));
	roots.push(root);
	return root;
}

/**
 * Writes a preload that answers every request offline, as a provider refusing the token would,
 * and logs each requested URL, so the live smoke run never reaches the network.
 */
function offlineFetch(root: string): { log: string; preload: string } {
	const log = path.join(root, 'requests.log');
	const preload = path.join(root, 'offline-fetch.ts');
	writeFileSync(
		preload,
		[
			"import { appendFileSync } from 'node:fs';",
			'const answer = async (input: Parameters<typeof fetch>[0]) => {',
			"\tappendFileSync(process.env.STARSYNC_TEST_FETCH_LOG ?? '', `${new Request(input).url}\\n`);",
			"\treturn Response.json({ message: 'Bad credentials' }, { status: 401 });",
			'};',
			'globalThis.fetch = Object.assign(answer, { preconnect: globalThis.fetch.preconnect });',
		].join('\n'),
	);
	return { log, preload };
}

function liveSmoke(target: string, preload: string[] = [], log = '') {
	const result = Bun.spawnSync({
		cmd: [process.execPath, ...preload, path.resolve('scripts/live-smoke.ts'), target],
		env: {
			...process.env,
			GITHUB_TOKEN: 'test-token',
			STARSYNC_LIVE_SMOKE: '1',
			STARSYNC_TEST_FETCH_LOG: log,
			TARGET_PATH: '',
		},
		stderr: 'pipe',
		stdout: 'pipe',
	});
	return {
		exitCode: result.exitCode,
		output: `${result.stdout.toString()}${result.stderr.toString()}`,
		stderr: result.stderr.toString(),
		stdout: result.stdout.toString(),
	};
}

describe('live smoke output redaction', () => {
	test('a caught error naming a credential-bearing path prints it redacted', () => {
		const root = temporaryRoot('error');
		const result = liveSmoke(path.join(root, `missing-${token}`));
		expect(result.exitCode).toBe(1);
		expect(result.stderr).toContain('[REDACTED]');
		expect(result.output).not.toContain(token);
	});

	test('a usage refusal naming a credential-bearing path prints it redacted', () => {
		const root = temporaryRoot('usage');
		const file = path.join(root, `archive-${token}`);
		writeFileSync(file, 'not a directory', 'utf8');
		const result = liveSmoke(file);
		expect(result.exitCode).toBe(2);
		expect(result.stderr).toContain('Live smoke target is not a directory');
		expect(result.stderr).toContain('Usage: STARSYNC_LIVE_SMOKE=1 bun run smoke:live');
		expect(result.output).not.toContain(token);
	});

	test('the printed report aggregate is redacted and keeps its shape, offline', () => {
		const root = temporaryRoot('aggregate');
		const target = path.join(root, `archive-${token}`);
		mkdirSync(target);
		// An initialized scratch archive, so the synchronization preview asks the provider.
		writeArchiveConfig(target, { id: 7, login: 'archive-owner' });
		const { log, preload } = offlineFetch(root);
		const result = liveSmoke(target, ['--preload', preload], log);
		expect(result.output).not.toContain(token);
		const reports = JSON.parse(result.stdout) as Record<string, { targetPath: null | string }>;
		expect(Object.keys(reports)).toEqual(['dates', 'synchronization', 'verification']);
		for (const report of Object.values(reports))
			expect(report.targetPath).toContain('[REDACTED]');
		// The synchronization preview asked the stub, not the network.
		expect(existsSync(log)).toBe(true);
		const hosts = readFileSync(log, 'utf8')
			.trim()
			.split('\n')
			.map((url) => new URL(url).host);
		expect(hosts.length).toBeGreaterThan(0);
		expect(new Set(hosts)).toEqual(new Set(['api.github.com']));
	});
});
