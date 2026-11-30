import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
	initArchive,
	normalizeArchiveDates,
	syncArchive,
	verifyArchive,
} from '../src/lib/archive-api.ts';
import {
	ARCHIVE_CONFIG_INVALID_JSON,
	readArchiveConfig,
	writeArchiveConfig,
} from '../src/lib/archive-config.ts';
import { createCommandReport, createCommandReporter, createFinding } from '../src/lib/reporting.ts';
import { createRepositoryHost } from '../src/lib/repository-host.ts';
import {
	formatOriginForDiagnostic,
	sanitizeMessage,
	UNREADABLE_ORIGIN,
} from '../src/lib/secret-safety.ts';

// An opaque credential: no provider prefix, so only its position can mark it as secret.
const ECHOED = 'opaque-fixture-value-7f3a9c';

let fetchMock: ReturnType<typeof spyOn<typeof globalThis, 'fetch'>> | undefined;
const installFetch = (
	handler: (
		input: Parameters<typeof fetch>[0],
		init?: Parameters<typeof fetch>[1],
	) => Promise<Response>,
): void => {
	fetchMock?.mockRestore();
	const replacement = Object.assign(handler, { preconnect: globalThis.fetch.preconnect });
	fetchMock = spyOn(globalThis, 'fetch').mockImplementation(replacement);
};

const temporaryRoots: string[] = [];
afterEach(() => {
	fetchMock?.mockRestore();
	for (const root of temporaryRoots.splice(0)) rmSync(root, { force: true, recursive: true });
});

// A GitHub 401 whose JSON body echoes the request's own Authorization header back, as a proxy or
// a misbehaving upstream can. The header value is read from the real request Octokit sent.
const installEchoingRejection = (status: number, headers: Record<string, string> = {}): void => {
	installFetch(async (_input, init) => {
		const authorization = new Headers(init?.headers).get('authorization') ?? '';
		expect(authorization).toContain(ECHOED);
		return Response.json(
			{
				message: 'Bad credentials',
				request: { headers: { authorization }, nested: JSON.stringify({ authorization }) },
			},
			{ headers, status },
		);
	});
};

const captureStreams = (operation: () => void): string => {
	const lines: string[] = [];
	const log = spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
		lines.push(args.map(String).join(' '));
	});
	const error = spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
		lines.push(args.map(String).join(' '));
	});
	try {
		operation();
	} finally {
		log.mockRestore();
		error.mockRestore();
	}
	return lines.join('\n');
};

