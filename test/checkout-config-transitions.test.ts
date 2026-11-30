import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
	CHECKOUT_CONFIG_RUNS_COMMANDS,
	readCheckoutCommandConfigProblem,
} from '../src/lib/checkout-command-config.ts';
import { refreshCheckoutOnDefaultBranch } from '../src/lib/default-branch-refresh.ts';
import { GIT_COMMAND_GUARDS, STATUS_IGNORES_SUBMODULE_FILES } from '../src/lib/git-exec.ts';

// Every setting below names a program that doesn't exist, so nothing could run even where a call
// lets the setting through: the unguarded control runs show Git trying it by reporting its name.
const INERT = 'starsync-inert-never-run';

// Each case builds several real repositories, which takes seconds on Windows. bun run test gives
// process-boundary files 30 s (scripts/test.ts); this keeps the same budget when the file runs alone.
const GIT_FIXTURE_TIMEOUT = 30_000;

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

const run = (cwd: string, args: string[]): { exitCode: number; stderr: string; stdout: string } => {
	const result = Bun.spawnSync({
		cmd: ['git', ...args],
		cwd,
		stderr: 'pipe',
		stdout: 'pipe',
		windowsHide: true,
	});
	return {
		exitCode: result.exitCode,
		stderr: result.stderr.toString(),
		stdout: result.stdout.toString().trim(),
	};
};

