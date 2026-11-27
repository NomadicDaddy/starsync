import fs from 'node:fs';
import path from 'node:path';

export interface ArchiveLockContainmentFailure {
	code: 'archive-lock-not-contained' | 'archive-lock-read-failed';
	message: string;
	ok: false;
}

const notContained = (problem: string): ArchiveLockContainmentFailure => ({
	code: 'archive-lock-not-contained',
	message: `${problem} The lock was not read or removed; check the archive's .starsync directory by hand.`,
	ok: false,
});

const lstatIfPresent = (entry: string): fs.Stats | null => {
	try {
		return fs.lstatSync(entry);
	} catch (err) {
		if (typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT') {
			return null;
		}
		throw err;
	}
};

const inspect = (
	targetPath: string,
	lockFilename: string,
): ArchiveLockContainmentFailure | null => {
	const root = path.resolve(targetPath);
	const metadataDirectory = path.join(root, '.starsync');
	const metadata = lstatIfPresent(metadataDirectory);
	if (metadata === null) return null;
	if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
		return notContained(
			'Archive metadata .starsync must be a real directory, not a file or link.',
		);
	}
	// A junction or other reparse point can pass the checks above, so the resolved directory must
	// sit directly under the resolved archive root.
	const resolved = fs.realpathSync(metadataDirectory);
	if (
		path.dirname(resolved) !== fs.realpathSync(root) ||
		path.basename(resolved).toLowerCase() !== '.starsync'
	) {
		return notContained('Archive metadata .starsync resolves outside the selected archive.');
	}
	const lock = lstatIfPresent(path.join(metadataDirectory, lockFilename));
	if (lock !== null && (!lock.isFile() || lock.isSymbolicLink())) {
		return notContained('The archive operation lock must be a regular file, not a link.');
	}
	return null;
};

/**
 * Whether the archive's operation lock may be created, read or removed in place: .starsync must be
 * a real directory directly under the archive root, by its resolved path as well as by its entry,
 * and the lock entry, when present, a regular file. Checked immediately before every lock create,
 * read, revalidation and removal; without it, unlock follows a linked .starsync into another
 * archive and removes that archive's lock. Null when the lock may be used.
 *
 * This is a check made just before each filesystem call, not a handle the call is bound to: Node
 * has no directory-relative open on Windows, so a .starsync replaced between the check and the
 * call is not caught. Doing that needs concurrent write access to the archive root itself.
 */
export const lockContainmentFailure = (
	targetPath: string,
	lockFilename: string,
): ArchiveLockContainmentFailure | null => {
	try {
		return inspect(targetPath, lockFilename);
	} catch (err) {
		return {
			code: 'archive-lock-read-failed',
			message: `Cannot inspect archive metadata: ${err instanceof Error ? err.message : String(err)}`,
			ok: false,
		};
	}
};
