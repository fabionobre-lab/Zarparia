#!/usr/bin/env node
// The guarded hand deploy of Zarparia (owner decision D-DEPLOY 1, 2026-11-13).
// No Cloudflare token is in GitHub. Every deploy runs from Fabio's PC with his
// wrangler sign-in, after his go-ahead in the session. The pattern is the one
// of Nobria (scripts/deploy-check.mjs there).
//
// Owner decision D1 of relay #36 (2026-12-08): only `npm run deploy:upload`
// uploads to production.
//
//   npm run deploy:upload
//       Every guard, then check, build, test, the D1 migration check,
//       wrangler deploy and the smoke check of /api/health. The script
//       uploads only when it gets --upload AND npm_lifecycle_event is
//       deploy:upload. --upload from any other place refuses at the start.
//       Limit: the check proves the npm script name, not the tool. A person
//       who sets npm_lifecycle_event by hand, or yarn or pnpm, also passes
//       it. That needs a deliberate act, and every guard still applies.
//   npm run deploy                  (the same as: npm run deploy:check)
//   npm run deploy:check            (the same as: npm run deploy -- --dry)
//       Every guard, check, build, test and the D1 migration check. It stops
//       before wrangler deploy, uploads nothing and prints the upload command.
// From the repo root, the wrapper entries deploy, deploy:check and
// deploy:upload pass the same flags on (each ends with --). The other root
// entries do not.
//
//   npm run deploy -- --dry --rehearse
//       A dry run, but HEAD is not compared with origin/main. For a test of
//       this script on a branch.
//   npm run deploy -- --dry --test-account <id>
//       A dry run, but the sign-in must hold <id>. For a test of the account
//       refusal.
// An upload run refuses when --dry, --rehearse or --test-account comes with
// it, or when npm holds npm_config_dry_run or npm_config_dry (any value, any
// letter case).
//
// If npm takes a flag of this script as its own flag (any value): a lost
// --dry gives a dry run, and in an upload run it refuses. A lost --rehearse,
// --test-account or --upload refuses. An npm_config_ name that npm does not
// list as its setting also refuses: it can be a mistyped flag before `--`
// (for example --dryrun), or a value of an .npmrc file or a shell variable.
//
// The order of the guards: folder, working tree (also hidden edits), Node,
// token or redirect in the shell, token in web/.env*, HEAD equals origin/main,
// wrangler OAuth sign-in, installed packages. Just before the upload the
// tree, the commit, the shell, the .env files and the sign-in are read again.
// Every wrangler call gets --config wrangler.jsonc. The upload runs
// `wrangler deploy --strict`, so a remote conflict stops it.

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const ACCOUNT_ID = 'fa4533d7349b982451702efa056eee47';
export const WORKER_NAME = 'trips';
export const D1_NAME = 'trips';
export const DEFAULT_BRANCH = 'main';
export const HEALTH_URL = 'https://trips.fabionobre-ai.workers.dev/api/health';
export const SMOKE_WAIT_MS = 90_000;
const TOKEN_NAMES = ['CLOUDFLARE_API_TOKEN', 'CF_API_TOKEN', 'CLOUDFLARE_API_KEY', 'CF_API_KEY'];

// ---------------------------------------------------------------- decisions
// Pure functions. Each gives null when the guard passes, else the reason.

export function parseArgs(argv) {
	const opts = { dry: false, rehearse: false, testAccount: null, upload: false };
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === '--dry') opts.dry = true;
		else if (a === '--upload') opts.upload = true;
		else if (a === '--rehearse') opts.rehearse = true;
		else if (a === '--test-account') {
			const v = argv[++i];
			if (!v || v.startsWith('--')) return { ok: false, reason: '--test-account needs an account id.' };
			opts.testAccount = v;
		} else return { ok: false, reason: `Unknown argument: ${a}` };
	}
	return { ok: true, opts };
}

export const UPLOAD_SCRIPT = 'deploy:upload';