const git = (cwd: string, args: string[]): string => {
	const result = run(cwd, args);
	if (result.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
	return result.stdout;
};

const commit = (cwd: string, message: string): string => {
	git(cwd, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', message]);
	return git(cwd, ['rev-parse', 'HEAD']);
};

const tempRoot = (): string => {
	const root = mkdtempSync(path.join(tmpdir(), 'starsync-config-transition-'));
	roots.push(root);
	return root;
};

/** An inert filter driver's config, for a file the checkout's config includes. */
const filterConfig = `[filter "inert"]\n\tclean = ${INERT}\n\tsmudge = ${INERT}\n`;

describe('the configuration in force for each refresh step', () => {
	test(
		'a filter that a branch-conditioned include enables after the switch stops the merge',
		async () => {
			const root = tempRoot();
			const origin = path.join(root, 'origin');
			const checkout = path.join(root, 'checkout');
			mkdirSync(origin);
			git(origin, ['init', '--quiet', '--initial-branch=main']);
			writeFileSync(path.join(origin, 'notes.txt'), 'one\n');
			git(origin, ['add', 'notes.txt']);
			const first = commit(origin, 'one');
			git(root, ['clone', '--quiet', origin, checkout]);
			git(checkout, ['switch', '--quiet', '--create', 'feature']);
			writeFileSync(path.join(origin, 'notes.txt'), 'two\n');
			commit(origin, 'two');
			const included = path.join(root, 'main-only.cfg');
			writeFileSync(included, filterConfig);
			git(checkout, [
				'config',
				'includeIf.onbranch:main.path',
				included.replaceAll('\\', '/'),
			]);
			writeFileSync(path.join(checkout, '.git', 'info', 'attributes'), '* filter=inert\n');

			// On feature the include doesn't match, so the checks before fetch, status and switch pass.
			expect(await readCheckoutCommandConfigProblem(checkout)).toBeNull();
			const result = await refreshCheckoutOnDefaultBranch(checkout, 'checkout', 'main');

			expect(result).toMatchObject({
				code: CHECKOUT_CONFIG_RUNS_COMMANDS,
				outcome: 'blocked',
			});
			expect(result.message).toContain('a filter command');
			// The switch ran, and the merge, which would run the filter, didn't.
			expect(git(checkout, ['branch', '--show-current'])).toBe('main');
			expect(git(checkout, ['rev-parse', 'main'])).toBe(first);
		},
		GIT_FIXTURE_TIMEOUT,
	);
});

/**
 * A superproject cloned from `superOrigin` with its submodule `sub` populated at `first`, beside
 * the submodule's own origin holding a later `second`. Returns the submodule's Git directory.
 */
const superprojectWithSubmodule = () => {
	const root = tempRoot();
	const subOrigin = path.join(root, 'sub-origin');
	const superOrigin = path.join(root, 'super-origin');
	const checkout = path.join(root, 'checkout');
	const allowFile = ['-c', 'protocol.file.allow=always'];
	mkdirSync(subOrigin);
	git(subOrigin, ['init', '--quiet', '--initial-branch=main']);
	writeFileSync(path.join(subOrigin, 'f.txt'), 'one\n');
	git(subOrigin, ['add', 'f.txt']);
	const first = commit(subOrigin, 'one');
	mkdirSync(superOrigin);
	git(superOrigin, ['init', '--quiet', '--initial-branch=main']);
	git(superOrigin, [...allowFile, 'submodule', 'add', '--quiet', subOrigin, 'sub']);
	commit(superOrigin, 'add sub');
	git(root, ['clone', '--quiet', superOrigin, checkout]);
	git(checkout, [...allowFile, 'submodule', 'update', '--quiet', '--init']);
	writeFileSync(path.join(subOrigin, 'f.txt'), 'two\n');
	const second = commit(subOrigin, 'two');
	const subGitDir = git(path.join(checkout, 'sub'), ['rev-parse', '--absolute-git-dir']);
	return { allowFile, checkout, first, second, subGitDir, superOrigin };
};

describe('Git command guards keep every command out of a populated submodule', () => {
	test(
		'status reads no submodule files, so the submodule config filter never runs',
		() => {
			const { checkout, subGitDir } = superprojectWithSubmodule();
			writeFileSync(path.join(subGitDir, 'info', 'attributes'), '* filter=inert\n');
			git(checkout, [
				'config',
				'--file',
				path.join(subGitDir, 'config'),
				'filter.inert.clean',
				INERT,
			]);
			// The checkout's own per-submodule policy outranks diff.ignoreSubmodules from the guards.
			git(checkout, ['config', 'submodule.sub.ignore', 'none']);
			const file = path.join(checkout, 'sub', 'f.txt');
			const status = ['status', '--porcelain', '-z'];

			// StarSync's status, as readStatusPaths runs it: guards plus the explicit option.
			utimesSync(file, new Date('2020-01-01'), new Date('2020-01-01'));
			const production = run(checkout, [
				...GIT_COMMAND_GUARDS,
				...status,
				STATUS_IGNORES_SUBMODULE_FILES,
			]);
			expect(production.exitCode).toBe(0);
			expect(production.stderr).not.toContain(INERT);

			// The controls: the guards alone, and no guards, both read the stat-dirty file through the
			// submodule's filter.
			utimesSync(file, new Date('2019-01-01'), new Date('2019-01-01'));
			expect(run(checkout, [...GIT_COMMAND_GUARDS, ...status]).stderr).toContain(INERT);
			utimesSync(file, new Date('2018-01-01'), new Date('2018-01-01'));
			expect(run(checkout, status).stderr).toContain(INERT);
		},
		GIT_FIXTURE_TIMEOUT,
	);

	test(
		"a quiet switch skips the local-changes report that would read a submodule's files",
		() => {
			const { checkout, subGitDir } = superprojectWithSubmodule();
			writeFileSync(path.join(subGitDir, 'info', 'attributes'), '* filter=inert\n');
			git(checkout, [
				'config',
				'--file',
				path.join(subGitDir, 'config'),
				'filter.inert.clean',
				INERT,
			]);
			git(checkout, ['config', 'submodule.sub.ignore', 'none']);
			git(checkout, ['branch', 'other']);
			const file = path.join(checkout, 'sub', 'f.txt');

			// StarSync's switch, as default-branch-refresh runs it.
			utimesSync(file, new Date('2020-01-01'), new Date('2020-01-01'));
			const production = run(checkout, [...GIT_COMMAND_GUARDS, 'switch', '--quiet', 'other']);
			expect(production.exitCode).toBe(0);
			expect(production.stderr).not.toContain(INERT);

			// The control: the same switch without --quiet reports local changes through the filter.
			utimesSync(file, new Date('2019-01-01'), new Date('2019-01-01'));
			expect(run(checkout, [...GIT_COMMAND_GUARDS, 'switch', 'main']).stderr).toContain(
				INERT,
			);
		},
		GIT_FIXTURE_TIMEOUT,
	);

	test(
		'fetch never recurses into a submodule, so its upload-pack setting is never used',
		() => {
			// A superproject whose origin has moved its submodule to a new commit since the clone.
			const bumped = () => {
				const fixture = superprojectWithSubmodule();
				const originSub = path.join(fixture.superOrigin, 'sub');
				git(originSub, [...fixture.allowFile, 'fetch', '--quiet', 'origin']);
				git(originSub, ['checkout', '--quiet', fixture.second]);
				git(fixture.superOrigin, ['add', 'sub']);
				commit(fixture.superOrigin, 'bump sub');
				const subConfig = path.join(fixture.subGitDir, 'config');
				git(fixture.checkout, [
					'config',
					'--file',
					subConfig,
					'remote.origin.uploadpack',
					INERT,
				]);
				return fixture;
			};
			const fetch = ['fetch', '--tags', '--no-prune', 'origin'];

			// File transport is allowed in both runs, so only the guards decide whether Git recurses.
			const guardedFixture = bumped();
			const guarded = run(guardedFixture.checkout, [
				...GIT_COMMAND_GUARDS,
				...guardedFixture.allowFile,
				...fetch,
			]);
			expect(guarded.exitCode).toBe(0);
			expect(guarded.stderr).not.toContain(INERT);

			// The control, on its own copy: unguarded, fetch goes into the submodule and uses its setting.
			const control = bumped();
			expect(run(control.checkout, [...control.allowFile, ...fetch]).stderr).toContain(INERT);
		},
		GIT_FIXTURE_TIMEOUT,
	);

	test(
		'switch never recurses into a submodule, even when the checkout sets submodule.recurse',
		() => {
			const { allowFile, checkout, first, second, subGitDir } = superprojectWithSubmodule();
			const sub = path.join(checkout, 'sub');
			git(sub, [...allowFile, 'fetch', '--quiet', 'origin']);
			git(checkout, ['switch', '--quiet', '--create', 'bump']);
			git(sub, ['checkout', '--quiet', second]);
			git(checkout, ['add', 'sub']);
			commit(checkout, 'bump sub');
			git(checkout, ['switch', '--quiet', 'main']);
			git(sub, ['checkout', '--quiet', first]);
			writeFileSync(path.join(subGitDir, 'info', 'attributes'), '* filter=inert\n');
			git(checkout, [
				'config',
				'--file',
				path.join(subGitDir, 'config'),
				'filter.inert.smudge',
				INERT,
			]);
			git(checkout, ['config', 'submodule.recurse', 'true']);

			const guarded = run(checkout, [...GIT_COMMAND_GUARDS, 'switch', '--quiet', 'bump']);
			expect(guarded.exitCode).toBe(0);
			expect(guarded.stderr).not.toContain(INERT);
			expect(git(sub, ['rev-parse', 'HEAD'])).toBe(first);

			// The control: unguarded, switch checks the submodule out at its new commit, through its filter.
			git(checkout, [...GIT_COMMAND_GUARDS, 'switch', '--quiet', 'main']);
			run(checkout, ['switch', '--quiet', 'bump']);
			expect(git(sub, ['rev-parse', 'HEAD'])).toBe(second);
		},
		GIT_FIXTURE_TIMEOUT,
	);
});
