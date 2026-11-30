import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { RepositoryResolver } from '../src/lib/repository-resolution.ts';

import { reportRefreshResult } from '../src/lib/archive-api-reporting.ts';
import { writeArchiveConfig } from '../src/lib/archive-config.ts';
import { inspectArchive } from '../src/lib/archive-inspection.ts';
import { verifyCheckout } from '../src/lib/archive-verification-checkout.ts';
import {
	CHECKOUT_CONFIG_RUNS_COMMANDS,
	checkoutCommandConfigProblem,
	checkoutOwnedKeys,
	readCheckoutCommandConfigProblem,
	UNREADABLE_CHECKOUT_CONFIG,
} from '../src/lib/checkout-command-config.ts';
import { resolveRenameEntry } from '../src/lib/checkout-rename-resolution.ts';
import { runGit } from '../src/lib/git-exec.ts';
import { scanManagedCheckouts } from '../src/lib/managed-checkout-planning.ts';
import { processRepository } from '../src/lib/refresh-existing.ts';

// Every value below names a program that doesn't exist, so nothing could run even if a call let
// the checkout's setting through. No test places or runs a checkout-controlled command.
const INERT = 'starsync-inert-never-run';

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

const git = (cwd: string, args: string[]): void => {
	const result = Bun.spawnSync({
		cmd: ['git', ...args],
		cwd,
		stderr: 'pipe',
		stdout: 'pipe',
		windowsHide: true,
	});
	if (result.exitCode !== 0) throw new Error(result.stderr.toString());
};

