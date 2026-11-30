import { runGit } from './git-exec.ts';
import { sanitizeMessage } from './secret-safety.ts';

/**
 * Every setting in force for a checkout, each with the scope Git read it from. `--includes`
 * follows include.path and every includeIf whose condition holds, and Git reports what an include
 * brings in under the scope of the file that included it, so a checkout's own config and
 * everything it pulls in reads as `local`. With extensions.worktreeConfig on, .git/config.worktree
 * reads as `worktree`. Reading configuration runs no filter, hook or helper.
 */
export const CHECKOUT_CONFIG_QUERY = ['config', '--list', '--show-scope', '--includes', '-z'];

/** The finding code for a checkout whose own config sets a command Git would act on. */
export const CHECKOUT_CONFIG_RUNS_COMMANDS = 'checkout-config-runs-commands';

/**
 * The settings a checkout may not set in its own config, each a command Git runs, or a policy or
 * rewrite that decides what Git runs or reaches, during the fetch, switch, merge and status
 * StarSync uses. Git honours each from a repository's own config: only safe.directory,
 * safe.bareRepository and uploadpack.packObjectsHook are limited to protected configuration
 * (git-config(1), SCOPES). Set at the user or system level, each keeps working, Git LFS included.
 * Keys are matched as Git reports them, with section and variable names in lower case.
 */
const CHECKOUT_COMMAND_SETTINGS: readonly { kind: string; pattern: RegExp }[] = [
	{
		kind: 'a filter command (filter.<driver>.clean, smudge or process)',
		pattern: /^filter\..+\.(?:clean|process|smudge)$/,
	},
	{ kind: 'an attributes file (core.attributesFile)', pattern: /^core\.attributesfile$/ },
	{ kind: 'an SSH command (core.sshCommand)', pattern: /^core\.sshcommand$/ },
	{ kind: 'a credential helper (credential.helper)', pattern: /^credential\.(?:.+\.)?helper$/ },
	{ kind: 'a password prompt program (core.askPass)', pattern: /^core\.askpass$/ },
	{ kind: 'a URL rewrite (url.<base>.insteadOf)', pattern: /^url\..+\.insteadof$/ },
	{
		kind: 'an upload-pack program (remote.origin.uploadpack)',
		pattern: /^remote\.origin\.uploadpack$/,
	},
	{ kind: 'a protocol policy (protocol.allow)', pattern: /^protocol\.(?:.+\.)?allow$/ },
];

const CHECKOUT_OWNED_SCOPES = new Set(['local', 'worktree']);

/**
 * The keys a checkout's own configuration sets, from Git's answer to CHECKOUT_CONFIG_QUERY: each
 * entry is its scope, a NUL, the key, then a newline and the value when it has one, then a NUL.
 * Null when the answer doesn't have that shape, so it can't be read.
 */
export const checkoutOwnedKeys = (answer: string): null | string[] => {
	const fields = answer.split('\0');
	if (fields.pop() !== '' || fields.length % 2 !== 0) return null;
	const keys: string[] = [];
	for (let index = 0; index < fields.length; index += 2) {
		const scope = fields[index] ?? '';
		const key = (fields[index + 1] ?? '').split('\n', 1)[0] ?? '';
		if (scope === '' || key === '') return null;
		if (CHECKOUT_OWNED_SCOPES.has(scope)) keys.push(key);
	}
	return keys;
};

export const UNREADABLE_CHECKOUT_CONFIG =
	"Git's answer for the checkout's configuration can't be read.";

/**
 * Why StarSync won't run Git in a checkout whose own configuration this answer describes, or null.
 * The reason names each kind of setting found, never its value or the name it was given.
 */
export const checkoutCommandConfigProblem = (answer: string): null | string => {
	const keys = checkoutOwnedKeys(answer);
	if (keys === null) return UNREADABLE_CHECKOUT_CONFIG;
	const kinds = CHECKOUT_COMMAND_SETTINGS.filter((setting) =>
		keys.some((key) => setting.pattern.test(key)),
	).map((setting) => setting.kind);
	if (kinds.length === 0) return null;
	return `Its own Git config sets ${kinds.join(', ')}, which Git would act on during sync. Remove it from the checkout's config, or set it at the user level.`;
};

/** The refusal when Git can't be asked for the checkout's configuration at all. */
export const failedConfigReadProblem = (err: unknown): string =>
	`Cannot read the checkout's Git config: ${sanitizeMessage(
		err instanceof Error ? err.message : String(err),
	)}`;

/** The same decision for a checkout on disk, read through the shared Git guards. */
export const readCheckoutCommandConfigProblem = async (
	checkoutPath: string,
): Promise<null | string> => {
	try {
		const answer = await runGit(CHECKOUT_CONFIG_QUERY, { cwd: checkoutPath });
		return checkoutCommandConfigProblem(answer);
	} catch (err) {
		return failedConfigReadProblem(err);
	}
};

/** Thrown in place of a Git step that the checkout's own config would make run a command. */
export class CheckoutConfigRefusal extends Error {
	readonly code = CHECKOUT_CONFIG_RUNS_COMMANDS;
}

/**
 * Decides again, just before one Git process that can run a filter or reach a remote, from the
 * configuration Git reads at that moment. Each Git process reads its configuration when it
 * starts, so a check made here covers that process. One made earlier doesn't: a switch can make a
 * branch-conditioned include (includeIf onbranch) match, and a switch or merge can rewrite a
 * tracked file that an include names. Throws CheckoutConfigRefusal rather than letting it run.
 */
export const requireCheckoutConfigClear = async (checkoutPath: string): Promise<void> => {
	const problem = await readCheckoutCommandConfigProblem(checkoutPath);
	if (problem !== null) throw new CheckoutConfigRefusal(problem);
};
