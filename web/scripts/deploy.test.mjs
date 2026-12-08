// Unit tests of the pure decision functions of scripts/deploy.mjs.
// They use fake arguments and fake environments only. No test starts the
// script, runs wrangler, or reaches the upload path. `npm test` runs this
// file with `node --test` after vitest (vitest tests the Worker in workerd).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
	parseArgs,
	runDecision,
	npmLostFlags,
	unknownNpmNames,
	unknownNpmRefusal,
	envValue,
	treeRefusal,
	tokenEnvRefusal,
	redirectEnvRefusal,
	envFileRefusal,
	whoamiRefusal,
	v1TokenRefusal,
	hiddenEditsRefusal,
	commitRefusal,
	migrationRefusal,
	rollbackCommand,
	ACCOUNT_ID
} from './deploy.mjs';

const P = (argv) => {
	const r = parseArgs(argv);
	assert.equal(r.ok, true, r.reason);
	return r.opts;
};
const UP = { npm_lifecycle_event: 'deploy:upload' };
const D = (argv, env) => runDecision(P(argv), env);
const KEYS = ['engine-strict', 'user-agent', 'loglevel', 'prefix', 'dry-run', 'cache'];

test('parseArgs reads the flags and refuses others', () => {
	assert.deepEqual(P(['--upload']), { dry: false, rehearse: false, testAccount: null, upload: true });
	assert.deepEqual(P(['--dry', '--rehearse']), { dry: true, rehearse: true, testAccount: null, upload: false });
	assert.equal(P(['--test-account', 'abc']).testAccount, 'abc');
	assert.equal(parseArgs(['--test-account']).ok, false);
	assert.equal(parseArgs(['--force']).ok, false);
	assert.equal(parseArgs(['--upload', '--force']).ok, false);
});

test('rule 2: an upload needs --upload AND the npm script deploy:upload', () => {
	assert.deepEqual(D(['--upload'], UP), { upload: true, refusal: null, npmDry: false });
	for (const env of [{}, { npm_lifecycle_event: 'deploy' }, { npm_lifecycle_event: 'deploy:check' }]) {
		const r = D(['--upload'], env);
		assert.equal(r.upload, false);
		assert.match(r.refusal, /npm run deploy:upload/);
	}
});

test('rule 3: a run with no flag is a dry run', () => {
	assert.deepEqual(D([], { npm_lifecycle_event: 'deploy' }), { upload: false, refusal: null, npmDry: false });
	assert.equal(D([], UP).upload, false);
});

test('rule 4: the modes stay, and an upload with a mode or npm dry refuses', () => {
	assert.equal(D(['--dry'], {}).refusal, null);
	assert.equal(D(['--dry', '--rehearse'], {}).refusal, null);
	assert.equal(D(['--rehearse'], {}).upload, false);
	assert.equal(D(['--dry', '--test-account', 'x'], {}).refusal, null);
	assert.match(D(['--upload', '--dry'], UP).refusal, /--dry came/);
	assert.match(D(['--upload', '--rehearse'], UP).refusal, /--rehearse came/);
	assert.match(D(['--upload', '--test-account', 'x'], UP).refusal, /--test-account came/);
	for (const extra of [{ npm_config_dry_run: 'true' }, { npm_config_dry: 'true' }, { npm_config_dry_run: 'false' }, { NPM_CONFIG_DRY_RUN: 'true' }, { npm_config_dry: '' }]) {
		const r = D(['--upload'], { ...UP, ...extra });
		assert.equal(r.upload, false, JSON.stringify(extra));
		assert.match(r.refusal, /dry-run setting/);
	}
});

test('rule 5: npm took a flag of this script as its own setting', () => {
	assert.match(npmLostFlags({ npm_config_upload: 'true' }).refusal, /npm took --upload.*npm run deploy:upload/);
	assert.match(npmLostFlags({ npm_config_upload: 'false' }).refusal, /npm run deploy:upload/);
	assert.match(npmLostFlags({ NPM_CONFIG_UPLOAD: 'true' }).refusal, /npm run deploy:upload/);
	assert.match(npmLostFlags({ npm_config_rehearse: 'true' }).refusal, /npm_config_rehearse/);
	assert.match(npmLostFlags({ npm_config_test_account: 'x' }).refusal, /npm_config_test_account/);
	assert.deepEqual(npmLostFlags({ npm_config_dry_run: 'true' }), { dry: true, refusal: null });
	assert.deepEqual(npmLostFlags({ npm_config_dry: 'true' }), { dry: true, refusal: null });
	assert.deepEqual(npmLostFlags({}), { dry: false, refusal: null });
});