/** An initialized archive holding one managed checkout, `real`, with a committed file. */
const fixture = (): { archive: string; real: string; root: string } => {
	const root = mkdtempSync(path.join(tmpdir(), 'starsync-command-config-'));
	roots.push(root);
	const archive = path.join(root, 'archive');
	const real = path.join(archive, 'real');
	mkdirSync(archive);
	writeArchiveConfig(archive, { id: 7, login: 'some-user' });
	mkdirSync(real);
	git(real, ['init', '--quiet']);
	git(real, ['remote', 'add', 'origin', 'https://github.com/owner/real.git']);
	git(real, ['config', 'starsync.repository-id', '42']);
	git(real, ['config', 'starsync.repository-slug', 'owner/real']);
	writeFileSync(path.join(real, 'notes.txt'), 'one\n');
	git(real, ['add', 'notes.txt']);
	git(real, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init']);
	return { archive, real, root };
};

/** A filter driver in the checkout's own config, attached to every path, as the finding found. */
const attachFilter = (real: string, configure: (driver: string) => void): void => {
	configure('inert');
	writeFileSync(path.join(real, '.git', 'info', 'attributes'), '* filter=inert\n');
	writeFileSync(path.join(real, 'notes.txt'), 'two\n');
};

const refuses = async (archive: string): Promise<void> => {
	const entry = inspectArchive(archive).entries.find((candidate) => candidate.name === 'real');
	expect(entry?.commandConfigError).toContain('a filter command');
	if (entry === undefined) return;
	const verified = await verifyCheckout(entry);
	expect(verified.report.findings.map((finding) => finding.code)).toEqual([
		CHECKOUT_CONFIG_RUNS_COMMANDS,
	]);
	const resolver: RepositoryResolver = () => {
		throw new Error('A refused checkout must not reach the repository API.');
	};
	const renamed = await resolveRenameEntry(entry, resolver);
	expect('outcome' in renamed ? renamed.findings.map((finding) => finding.code) : []).toEqual([
		CHECKOUT_CONFIG_RUNS_COMMANDS,
	]);
	const scan = await scanManagedCheckouts(archive);
	expect(scan.checkouts).toEqual([]);
	expect(scan.reports.map((report) => [report.name, report.findings[0]?.code])).toContainEqual([
		'real',
		CHECKOUT_CONFIG_RUNS_COMMANDS,
	]);
	const refreshed = await processRepository(
		{
			clone_url: 'https://github.com/owner/real.git',
			defaultBranch: 'main',
			id: 42,
			name: 'real',
			slug: 'owner/real',
		},
		archive,
		() => false,
		{ archiveOwnerId: 7 },
	);
	expect(refreshed).toMatchObject({ code: CHECKOUT_CONFIG_RUNS_COMMANDS, outcome: 'blocked' });
	expect(refreshed.message).toContain('a filter command');
	const report = reportRefreshResult(refreshed, archive);
	expect(report.lifecycle).toBe('blocked');
	expect(report.findings.map((finding) => finding.code)).toEqual([CHECKOUT_CONFIG_RUNS_COMMANDS]);
};

describe('checkout-owned Git config', () => {
	test("reads only the checkout's own scopes, and refuses an answer it can't read", () => {
		const answer = [
			'system',
			'filter.lfs.clean\ngit-lfs clean -- %f',
			'global',
			'filter.lfs.process\ngit-lfs filter-process',
			'local',
			'core.bare\nfalse',
			'worktree',
			'filter.inert.smudge',
			'command',
			'core.fsmonitor\n',
			'',
		].join('\0');
		expect(checkoutOwnedKeys(answer)).toEqual(['core.bare', 'filter.inert.smudge']);
		expect(checkoutOwnedKeys('')).toEqual([]);
		for (const unreadable of ['local', 'local\0core.bare\nfalse', 'local\0\0', '\0x\0']) {
			expect(checkoutOwnedKeys(unreadable)).toBeNull();
			expect(checkoutCommandConfigProblem(unreadable)).toBe(UNREADABLE_CHECKOUT_CONFIG);
		}
	});

	test('names each kind of setting found, never its value or the name it was given', () => {
		const answer = `local\0filter.secret-driver.clean\n${INERT} --token=abc\0local\0url.ext::${INERT}.insteadof\nhttps://github.com/\0`;
		const problem = checkoutCommandConfigProblem(answer) ?? '';
		expect(problem).toContain('a filter command');
		expect(problem).toContain('a URL rewrite');
		expect(problem).not.toContain('secret-driver');
		expect(problem).not.toContain(INERT);
		expect(problem).not.toContain('abc');
		const userLevel = `global\0filter.lfs.clean\ngit-lfs clean -- %f\0local\0core.bare\nfalse\0`;
		expect(checkoutCommandConfigProblem(userLevel)).toBeNull();
	});

	test('a filter in the checkout config blocks sync, verify and rename before Git reads its files', async () => {
		const { archive, real } = fixture();
		attachFilter(real, (driver) => git(real, ['config', `filter.${driver}.clean`, INERT]));
		await refuses(archive);
	});

	test('a filter brought in through include.path or a matching includeIf is refused', async () => {
		const { archive, real, root } = fixture();
		const included = path.join(root, 'included.cfg');
		writeFileSync(included, `[filter "inert"]\n\tsmudge = ${INERT}\n`);
		attachFilter(real, () =>
			git(real, ['config', 'include.path', included.replaceAll('\\', '/')]),
		);
		await refuses(archive);

		const conditional = fixture();
		const conditionalFile = path.join(conditional.root, 'conditional.cfg');
		writeFileSync(conditionalFile, `[filter "inert"]\n\tprocess = ${INERT}\n`);
		attachFilter(conditional.real, () =>
			git(conditional.real, [
				'config',
				'includeIf.onbranch:**.path',
				conditionalFile.replaceAll('\\', '/'),
			]),
		);
		await refuses(conditional.archive);
	});

	test('a filter in worktree-scoped config is refused', async () => {
		const { archive, real } = fixture();
		attachFilter(real, (driver) => {
			git(real, ['config', 'extensions.worktreeConfig', 'true']);
			git(real, ['config', '--worktree', `filter.${driver}.clean`, INERT]);
		});
		await refuses(archive);
	});

	test('a filter configured only at the user level, such as Git LFS, is not blocked', async () => {
		const { archive, real, root } = fixture();
		const home = path.join(root, 'home');
		mkdirSync(home);
		writeFileSync(path.join(home, '.gitconfig'), `[filter "inert"]\n\tclean = ${INERT}\n`);
		const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
		process.env.HOME = home;
		process.env.USERPROFILE = home;
		try {
			// Git, run as StarSync runs it, reads the driver at the user level in this home.
			expect(
				await runGit(['config', '--show-scope', '--get', 'filter.inert.clean'], {
					cwd: real,
				}),
			).toBe(`global\t${INERT}`);
			expect(await readCheckoutCommandConfigProblem(real)).toBeNull();
			const entry = inspectArchive(archive).entries.find(
				(candidate) => candidate.name === 'real',
			);
			expect(entry?.commandConfigError).toBeNull();
			expect(
				(await scanManagedCheckouts(archive)).checkouts.map((each) => each.name),
			).toEqual(['real']);
		} finally {
			for (const [key, value] of Object.entries(saved)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	});

	// Clause 2: each setting a StarSync fetch, switch, merge or status consults from a checkout's
	// own config (git-config(1); only safe.directory, safe.bareRepository and
	// uploadpack.packObjectsHook are limited to protected configuration).
	test.each([
		['core.attributesFile', path.join('no-such-dir', INERT), 'an attributes file'],
		['core.sshCommand', INERT, 'an SSH command'],
		['credential.helper', INERT, 'a credential helper'],
		['credential.https://github.com.helper', INERT, 'a credential helper'],
		['core.askPass', INERT, 'a password prompt program'],
		[`url.${INERT}:.insteadOf`, 'https://github.com/', 'a URL rewrite'],
		['remote.origin.uploadpack', INERT, 'an upload-pack program'],
		['protocol.ext.allow', 'always', 'a protocol policy'],
		['protocol.allow', 'always', 'a protocol policy'],
	])('a checkout setting %s is refused', async (key, value, kind) => {
		const { archive, real } = fixture();
		git(real, ['config', key, value]);
		expect(await readCheckoutCommandConfigProblem(real)).toContain(kind);
		const entry = inspectArchive(archive).entries.find(
			(candidate) => candidate.name === 'real',
		);
		expect(entry?.commandConfigError).toContain(kind);
		expect(entry?.origin).toBeNull();
	});

	test('an ordinary checkout is not refused', async () => {
		const { archive, real } = fixture();
		expect(await readCheckoutCommandConfigProblem(real)).toBeNull();
		const entry = inspectArchive(archive).entries.find(
			(candidate) => candidate.name === 'real',
		);
		expect(entry?.commandConfigError).toBeNull();
		expect(entry?.origin).toBe('https://github.com/owner/real.git');
	});
});