/**
 * The one decision of an upload. A run uploads only when it gets --upload
 * AND npm started it as the script deploy:upload, with no other mode. Every
 * other run is a dry run. `refusal` is set when --upload comes from another
 * place or with another mode.
 */
export function runDecision(opts, env) {
	const npmDry = isHeld(env, 'npm_config_dry_run') || isHeld(env, 'npm_config_dry');
	if (!opts.upload) return { upload: false, refusal: null, npmDry };
	if (envValue(env, 'npm_lifecycle_event') !== UPLOAD_SCRIPT) {
		return { upload: false, refusal: `--upload works only through the npm script ${UPLOAD_SCRIPT}. For an upload, after Fabio's go-ahead, run: npm run ${UPLOAD_SCRIPT}`, npmDry };
	}
	const extra = [opts.dry && '--dry', opts.rehearse && '--rehearse', opts.testAccount && '--test-account'].filter(Boolean);
	if (npmDry) extra.push("npm's dry-run setting (npm_config_dry_run or npm_config_dry)");
	if (extra.length > 0) {
		return { upload: false, refusal: `An upload run takes no other mode, but ${extra.join(' and ')} came with it. For an upload: npm run ${UPLOAD_SCRIPT}. For a dry run: npm run deploy:check`, npmDry };
	}
	return { upload: true, refusal: null, npmDry };
}