describe('GitHub adapter error boundary', () => {
	test('reports only the status and operation when a rejection echoes the credential', async () => {
		installEchoingRejection(401);
		const failure = createRepositoryHost('github.com', ECHOED).authenticate();
		await expect(failure).rejects.toThrow(
			'GitHub API request failed (HTTP 401) while reading the authenticated account.',
		);
		const err: unknown = await failure.catch((caught: unknown) => caught);
		expect((err as { status?: unknown }).status).toBe(401);
		expect(String((err as Error).message)).not.toContain(ECHOED);
	});

	test('keeps the rate-limit reset and names the repository being resolved', async () => {
		installEchoingRejection(403, {
			'x-ratelimit-remaining': '0',
			'x-ratelimit-reset': '1800000000',
		});
		await expect(
			createRepositoryHost('github.com', ECHOED).resolve('octo', 'demo'),
		).rejects.toThrow(
			'GitHub API request failed (HTTP 403) while resolving octo/demo. ' +
				'The rate limit is exhausted until 2027-01-15T08:00:00.000Z.',
		);
	});

	test('falls back to the untimed note when the reset is outside the Date range', async () => {
		installEchoingRejection(403, {
			'x-ratelimit-remaining': '0',
			'x-ratelimit-reset': String(Number.MAX_SAFE_INTEGER),
		});
		await expect(createRepositoryHost('github.com', ECHOED).listStars()).rejects.toThrow(
			'GitHub API request failed (HTTP 403) while listing starred repositories. ' +
				'The rate limit is exhausted.',
		);
	});

	test('init reports and JSON output carry no echoed credential', async () => {
		installEchoingRejection(401);
		const targetPath = mkdtempSync(path.join(tmpdir(), 'starsync-provider-error-'));
		temporaryRoots.push(targetPath);
		const report = await initArchive({ targetPath, token: ECHOED });
		expect(report.exitCode).toBe(1);
		expect(report.findings.map((finding) => finding.code)).toEqual([
			'host-authentication-failed',
		]);
		const output = captureStreams(() => createCommandReporter(true).emit(report));
		expect(output).toContain('HTTP 401');
		expect(output).not.toContain(ECHOED);
	});

	test('a rejected request reaches only the report, never the process streams', () => {
		// In its own process, so anything Octokit's logger writes lands on that process's stderr.
		// The rejection carries an upstream request ID, which Octokit's default logger prints.
		const root = mkdtempSync(path.join(tmpdir(), 'starsync-octokit-log-'));
		temporaryRoots.push(root);
		const marker = 'requestIdMarker9d41c7';
		const target = path.join(root, 'archive');
		mkdirSync(target);
		const script = path.join(root, 'init-child.ts');
		writeFileSync(
			script,
			[
				'const [api, target, marker, reportPath] = process.argv.slice(2);',
				'const { initArchive } = await import(api);',
				'const reject = async () =>',
				"\tResponse.json({ message: 'Bad credentials' }, { headers: { 'x-github-request-id': marker }, status: 401 });",
				'globalThis.fetch = Object.assign(reject, { preconnect: globalThis.fetch.preconnect });',
				"const report = await initArchive({ targetPath: target, token: 'opaque-child-token' });",
				'await Bun.write(reportPath, JSON.stringify(report));',
			].join('\n'),
		);
		const reportPath = path.join(root, 'report.json');
		const api = pathToFileURL(path.resolve(import.meta.dir, '../src/lib/archive-api.ts')).href;
		const child = Bun.spawnSync({
			cmd: [process.execPath, script, api, target, marker, reportPath],
			stderr: 'pipe',
			stdout: 'pipe',
		});
		expect(child.exitCode).toBe(0);
		expect(child.stdout.toString()).toBe('');
		expect(child.stderr.toString()).toBe('');
		const report = JSON.parse(readFileSync(reportPath, 'utf-8')) as {
			exitCode: number;
			findings: { code: string; message: string }[];
		};
		expect(report.exitCode).toBe(1);
		expect(report.findings.map((finding) => finding.code)).toEqual([
			'host-authentication-failed',
		]);
		expect(report.findings[0]?.message).toContain('HTTP 401');
		expect(JSON.stringify(report)).not.toContain(marker);
	});
});

