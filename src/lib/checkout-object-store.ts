import fs from 'node:fs';
import path from 'node:path';

export const lstatIfPresent = (entryPath: string): fs.Stats | undefined =>
	fs.lstatSync(entryPath, { throwIfNoEntry: false });

export const isPlainDirectory = (entry: fs.Stats): boolean =>
	entry.isDirectory() && !entry.isSymbolicLink();

/**
 * The first link inside .git/objects, as a path relative to it, or null. The store is two levels
 * deep (pack, info and the two-hex fan-out folders, then their files), so both levels are read.
 * Each top-level entry and each nested directory is lstat'd, so a junction can't pass as a folder.
 */
const linkedObjectEntry = (objectsPath: string): null | string => {
	for (const name of fs.readdirSync(objectsPath)) {
		const entryPath = path.join(objectsPath, name);
		const entry = fs.lstatSync(entryPath);
		if (entry.isSymbolicLink()) return name;
		if (!entry.isDirectory()) continue;
		for (const inner of fs.readdirSync(entryPath, { withFileTypes: true })) {
			const linked =
				inner.isSymbolicLink() ||
				(inner.isDirectory() &&
					fs.lstatSync(path.join(entryPath, inner.name)).isSymbolicLink());
			if (linked) return `${name}/${inner.name}`;
		}
	}
	return null;
};

/**
 * Why a checkout's object store may not be its own, or null. .git/objects and everything in it
 * two levels down must be real files and directories, never links, so the objects are in this
 * checkout's .git and a missing alternates entry really is missing. A link anywhere there (a
 * junctioned pack or fan-out folder, say) borrows another store's objects, and so does an
 * alternates entry: Git reads them all, and fsck --full checks them too, so such a checkout would
 * pass verification with history the archive doesn't hold. A failed read throws, for the caller
 * to report as unconfirmed.
 */
export const objectStoreProblem = (gitDirectory: string): null | string => {
	const objectsPath = path.join(gitDirectory, 'objects');
	const objects = lstatIfPresent(objectsPath);
	if (objects === undefined) return null;
	if (!isPlainDirectory(objects)) {
		return 'Its .git/objects is a file or link, so its objects may be held outside the checkout.';
	}
	const linked = linkedObjectEntry(objectsPath);
	if (linked !== null) {
		return `Its .git/objects/${linked} is a link, so Git could read objects the archive does not hold.`;
	}
	const infoPath = path.join(objectsPath, 'info');
	const info = lstatIfPresent(infoPath);
	if (info === undefined) return null;
	if (!isPlainDirectory(info)) {
		return 'Its .git/objects/info is a file or link, so Git could read object stores the archive does not hold.';
	}
	if (lstatIfPresent(path.join(infoPath, 'alternates')) !== undefined) {
		return 'Its Git metadata borrows objects from another object store (objects/info/alternates), so its history is not held in the archive.';
	}
	return null;
};