/** Untracked files under .claude/ do not count (session notes, worktrees). */
export function treeRefusal(porcelain) {
	const lines = String(porcelain ?? '')
		.split(/\r?\n/)
		.filter((l) => l.trim() !== '')
		.filter((l) => !/^\?\? "?\.claude\//.test(l));
	if (lines.length === 0) return null;
	const shown = lines.slice(0, 5).map((l) => l.trim()).join('; ');
	return `The working tree is not clean (${lines.length} changed or untracked paths: ${shown}). Commit or remove them, or use a clean checkout.`;
}

/** The Node major of the CI workflow is the one that the tests pass on. */
export function ciNodeMajor(workflowText) {
	const m = /node-version:\s*["']?(\d+)/.exec(String(workflowText ?? ''));
	return m ? m[1] : null;
}

export function nodeRefusal(version, wantMajor) {
	if (!wantMajor) return '.github/workflows/deploy.yml names no node-version, so the right Node is unknown.';
	const have = String(version ?? '').replace(/^v/, '').split('.')[0];
	if (have === String(wantMajor)) return null;
	return `Node ${version} runs this script, but CI tests on Node ${wantMajor}. Use Node ${wantMajor}.`;
}

export function tokenEnvRefusal(env) {
	const names = TOKEN_NAMES.filter((n) => env?.[n]);
	if (names.length === 0) return null;
	return `${names.join(' and ')} is set in this shell. D-DEPLOY 1: a deploy uses the wrangler sign-in of this PC, not a token. Remove the variable and run again.`;
}

/** Shell values that send wrangler to another Worker environment or API host. */
export const REDIRECT_NAMES = ['CLOUDFLARE_ENV', 'CLOUDFLARE_API_BASE_URL', 'CF_API_BASE_URL'];
export function redirectEnvRefusal(env) {
	const names = REDIRECT_NAMES.filter((n) => env?.[n]);
	if (names.length === 0) return null;
	return `${names.join(' and ')} is set in this shell. It sends wrangler to another environment or API host. Remove the variable and run again.`;
}

/**
 * The value of an environment name, found without letter case, or undefined.
 * Windows reads names without case. On Linux and macOS a name such as
 * NPM_CONFIG_DRY_RUN must count too.
 */
export function envValue(env, name) {
	const want = name.toLowerCase();
	const key = Object.keys(env ?? {}).find((k) => k.toLowerCase() === want);
	return key === undefined ? undefined : env[key];
}

/**
 * A name counts when it is present, with any value. npm exports only values
 * that differ from its defaults, so `--upload=false` or `--dry=false` before
 * `--` also counts.
 */
const isHeld = (env, name) => envValue(env, name) !== undefined;

/**
 * npm can take a flag of this script as its own flag and not pass it on.
 * Then npm sets npm_config_<name>. A lost --dry gives a dry run. A lost
 * --rehearse or --test-account refuses, because its meaning is unclear.
 */
export function npmLostFlags(env) {
	if (isHeld(env, 'npm_config_upload')) {
		return { dry: true, refusal: 'npm took --upload as its own setting, so this script did not get it. For an upload, after Fabio\'s go-ahead, run: npm run deploy:upload' };
	}
	const lost = ['npm_config_rehearse', 'npm_config_test_account'].filter((n) => isHeld(env, n));
	if (lost.length > 0) {
		return { dry: true, refusal: `npm took a flag of this script as its own flag (${lost.join(', ')}). Put the flags after --, for example: npm run deploy -- --dry --rehearse` };
	}
	return { dry: isHeld(env, 'npm_config_dry_run') || isHeld(env, 'npm_config_dry'), refusal: null };
}

/** npm sets these by itself, and `npm config ls -l` does not list them. */
const NPM_INTERNAL_NAMES = new Set(['global_prefix', 'local_prefix', 'npm_version', 'node_gyp']);
/**
 * npm settings that `npm config ls` hides: the list `protected` in npm's
 * lib/commands/config.js (npm 11.9.0). npm still exports them as npm_config_.
 */
const NPM_PROTECTED_NAMES = new Set(['auth', 'authtoken', 'certfile', 'email', 'keyfile', 'password', 'username']);
/** The flags of this script. npmLostFlags handles them when npm eats them. */
const SCRIPT_FLAG_NAMES = new Set(['dry', 'dry_run', 'rehearse', 'test_account', 'upload']);

/**
 * A mistyped flag before `--` (for example `npm run deploy --dryrun`) becomes
 * npm_config_<name>, and the script gets no flag. So every npm_config_ name
 * (lowercase, without the prefix) that npm does not list can be such a flag.
 * It can also be a value of an .npmrc file or a shell variable.
 * `knownKeys` is the key list of `npm config ls -l --json`. Gives [] when no
 * name needs a check, and null when a check is necessary but the list is missing.
 */
export function unknownNpmNames(env, knownKeys) {
	const names = Object.keys(env ?? {})
		.filter((k) => /^npm_config_/i.test(k))
		.map((k) => k.slice('npm_config_'.length).toLowerCase())
		.filter((n) => !SCRIPT_FLAG_NAMES.has(n) && !NPM_INTERNAL_NAMES.has(n) && !NPM_PROTECTED_NAMES.has(n));
	if (names.length === 0) return [];
	if (!knownKeys) return null;
	const known = new Set([...knownKeys].map((k) => String(k).replace(/-/g, '_').toLowerCase()));
	return names.filter((n) => !known.has(n));
}

export function unknownNpmRefusal(unknown) {
	if (unknown === null) {
		return 'The list of npm settings (`npm config ls -l --json --workspaces=false`) cannot be read, so a mistyped flag cannot be found. Run `npm config ls -l --json --workspaces=false` to see why, then run again.';
	}
	if (unknown.length === 0) return null;
	const vars = unknown.map((n) => `npm_config_${n}`).join(', ');
	const first = unknown[0];
	return [
		`The environment holds ${vars}, and npm does not list ${unknown.length === 1 ? 'this name' : 'these names'} as its settings.`,
		`It can be a mistyped flag before -- (for example --${first.replace(/_/g, '-')}), which npm took as its own setting.`,
		'It can also come from an .npmrc file or from a shell variable.',
		`To find it: npm config get ${first.replace(/_/g, '-')}. In PowerShell: Get-ChildItem Env:npm_config_*. In Git Bash: env | grep -i npm_config_`,
		'If it is a flag of this script, put it after --, for example: npm run deploy -- --dry. Else remove the setting, then run again.'
	].join(' ');
}

/** Tracked files with assume-unchanged (lowercase tag) or skip-worktree (S) hide local edits. */
export function hiddenEditsRefusal(lsFilesV) {
	const hits = String(lsFilesV ?? '')
		.split(/\r?\n/)
		.filter((l) => /^([a-z]|S) /.test(l))
		.map((l) => l.slice(2));
	if (hits.length === 0) return null;
	return `${hits.length} tracked file(s) have the assume-unchanged or skip-worktree bit, so git status can hide local edits: ${hits.slice(0, 5).join(', ')}. Clear the bit (git update-index --no-assume-unchanged --no-skip-worktree <file>) and run again.`;
}

/** Wrangler v1 stored an API token that whoami still calls "OAuth Token". */
export function v1TokenRefusal(output) {
	if (!/Wrangler v1's `config` command/.test(String(output ?? ''))) return null;
	return 'The wrangler config holds a Wrangler v1 API token, not the OAuth sign-in. D-DEPLOY 1: a deploy uses no token. ACTION for Fabio: npx wrangler logout, then npx wrangler login.';
}

export function commitRefusal({ head, origin, headIsAncestor }) {
	const h = String(head ?? '').trim();
	const o = String(origin ?? '').trim();
	if (!h) return 'HEAD is unknown.';
	if (!o) return `origin/${DEFAULT_BRANCH} is unknown. The fetch failed.`;
	if (h === o) return null;
	if (headIsAncestor) {
		return `HEAD ${h.slice(0, 12)} is behind origin/${DEFAULT_BRANCH} ${o.slice(0, 12)}. A deploy of this tree undoes newer work. Update to origin/${DEFAULT_BRANCH} first.`;
	}
	return `HEAD ${h.slice(0, 12)} is not origin/${DEFAULT_BRANCH} ${o.slice(0, 12)}. Only the commit at the tip of origin/${DEFAULT_BRANCH} deploys to production.`;
}

/** The JSON object in the stdout of `wrangler whoami --json`, or null. */
export function parseWhoami(stdout) {
	const s = String(stdout ?? '');
	const a = s.indexOf('{');
	const b = s.lastIndexOf('}');
	if (a < 0 || b < a) return null;
	try {
		return JSON.parse(s.slice(a, b + 1));
	} catch {
		return null;
	}
}

/**
 * The sign-in must be the OAuth sign-in of this PC, to the Zarparia account.
 * Wrangler also reads web/.env and web/.env.local, so a token there shows
 * here as another authType, even when the shell holds none.
 */
export function whoamiRefusal(who, accountId = ACCOUNT_ID) {
	if (!who || typeof who !== 'object') return 'The read of the wrangler sign-in failed (`wrangler whoami --json`). Do not deploy until it works.';
	if (who.loggedIn !== true) {
		return 'Wrangler is not signed in. ACTION for Fabio: run `npx wrangler login` in web/, then run the deploy again.';
	}
	if (who.authType !== 'OAuth Token') {
		return `Wrangler uses "${who.authType}", not the OAuth sign-in of this PC. D-DEPLOY 1: a deploy uses no token. Remove the token from the shell and from web/.env*, then run again.`;
	}
	const ids = Array.isArray(who.accounts) ? who.accounts.map((x) => String(x?.id ?? '').toLowerCase()) : [];
	if (ids.includes(String(accountId).toLowerCase())) return null;
	return `Wrangler is signed in, but not to the Zarparia account ${accountId}. ACTION for Fabio: run \`npx wrangler login\` with the right account.`;
}

/** A token or redirect name with a value in a dotenv file that wrangler reads (web/.env, web/.env.local). */
export function envFileRefusal(files) {
	// Wrangler reads these files, and on Windows it reads the keys without case.
	const names = [...TOKEN_NAMES, ...REDIRECT_NAMES];
	const hits = [];
	for (const { name, text } of files) {
		for (const line of String(text ?? '').split(/\r?\n/)) {
			const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
			if (m && names.includes(m[1].toUpperCase()) && m[2].trim().replace(/^["']|["']$/g, '') !== '') hits.push(`${m[1]} in web/${name}`);
		}
	}
	if (hits.length === 0) return null;
	return `${hits.join(' and ')}: wrangler reads this file. D-DEPLOY 1 allows no token and no other environment or API host there. Remove the line and run again.`;
}

/** The roll-back command, from the repo root. It runs in PowerShell 5.1 and in Git Bash. */
export function rollbackCommand(versionId) {
	return `node web/node_modules/wrangler/bin/wrangler.js rollback ${versionId} --config web/wrangler.jsonc`;
}

/** Hides e-mail addresses in wrangler output that this script prints. */
export function redact(text) {
	return String(text ?? '').replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '<e-mail>');
}

/** The installed packages must be the ones of package-lock.json. */
export function installRefusal(lock, installed) {
	if (!lock || lock.unreadable) return 'web/package-lock.json is missing or cannot be read.';
	if (!installed || installed.unreadable) return 'web/node_modules/.package-lock.json is missing. Run npm ci in web/ first.';
	const want = lock.packages ?? {};
	const have = installed.packages ?? {};
	const bad = [];
	for (const [path, info] of Object.entries(want)) {
		if (!path.startsWith('node_modules/') || info.link) continue;
		const got = have[path];
		if (!got) {
			if (!info.optional && !info.devOptional && !info.peer) bad.push(`${path} is not installed`);
		} else if (info.version && got.version !== info.version) {
			bad.push(`${path} is ${got.version}, the lock file says ${info.version}`);
		}
	}
	if (bad.length === 0) return null;
	return `The installed packages differ from web/package-lock.json (${bad.length}: ${bad.slice(0, 3).join('; ')}). Run npm ci in web/ first.`;
}

/** Wrangler prints "No migrations to apply" when the remote D1 is current. */
export function migrationRefusal(status, output) {
	const text = String(output ?? '');
	if (status !== 0) return `The read of the D1 migrations failed (exit code ${status}). Do not deploy until it works.`;
	if (/No migrations to apply/i.test(text)) return null;
	const names = [...new Set(text.match(/\b\d{4}_[\w.-]+\.sql\b/g) ?? [])];
	return names.length > 0
		? `${names.length} D1 migration(s) are not applied to the remote database ${D1_NAME}: ${names.join(', ')}. Apply them first, after Fabio's go-ahead: npm run db:migrate:remote`
		: `The D1 migration list does not say "No migrations to apply". Read it, then run again:\n${redact(text.trim())}`;
}

/** The version that takes 100 % of the traffic, from `wrangler deployments status --json`. */
export function currentVersion(statusJson) {
	const versions = statusJson?.versions;
	if (!Array.isArray(versions) || versions.length === 0) return null;
	const top = [...versions].sort((a, b) => (b.percentage ?? 0) - (a.percentage ?? 0))[0];
	return typeof top?.version_id === 'string' ? top.version_id : null;
}

export function healthRefusal(status, text) {
	if (status !== 200) return `${HEALTH_URL} answered ${status}.`;
	try {
		if (JSON.parse(text)?.ok === true) return null;
	} catch {
		/* falls through */
	}
	return `${HEALTH_URL} answered 200, but not with "ok": true.`;
}

// ---------------------------------------------------------------- run

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const WRANGLER = join(WEB, 'node_modules', 'wrangler', 'bin', 'wrangler.js');

class Refusal extends Error {}
const refuse = (reason) => {
	throw new Refusal(reason);
};
const say = (line) => console.log(line);
const step = (line) => console.log(`\n== ${line}`);

function childEnv() {
	const env = { ...process.env, CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID };
	for (const n of [...TOKEN_NAMES, ...REDIRECT_NAMES]) delete env[n];
	return env;
}

/** A fixed command line. `shell: true` because Windows needs it for npm. */
function run(cmd, { cwd = WEB, capture = false, allowFail = false } = {}) {
	const r = spawnSync(cmd, {
		cwd,
		shell: true,
		env: childEnv(),
		encoding: 'utf8',
		stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit'
	});
	if (r.error) refuse(`Cannot start: ${cmd} (${r.error.message})`);
	if (r.status !== 0 && !allowFail) refuse(`This command failed with exit code ${r.status}: ${cmd}`);
	return { status: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}`, stdout: r.stdout ?? '' };
}

function git(args) {
	const r = spawnSync('git', args, { cwd: WEB, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
	if (r.error) refuse(`Cannot start git (${r.error.message}).`);
	return { status: r.status, stdout: (r.stdout ?? '').trim(), out: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim() };
}

/** The pinned wrangler of web/, never a downloaded one. */
function wrangler(args) {
	if (!existsSync(WRANGLER)) refuse(`The pinned wrangler is not installed (${relative(WEB, WRANGLER)}). Run npm ci in web/ first.`);
	// An explicit config: wrangler then reads no .wrangler/deploy/config.json redirect.
	const r = spawnSync(process.execPath, [WRANGLER, ...args, '--config', join(WEB, 'wrangler.jsonc')], {
		cwd: WEB,
		env: childEnv(),
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe']
	});
	if (r.error) refuse(`Cannot start wrangler (${r.error.message}).`);
	return { status: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}`, stdout: r.stdout ?? '' };
}

/** All untracked files, also when the git config hides them. */
function gitStatus() {
	const r = git(['status', '--porcelain', '--untracked-files=all']);
	if (r.status !== 0) refuse(`git status failed: ${r.out}`);
	return r.stdout;
}

function checkCommit(head) {
	const f = git(['fetch', 'origin', DEFAULT_BRANCH, '--quiet']);
	if (f.status !== 0) refuse(`git fetch origin ${DEFAULT_BRANCH} failed: ${redact(f.out)}`);
	const origin = git(['rev-parse', `origin/${DEFAULT_BRANCH}`]).stdout;
	const headIsAncestor = git(['merge-base', '--is-ancestor', head, origin]).status === 0;
	const cr = commitRefusal({ head, origin, headIsAncestor });
	if (cr) refuse(cr);
}

function readJson(path) {
	if (!existsSync(path)) return null;
	try {
		return JSON.parse(readFileSync(path, 'utf8'));
	} catch {
		return { unreadable: true };
	}
}

function readVersion() {
	const r = wrangler(['deployments', 'status', '--json']);
	try {
		return currentVersion(JSON.parse(r.stdout));
	} catch {
		return null;
	}
}

function checkShellAndEnvFiles() {
	const ter = tokenEnvRefusal(process.env);
	if (ter) refuse(ter);
	const rer = redirectEnvRefusal(process.env);
	if (rer) refuse(rer);
	const envFiles = ['.env', '.env.local']
		.filter((n) => existsSync(join(WEB, n)))
		.map((n) => ({ name: n, text: readFileSync(join(WEB, n), 'utf8') }));
	const efr = envFileRefusal(envFiles);
	if (efr) refuse(efr);
}

/** Returns the whoami output (for the scope warning) or refuses. */
function checkSignIn(account) {
	const whoRun = wrangler(['whoami', '--json']);
	const vr = v1TokenRefusal(whoRun.out);
	if (vr) refuse(vr);
	const wr = whoamiRefusal(parseWhoami(whoRun.stdout), account);
	if (wr) refuse(wr);
	return whoRun.out;
}

function guards(opts) {
	step('Folder and working tree');
	const config = existsSync(join(WEB, 'wrangler.jsonc')) ? readFileSync(join(WEB, 'wrangler.jsonc'), 'utf8') : '';
	if (!new RegExp(`"name"\\s*:\\s*"${WORKER_NAME}"`).test(config)) {
		refuse(`${join(WEB, 'wrangler.jsonc')} does not name the Worker "${WORKER_NAME}". Run this script from the Zarparia repo.`);
	}
	const top = git(['rev-parse', '--show-toplevel']);
	if (top.status !== 0) refuse('This folder is not a git checkout.');
	const repo = top.stdout;
	const tr = treeRefusal(gitStatus());
	if (tr) refuse(tr);
	// From the repo root: git ls-files lists only the current folder.
	const hr = hiddenEditsRefusal(git(['-C', repo, 'ls-files', '-v']).stdout);
	if (hr) refuse(hr);
	say('The folder is the Zarparia web app, and the tree is clean.');

	step('Node and the shell');
	const workflow = join(repo, '.github', 'workflows', 'deploy.yml');
	const nr = nodeRefusal(process.versions.node, ciNodeMajor(existsSync(workflow) ? readFileSync(workflow, 'utf8') : ''));
	if (nr) refuse(nr);
	say(`Node ${process.versions.node} is the major version of CI.`);
	checkShellAndEnvFiles();
	say('No Cloudflare token or redirect is set in this shell, and no token is in web/.env*.');

	step('Commit');
	const head = git(['rev-parse', 'HEAD']).stdout;
	if (opts.rehearse) {
		say(`HEAD is ${head}. Rehearsal: origin/${DEFAULT_BRANCH} is not compared. This run allows no deploy.`);
	} else {
		checkCommit(head);
		say(`HEAD is ${head}, and it equals origin/${DEFAULT_BRANCH}.`);
	}

	step('Wrangler sign-in and installed packages');
	const account = opts.testAccount ?? ACCOUNT_ID;
	const whoOut = checkSignIn(account);
	say(`Wrangler uses the OAuth sign-in, with access to account ${account}.`);
	if (/missing some expected Oauth scopes/i.test(whoOut)) {
		say('WARNING: wrangler says that the sign-in misses some OAuth scopes. If a later step fails on a permission, ACTION for Fabio: npx wrangler login.');
	}
	const ir = installRefusal(readJson(join(WEB, 'package-lock.json')), readJson(join(WEB, 'node_modules', '.package-lock.json')));
	if (ir) refuse(ir);
	say('The installed packages match web/package-lock.json.');
	return { head };
}

function checksAndBuild() {
	step('Typecheck (npm run check)');
	run('npm run check');
	// vitest-pool-workers tests the BUILT worker, so the build comes first (as in CI).
	step('Build (npm run build)');
	run('npm run build');
	step('Unit tests (npm test)');
	run('npm test');
	const after = treeRefusal(gitStatus());
	if (after) refuse(`The check, the build or the tests changed the tree. ${after}`);
	say('The tree is still clean.');

	step(`Remote D1 migrations of ${D1_NAME}`);
	const m = wrangler(['d1', 'migrations', 'list', D1_NAME, '--remote']);
	const mr = migrationRefusal(m.status, m.out);
	if (mr) refuse(mr);
	say('No D1 migration waits for the remote database.');
}

async function smoke(previous) {
	step(`Smoke check: ${HEALTH_URL}`);
	const end = Date.now() + SMOKE_WAIT_MS;
	let problem = null;
	for (;;) {
		try {
			const r = await fetch(`${HEALTH_URL}?smoke=${Date.now()}`, { cache: 'no-store' });
			problem = healthRefusal(r.status, await r.text());
		} catch (e) {
			problem = `${HEALTH_URL} did not answer (${e.message}).`;
		}
		if (!problem || Date.now() >= end) break;
		say(`Not yet: ${problem} Trying again in 5 seconds.`);
		await new Promise((res) => setTimeout(res, 5000));
	}
	const now = readVersion();
	if (!problem && !now) problem = 'The read of the current version after the upload failed, so the upload is not proven.';
	if (!problem && now === previous) {
		problem = `The current version is still ${previous}. The upload did not change production.`;
	}
	if (problem) {
		console.error(`\nSMOKE CHECK FAILED: ${problem}`);
		if (previous) console.error(`Roll-back, only after Fabio's yes, from the repo root: ${rollbackCommand(previous)}`);
		process.exitCode = 1;
		return;
	}
	say(`/api/health answers "ok": true. The current version is ${now}.`);
	say('\nDEPLOY PASSED.');
}

/**
 * The setting names that npm knows, from `npm config ls -l --json` in web/,
 * with no npm_ value in its shell (else an eaten flag lists itself). Runs only
 * when an npm_config_ name needs a check. Null when the list cannot be read.
 */
function npmKnownKeys() {
	if (Array.isArray(unknownNpmNames(process.env, null))) return null;
	const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^npm_/i.test(k)));
	const r = spawnSync('npm config ls -l --json --workspaces=false', { cwd: WEB, shell: true, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
	if (r.status !== 0) return null;
	try {
		return Object.keys(JSON.parse(r.stdout));
	} catch {
		return null;
	}
}

async function main() {
	// First what npm did with flags before `--`. npm reads a bare --dry as its
	// own --dry-run flag and does not pass it on (for example
	// `npm --prefix web run deploy --dry`). Any other eaten or mistyped flag
	// refuses.
	const lost = npmLostFlags(process.env);
	if (lost.refusal) refuse(lost.refusal);
	const ur = unknownNpmRefusal(unknownNpmNames(process.env, npmKnownKeys()));
	if (ur) refuse(ur);
	const parsed = parseArgs(process.argv.slice(2));
	if (!parsed.ok) refuse(parsed.reason);
	const { opts } = parsed;
	// Only runDecision() allows an upload. Every other run is a dry run.
	const decision = runDecision(opts, process.env);
	if (decision.refusal) refuse(decision.refusal);
	const upload = decision.upload === true;
	say(upload ? `UPLOAD RUN (npm run ${UPLOAD_SCRIPT}).` : 'DRY RUN: every guard, check, build and test, then a stop before the upload.');
	if (!upload && decision.npmDry && !opts.dry) say('npm got --dry (or --dry-run) as its own flag.');
	const { head } = guards(opts);
	checksAndBuild();

	step('Current production version (the roll-back target)');
	const previous = readVersion();
	if (previous) say(`Current version of the Worker: ${previous}`);
	else if (!upload) say('WARNING: the read of the current version failed. An upload run refuses at this step.');
	else refuse('The read of the current version failed, so no roll-back target is known. Find the fault, then run again.');

	if (!upload) {
		say(`\nDRY RUN PASSED for ${head}${opts.rehearse ? ' (rehearsal)' : ''}. The script stops before wrangler deploy. Nothing is uploaded.`);
		if (opts.rehearse) say('A rehearsal does not compare HEAD with origin/main, so its result allows no upload.');
		else say(`To upload this commit, after Fabio's go-ahead, run in web/ or in the repo root: npm run ${UPLOAD_SCRIPT}`);
		return;
	}

	step('The tree and the commit just before the upload');
	const late = treeRefusal(gitStatus());
	if (late) refuse(`The tree changed during the run. ${late}`);
	if (git(['rev-parse', 'HEAD']).stdout !== head) refuse(`HEAD changed during the run (it was ${head}).`);
	checkCommit(head);
	checkShellAndEnvFiles();
	checkSignIn(ACCOUNT_ID);
	say(`HEAD is still ${head}, it equals origin/${DEFAULT_BRANCH}, the tree is clean, and the sign-in is the OAuth sign-in.`);

	step(`wrangler deploy of ${head}`);
	// The output is captured and printed with e-mail addresses hidden.
	// stdin is not a TTY, so wrangler is non-interactive. Without --strict it
	// answers "yes" to its own conflict prompts (dashboard config differs, a
	// var replaces a secret). With --strict it stops the upload, exit code 1.
	const d = wrangler(['deploy', '--strict']);
	console.log(redact(d.out));
	if (d.status !== 0) {
		refuse(`wrangler deploy failed with exit code ${d.status}. If it stopped on a conflict, read the output above and ask Fabio. If a part was uploaded, roll back only after Fabio's yes, from the repo root: ${rollbackCommand(previous)}`);
	}
	await smoke(previous);
	if (!process.exitCode) say(`Record for the log: commit ${head}, previous version ${previous ?? 'unknown'}.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		await main();
	} catch (e) {
		if (e instanceof Refusal) {
			console.error(`\nREFUSED: ${e.message}`);
			process.exitCode = 1;
		} else {
			console.error(e);
			process.exitCode = 2;
		}
	}
} else if (process.argv[1] && /deploy\.mjs$/i.test(process.argv[1])) {
	console.error(`deploy.mjs did not start: the path of the script (${process.argv[1]}) does not match its module URL. Run it with: node scripts/deploy.mjs`);
	process.exitCode = 1;
}