describe('quoted secret field redaction', () => {
	test('redacts quoted secret fields in complete JSON and keeps it valid', () => {
		const message = JSON.stringify({
			access_token: ECHOED,
			Authorization: `token ${ECHOED}`,
			documentation_url: 'https://docs.github.com/rest',
			login: 'some_user',
			token_type: 'bearer',
		});
		const sanitized = sanitizeMessage(message);
		expect(sanitized).not.toContain(ECHOED);
		expect(JSON.parse(sanitized)).toEqual({
			access_token: '[REDACTED]',
			Authorization: '[REDACTED]',
			documentation_url: 'https://docs.github.com/rest',
			login: 'some_user',
			token_type: 'bearer',
		});
	});

	test('redacts quoted secret fields in JSON nested inside JSON strings', () => {
		const inner = JSON.stringify({
			authorization: `token ${ECHOED}`,
			message: 'Bad credentials',
		});
		const twice = JSON.stringify({ body: JSON.stringify({ request: inner }) });
		const sanitized = sanitizeMessage(`HttpError: ${twice}`);
		expect(sanitized).not.toContain(ECHOED);
		const outer = JSON.parse(sanitized.slice('HttpError: '.length)) as { body: string };
		const middle = JSON.parse(outer.body) as { request: string };
		expect(JSON.parse(middle.request)).toEqual({
			authorization: '[REDACTED]',
			message: 'Bad credentials',
		});
	});

	test('matches camelCase and other secret names by suffix, top level and nested', () => {
		const secrets = {
			accessToken: ECHOED,
			auth: ECHOED,
			clientSecret: ECHOED,
			cookie: ECHOED,
			private_key: ECHOED,
			refreshToken: ECHOED,
			secret_access_key: ECHOED,
			'Set-Cookie': ECHOED,
			userPassword: ECHOED,
		};
		const ordinary = { author: 'some_user', monkey: 'banana', tokenType: 'bearer' };
		const redacted = Object.fromEntries(Object.keys(secrets).map((key) => [key, '[REDACTED]']));
		const top = sanitizeMessage(JSON.stringify({ ...secrets, ...ordinary }));
		expect(top).not.toContain(ECHOED);
		expect(JSON.parse(top)).toEqual({ ...redacted, ...ordinary });
		const nested = sanitizeMessage(JSON.stringify({ body: JSON.stringify(secrets) }));
		expect(nested).not.toContain(ECHOED);
		expect(JSON.parse((JSON.parse(nested) as { body: string }).body)).toEqual(redacted);
	});

	test('keeps JSON valid when plain-text credentials sit inside a JSON string', () => {
		const cases = [
			[`request had authorization: token ${ECHOED}`, 'request had authorization: [REDACTED]'],
			[`Bearer ${ECHOED}`, 'Bearer [REDACTED]'],
			[
				`password="${ECHOED}" and token=${ECHOED}`,
				'password=[REDACTED] and token=[REDACTED]',
			],
			[`authorization:\ttoken ${ECHOED}`, 'authorization:\t[REDACTED]'],
			[`x\r\nAuthorization: token ${ECHOED}`, 'x\r\nAuthorization: [REDACTED]'],
			[`Bearer\t${ECHOED}`, 'Bearer\t[REDACTED]'],
			[`password=\t${ECHOED}`, 'password=\t[REDACTED]'],
		] as const;
		for (const [msg, expected] of cases) {
			const top = sanitizeMessage(JSON.stringify({ keep: 'yes', msg, n: 1 }));
			expect(top).not.toContain(ECHOED);
			expect(JSON.parse(top)).toEqual({ keep: 'yes', msg: expected, n: 1 });
			const nested = sanitizeMessage(
				JSON.stringify({ body: JSON.stringify({ keep: 'yes', msg }) }),
			);
			expect(nested).not.toContain(ECHOED);
			expect(JSON.parse((JSON.parse(nested) as { body: string }).body)).toEqual({
				keep: 'yes',
				msg: expected,
			});
		}
	});

	test('keeps JSON valid when a secret property holds a number, a boolean or null', () => {
		const value = { keep: 'yes', password: 482193, pin: 7, secret: true, token: null };
		const top = sanitizeMessage(JSON.stringify(value));
		expect(top).not.toContain('482193');
		expect(JSON.parse(top)).toEqual({ ...value, password: '[REDACTED]' });
		const nested = sanitizeMessage(JSON.stringify({ body: JSON.stringify(value) }));
		expect(nested).not.toContain('482193');
		expect(JSON.parse((JSON.parse(nested) as { body: string }).body)).toEqual({
			...value,
			password: '[REDACTED]',
		});
	});

	test('redacts an object or array under a secret name whole, keeping its container valid', () => {
		const value = {
			keep: 'yes',
			keys: ['public'],
			token: { scope: 'repo', value: ECHOED },
			tokens: [ECHOED, { inner: ECHOED }],
		};
		const expected = {
			keep: 'yes',
			keys: ['public'],
			token: '[REDACTED]',
			tokens: '[REDACTED]',
		};
		const top = sanitizeMessage(JSON.stringify(value));
		expect(top).not.toContain(ECHOED);
		expect(JSON.parse(top)).toEqual(expected);
		const nested = sanitizeMessage(JSON.stringify({ body: JSON.stringify(value) }));
		expect(nested).not.toContain(ECHOED);
		expect(JSON.parse((JSON.parse(nested) as { body: string }).body)).toEqual(expected);
	});

	test('redacts a plain-text credential that only begins with true, false or null', () => {
		for (const prefix of ['true', 'false', 'null']) {
			const sanitized = sanitizeMessage(`password=${prefix}-${ECHOED} and status=ok`);
			expect(sanitized).toBe('password=[REDACTED] and status=ok');
		}
	});

	test('matches a property by its decoded name when the name is written with escapes', () => {
		// The backslash is built rather than typed, so the fixture holds a real JSON escape: the
		// names below read as authorization and login only once decoded.
		const backslash = String.fromCharCode(92);
		const escaped = `{"${backslash}u0061uthorization":"token ${ECHOED}","log${backslash}u0069n":"some_user"}`;
		expect(escaped).not.toContain('authorization');
		const top = sanitizeMessage(escaped);
		expect(top).not.toContain(ECHOED);
		expect(JSON.parse(top)).toEqual({ authorization: '[REDACTED]', login: 'some_user' });
		const nested = sanitizeMessage(JSON.stringify({ body: escaped }));
		expect(nested).not.toContain(ECHOED);
		expect(JSON.parse((JSON.parse(nested) as { body: string }).body)).toEqual({
			authorization: '[REDACTED]',
			login: 'some_user',
		});
	});

	test('redacts a value with escaped quotes and backslashes in full', () => {
		const message = JSON.stringify({ password: `a"${ECHOED}\\"b`, user: 'some_user' });
		const sanitized = sanitizeMessage(message);
		expect(sanitized).not.toContain(ECHOED);
		expect(JSON.parse(sanitized)).toEqual({ password: '[REDACTED]', user: 'some_user' });
	});

	test('the CLI reporter redacts a quoted field inside a nested provider body', () => {
		const body = JSON.stringify({ headers: { Authorization: `token ${ECHOED}` } });
		const report = createCommandReport({
			command: 'init',
			exitCode: 1,
			findings: [
				createFinding('error', 'host-authentication-failed', `Upstream said ${body}`),
			],
			targetPath: null,
		});
		const output = captureStreams(() => createCommandReporter(true).emit(report));
		expect(output).not.toContain(ECHOED);
		expect(output).toContain('Authorization');
	});
});

