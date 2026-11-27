import { afterEach, describe, expect, test } from 'bun:test';
import {
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { removeFailedLockFile } from '../src/lib/archive-lock-containment.ts';

const targets: string[] = [];
const lockName = 'operation-lock.json';

const createArchive = (name: string): string => {
	const target = mkdtempSync(path.join(os.tmpdir(), `starsync-${name}-`));
	targets.push(target);
	return target;
};

const openPartialLock = (lockPath: string): number => {
	const descriptor = openSync(lockPath, 'wx', 0o600);
	writeFileSync(descriptor, '{"command":', 'utf8');
	return descriptor;
};

afterEach(() => {
	for (const target of targets.splice(0)) rmSync(target, { force: true, recursive: true });
});

describe('failed lock create cleanup', () => {
	test('removes the partial lock it created in an ordinary archive', () => {
		const archive = createArchive('failed-create');
		mkdirSync(path.join(archive, '.starsync'));
		const lockPath = path.join(archive, '.starsync', lockName);
		const descriptor = openPartialLock(lockPath);
		removeFailedLockFile(lockPath, descriptor);
		closeSync(descriptor);
		expect(existsSync(lockPath)).toBe(false);
	});

	test('keeps a partial lock reached through a linked .starsync', () => {
		const other = createArchive('failed-create-other');
		mkdirSync(path.join(other, '.starsync'));
		const selected = createArchive('failed-create-linked');
		const linkType = process.platform === 'win32' ? 'junction' : 'dir';
		symlinkSync(path.join(other, '.starsync'), path.join(selected, '.starsync'), linkType);
		const linkedLockPath = path.join(selected, '.starsync', lockName);
		const descriptor = openPartialLock(linkedLockPath);
		removeFailedLockFile(linkedLockPath, descriptor);
		closeSync(descriptor);
		expect(readdirSync(path.join(other, '.starsync'))).toEqual([lockName]);
	});

	test('keeps a lock path that now names a different file', () => {
		const archive = createArchive('failed-create-replaced');
		mkdirSync(path.join(archive, '.starsync'));
		const lockPath = path.join(archive, '.starsync', lockName);
		const descriptor = openPartialLock(lockPath);
		renameSync(lockPath, `${lockPath}.moved`);
		writeFileSync(lockPath, 'another operation', 'utf8');
		removeFailedLockFile(lockPath, descriptor);
		closeSync(descriptor);
		expect(readFileSync(lockPath, 'utf8')).toBe('another operation');
		expect(existsSync(`${lockPath}.moved`)).toBe(true);
	});
});