test('rule T: an npm_config_ name that npm does not list refuses', () => {
	assert.deepEqual(unknownNpmNames({ PATH: 'x' }, null), []);
	assert.deepEqual(unknownNpmNames({ npm_config_engine_strict: 'true', npm_config_loglevel: 'silent', npm_config_user_agent: 'npm' }, KEYS), []);
	assert.deepEqual(unknownNpmNames({ npm_config_global_prefix: 'x', npm_config_local_prefix: 'y', npm_config_npm_version: '11', npm_config_node_gyp: 'z' }, null), []);
	assert.deepEqual(unknownNpmNames({ npm_config_email: 'x', npm_config_username: 'y', npm_config_authtoken: 'z' }, null), []);
	assert.deepEqual(unknownNpmNames({ npm_config_dry_run: 'true', npm_config_upload: 'true' }, null), []);
	assert.equal(unknownNpmNames({ npm_config_dryrun: 'true' }, null), null);
	assert.deepEqual(unknownNpmNames({ npm_config_dryrun: 'true' }, KEYS), ['dryrun']);
	assert.deepEqual(unknownNpmNames({ NPM_CONFIG_DRYRUN: 'true' }, KEYS), ['dryrun']);
	assert.deepEqual(unknownNpmNames({ Npm_Config_Rehears: 'true' }, KEYS), ['rehears']);
	assert.deepEqual(unknownNpmNames({ npm_config_python: 'C:/py' }, KEYS), ['python']);
	assert.match(unknownNpmRefusal(null), /cannot be read/);
	assert.equal(unknownNpmRefusal([]), null);
	const r = unknownNpmRefusal(['python']);
	assert.match(r, /npm_config_python/);
	assert.match(r, /\.npmrc file or from a shell variable/);
	assert.match(r, /npm config get python/);
	assert.match(r, /Get-ChildItem Env:npm_config_\*/);
	assert.doesNotMatch(r, /Is it a mistyped flag\?/);
});

test('envValue reads a name without letter case', () => {
	assert.equal(envValue({ NPM_LIFECYCLE_EVENT: 'deploy:upload' }, 'npm_lifecycle_event'), 'deploy:upload');
	assert.equal(envValue({}, 'npm_config_dry'), undefined);
});

test('guards of the shell, files, sign-in and tree', () => {
	assert.equal(treeRefusal('?? .claude/notes.md\n'), null);
	assert.match(treeRefusal(' M web/package.json'), /not clean/);
	assert.match(tokenEnvRefusal({ CLOUDFLARE_API_TOKEN: 'x' }), /CLOUDFLARE_API_TOKEN is set/);
	assert.match(redirectEnvRefusal({ CF_API_BASE_URL: 'x' }), /CF_API_BASE_URL is set/);
	assert.match(envFileRefusal([{ name: '.env', text: 'cloudflare_env=staging' }]), /cloudflare_env in web\/.env/);
	assert.equal(whoamiRefusal({ loggedIn: true, authType: 'OAuth Token', accounts: [{ id: ACCOUNT_ID }] }), null);
	assert.match(whoamiRefusal({ loggedIn: true, authType: 'User API Token', accounts: [{ id: ACCOUNT_ID }] }), /not the OAuth sign-in/);
	assert.match(v1TokenRefusal("you have used Wrangler v1's `config` command"), /Wrangler v1 API token/);
	assert.match(hiddenEditsRefusal('H a\nS b'), /1 tracked file/);
	assert.match(commitRefusal({ head: 'a', origin: 'b', headIsAncestor: false }), /not origin\/main/);
	assert.equal(migrationRefusal(0, 'No migrations to apply!'), null);
	assert.ok(!rollbackCommand('v1').includes('&&'));
});