describe('malformed archive config', () => {
	// A format-2 config with an opaque value pasted unquoted where the login belongs, so it isn't
	// JSON. Bun's parser names an unexpected identifier in full, so this one has no dash to stop it.
	const pasted = 'opaqueFixtureValue7f3a9c';
	const malformedText = `{"archiveFormat": 2, "owner": {"id": 7, "login": ${pasted}}}`;
	const archiveWith = (text: null | string): string => {
		const root = mkdtempSync(path.join(tmpdir(), 'starsync-config-redaction-'));
		temporaryRoots.push(root);
		const archive = path.join(root, 'archive');
		mkdirSync(archive);
		if (text === null) writeArchiveConfig(archive, { id: 7, login: 'archive-owner' });
		else {
			mkdirSync(path.join(archive, '.starsync'));
			writeFileSync(path.join(archive, '.starsync', 'config.json'), text);
		}
		return archive;
	};
	const cli = (args: string[]): string => {
		const result = Bun.spawnSync({
			cmd: [process.execPath, 'src/cli.ts', ...args],
			stderr: 'pipe',
			stdout: 'pipe',
		});
		return `${result.stdout.toString()}\n${result.stderr.toString()}`;
	};

	test("the parser's own message would quote the value, which is what the reports must not", () => {
		// The control: without the decoder, the value reaches the diagnostic text.
		expect(() => JSON.parse(malformedText)).toThrow(pasted);
		expect(() => readArchiveConfig(archiveWith(malformedText))).toThrow(
			ARCHIVE_CONFIG_INVALID_JSON,
		);
	});

	test('verify and dates reports, and both verify CLI modes, keep the value out', async () => {
		const archive = archiveWith(malformedText);
		const verification = await verifyArchive({ targetPath: archive });
		const dates = await normalizeArchiveDates({ targetPath: archive });
		expect(verification.exitCode).not.toBe(0);
		expect(dates.exitCode).not.toBe(0);
		for (const output of [
			JSON.stringify(verification),
			JSON.stringify(dates),
			cli(['verify', archive]),
			cli(['verify', '--json', archive]),
		]) {
			expect(output).not.toContain(pasted);
			// Still actionable: it names the file and the fix.
			expect(output).toContain('config.json is not valid JSON');
		}
		expect(verification.findings.map((finding) => finding.code)).toContain(
			'invalid-archive-config',
		);
	});

	test('a valid format-2 config still verifies', async () => {
		const verification = await verifyArchive({ targetPath: archiveWith(null) });
		expect(verification.exitCode).toBe(0);
	});
});

