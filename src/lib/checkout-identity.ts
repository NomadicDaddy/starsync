import { runGit } from './git-exec.ts';
import { UNREADABLE_ORIGIN } from './secret-safety.ts';

export const REPOSITORY_ID_KEY = 'starsync.repository-id';
export const REPOSITORY_SLUG_KEY = 'starsync.repository-slug';

export interface CheckoutIdentity {
	repositoryId: number;
	repositorySlug: string;
}

interface GitCommandError {
	code?: number | string;
	stderr?: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

const gitErrorDetails = (err: unknown): GitCommandError => {
	if (!isRecord(err)) return {};
	const details: GitCommandError = {};
	if (typeof err.code === 'number' || typeof err.code === 'string') details.code = err.code;
	if (typeof err.stderr === 'string') details.stderr = err.stderr;
	return details;
};

const readOptionalLocalConfig = async (
	checkoutPath: string,
	key: string,
): Promise<null | string> => {
	try {
		return await runGit(['config', '--local', '--get', key], { cwd: checkoutPath });
	} catch (err) {
		const details = gitErrorDetails(err);
		if (Number(details.code) === 1 && !details.stderr?.trim()) return null;
		throw err;
	}
};

export const canonicalCheckoutName = (slug: string): null | string => {
	const match = slug.match(/^([a-z\d](?:[a-z\d-]*[a-z\d])?)\/([a-z\d._-]+)$/i);
	return match?.[1] && match[2] ? `${match[2]}--${match[1]}` : null;
};

/**
 * Text derived from a slug parsed out of an origin, as a finding may print it: the text when the
 * slug reads as owner/repository, otherwise UNREADABLE_ORIGIN. The SCP-form parser can keep a
 * query or other suffix in the repository part; identity and rename checks still use the slug.
 */
export const shownFromOriginSlug = (
	slug: { owner: string; repository: string },
	text = `${slug.owner}/${slug.repository}`,
): string =>
	canonicalCheckoutName(`${slug.owner}/${slug.repository}`) === null ? UNREADABLE_ORIGIN : text;

/**
 * The checkout folder name a slug proposes, from the stored identity slug or else the origin's
 * parsed slug, with that name as a finding may print it. Null when there is no slug, or the
 * stored one isn't owner/repository.
 */
export const proposedCheckoutName = (
	source: { owner: string; repository: string } | null | string,
): { name: string; shown: string } | null => {
	if (source === null) return null;
	if (typeof source === 'string') {
		const name = canonicalCheckoutName(source);
		return name === null ? null : { name, shown: name };
	}
	const name = `${source.repository}--${source.owner}`;
	return { name, shown: shownFromOriginSlug(source, name) };
};

export const readCheckoutIdentity = async (
	checkoutPath: string,
): Promise<CheckoutIdentity | null> => {
	const [rawId, rawSlug] = await Promise.all([
		readOptionalLocalConfig(checkoutPath, REPOSITORY_ID_KEY),
		readOptionalLocalConfig(checkoutPath, REPOSITORY_SLUG_KEY),
	]);
	if (rawId === null && rawSlug === null) return null;
	if (rawId === null || rawSlug === null) {
		throw new Error('Checkout identity metadata is incomplete.');
	}

	const repositoryId = Number(rawId);
	if (
		!Number.isSafeInteger(repositoryId) ||
		repositoryId <= 0 ||
		canonicalCheckoutName(rawSlug) === null
	) {
		throw new Error('Checkout identity metadata is invalid.');
	}
	return { repositoryId, repositorySlug: rawSlug };
};

export const writeCheckoutIdentity = async (
	checkoutPath: string,
	identity: CheckoutIdentity,
): Promise<void> => {
	if (
		!Number.isSafeInteger(identity.repositoryId) ||
		identity.repositoryId <= 0 ||
		canonicalCheckoutName(identity.repositorySlug) === null
	) {
		throw new Error('Cannot write invalid checkout identity metadata.');
	}
	await runGit(['config', '--local', REPOSITORY_ID_KEY, String(identity.repositoryId)], {
		cwd: checkoutPath,
	});
	await runGit(['config', '--local', REPOSITORY_SLUG_KEY, identity.repositorySlug], {
		cwd: checkoutPath,
	});
};