describe('origin diagnostics', () => {
	// Query values under a name the sanitizer knows and under one it can't recognize.
	const named = 'namedQueryValue4c81d2';
	const generic = 'genericQueryValue5b2e90';
	const cli = (args: string[]): string => {
		const result = Bun.spawnSync({
			cmd: [process.execPath, 'src/cli.ts', ...args],
			stderr: 'pipe',
			stdout: 'pipe',
		});
		return `${result.stdout.toString()}\n${result.stderr.toString()}`;
	};
	const git = (cwd: string, args: string[]): void => {
		const result = Bun.spawnSync({
			cmd: ['git', ...args],
			cwd,
			stderr: 'pipe',
			stdout: 'pipe',
		});
		if (result.exitCode !== 0) throw new Error(result.stderr.toString());
	};
	const archive = (): string => {
		const root = mkdtempSync(path.join(tmpdir(), 'starsync-origin-redaction-'));
		temporaryRoots.push(root);
		writeArchiveConfig(root, { id: 7, login: 'archive-owner' });
		return root;
	};
	const checkout = (root: string, name: string, origin: string): void => {
		const directory = path.join(root, name);
		mkdirSync(directory);
		git(directory, ['init', '--quiet']);
		git(directory, ['remote', 'add', 'origin', origin]);
	};

	test('keeps scheme, host and path, and drops userinfo, query and fragment', () => {
		expect(
			formatOriginForDiagnostic(
				`https://user:${named}@github.com/owner/repo.git?access_token=${named}&state=${generic}#${generic}`,
			),
		).toBe('https://github.com/owner/repo.git');
		expect(formatOriginForDiagnostic('https://github.com/owner/repo.git')).toBe(
			'https://github.com/owner/repo.git',
		);
		expect(formatOriginForDiagnostic('git@github.com:owner/repo.git')).toBe(
			'git@github.com:owner/repo.git',
		);
		expect(formatOriginForDiagnostic(`git@github.com:owner/repo.git?state=${generic}`)).toBe(
			'git@github.com:owner/repo.git',
		);
		// SSH forms keep host and path; only the conventional git user is shown.
		expect(formatOriginForDiagnostic(`alice:${named}@github.com:owner/repo.git`)).toBe(
			'github.com:owner/repo.git',
		);
		expect(formatOriginForDiagnostic(`ssh://alice:${named}@github.com/owner/repo.git`)).toBe(
			'ssh://github.com/owner/repo.git',
		);
		expect(formatOriginForDiagnostic('ssh://git@github.com:22/owner/repo.git')).toBe(
			'ssh://git@github.com:22/owner/repo.git',
		);
		// Without safe parts to show, nothing of the origin is printed: an HTTPS origin that doesn't
		// parse, a path with an escape or other characters, text that is no origin form at all, and
		// local paths, including Windows drive-relative ones, which have no user@ to be SSH.
		for (const unsafe of [
			`https://[${generic}/owner/repo.git`,
			`https://github.com/owner/${generic}%3Dx`,
			`git@github.com:owner/repo.git;${generic}`,
			`not an origin ${generic}`,
			`/srv/git/${generic}.git`,
			`C:Users/${generic}/repo.git`,
			`C:${generic}.git`,
			`C:\\Users\\${generic}\\repo.git`,
		])
			expect(formatOriginForDiagnostic(unsafe)).toBe(UNREADABLE_ORIGIN);
	});

	test('identity-origin-mismatch and pending-rename keep an SCP origin suffix out', async () => {
		// The SCP-form parser keeps "repo.git?state=…" as the repository part, so these findings
		// print text derived from the origin rather than the origin itself.
		const root = archive();
		const origin = (name: string) => `git@github.com:owner/${name}.git?state=${generic}`;
		checkout(root, 'stored--owner', origin('stored'));
		const stored = path.join(root, 'stored--owner');
		git(stored, ['config', 'starsync.repository-id', '41']);
		git(stored, ['config', 'starsync.repository-slug', 'owner/stored']);
		checkout(root, 'bare--owner', origin('bare'));
		const report = await verifyArchive({ targetPath: root });
		const findings = report.checkouts.flatMap((entry) => entry.findings);
		const codes = findings.map((finding) => finding.code);
		expect(codes).toContain('identity-origin-mismatch');
		expect(codes).toContain('pending-rename');
		for (const output of [
			JSON.stringify(report),
			cli(['verify', root]),
			cli(['verify', '--json', root]),
		]) {
			expect(output).not.toContain(generic);
			expect(output).toContain(UNREADABLE_ORIGIN);
		}
	});

	test('verify keeps query values out of the report and both CLI modes, with context kept', async () => {
		const root = archive();
		checkout(root, 'named--owner', `https://github.com/owner/named.git?access_token=${named}`);
		checkout(
			root,
			'generic--owner',
			`https://github.com/owner/generic.git?state=${generic}#${generic}`,
		);
		checkout(root, 'clean--owner', 'https://github.com/owner/clean.git');
		const report = await verifyArchive({ targetPath: root });
		const codes = report.checkouts.flatMap((entry) => entry.findings.map((f) => f.code));
		expect(codes).toContain('invalid-origin');
		const outputs = [
			JSON.stringify(report),
			cli(['verify', root]),
			cli(['verify', '--json', root]),
		];
		for (const output of outputs) {
			expect(output).not.toContain(named);
			expect(output).not.toContain(generic);
			expect(output).toContain('https://github.com/owner/named.git');
			expect(output).toContain('https://github.com/owner/generic.git');
		}
	});

	test('a sync preview keeps a starred repository origin query value out of its report', async () => {
		installFetch(async (input) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			if (url.pathname === '/user') return Response.json({ id: 7, login: 'archive-owner' });
			if (url.pathname === '/user/starred')
				return Response.json([
					{
						clone_url: `https://example.invalid/owner/elsewhere.git?state=${generic}`,
						default_branch: 'main',
						full_name: 'owner/elsewhere',
						id: 9,
						name: 'elsewhere',
					},
				]);
			return new Response('not found', { status: 404 });
		});
		const report = await syncArchive({ dryRun: true, targetPath: archive(), token: ECHOED });
		const invalid = report.checkouts.flatMap((entry) =>
			entry.findings.filter((finding) => finding.code === 'invalid-origin'),
		);
		expect(invalid).toHaveLength(1);
		expect(invalid[0]?.message).toContain('https://example.invalid/owner/elsewhere.git');
		for (const output of [
			JSON.stringify(report),
			captureStreams(() => createCommandReporter(true).emit(report)),
			captureStreams(() => createCommandReporter(false).emit(report)),
		])
			expect(output).not.toContain(generic);
	});
});
