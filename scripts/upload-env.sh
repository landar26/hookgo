#!/usr/bin/env bash

set -euo pipefail

usage() {
	cat <<'EOF'
Usage: scripts/upload-env.sh [options] [env-file]

Upload secret values from a dotenv file as Cloudflare Worker secrets.
Keys already declared under `vars` in wrangler.jsonc are skipped.

Arguments:
  env-file          Dotenv file to upload (default: .env.production)

Options:
  -e, --env NAME    Wrangler environment (for example: staging)
  -y, --yes         Skip the confirmation prompt
  -h, --help        Show this help

Examples:
  npm run env:upload
  npm run env:upload -- --env staging .env.staging
  npm run env:upload -- --yes .env.production
EOF
}

wrangler_env=""
env_file=".dev.vars"
assume_yes=false
env_file_set=false

while (($# > 0)); do
	case "$1" in
		-e|--env)
			if (($# < 2)); then
				echo "error: $1 requires a value" >&2
				exit 2
			fi
			wrangler_env="$2"
			shift 2
			;;
		-y|--yes)
			assume_yes=true
			shift
			;;
		-h|--help)
			usage
			exit 0
			;;
		-*)
			echo "error: unknown option: $1" >&2
			usage >&2
			exit 2
			;;
		*)
			if [[ "$env_file_set" == true ]]; then
				echo "error: only one env file may be supplied" >&2
				exit 2
			fi
			env_file="$1"
			env_file_set=true
			shift
			;;
	esac
done

if [[ ! -f "$env_file" ]]; then
	echo "error: env file not found: $env_file" >&2
	echo "Create it first; .dev.vars.example documents the available values." >&2
	exit 1
fi

if [[ ! -s "$env_file" ]]; then
	echo "error: env file is empty: $env_file" >&2
	exit 1
fi

# Refuse tracked credential files. `--error-unmatch` prints nothing because both
# stdout and stderr are redirected, so secret values and paths remain private.
if git rev-parse --is-inside-work-tree >/dev/null 2>&1 \
	&& git ls-files --error-unmatch -- "$env_file" >/dev/null 2>&1; then
	echo "error: refusing to upload from a Git-tracked file: $env_file" >&2
	echo "Move secrets to an ignored .env.* file first." >&2
	exit 1
fi

target="production"
if [[ -n "$wrangler_env" ]]; then
	target="$wrangler_env"
fi

# A Worker binding cannot be both a plain-text `vars` entry and a secret. Keep
# this list in sync with wrangler.jsonc. ABUSE_EMAIL is retained here as a
# retired key so an old dotenv file cannot accidentally recreate it as a secret.
# The filter writes only real secrets to a private temporary file.
config_var_names=(
	PUBLIC_HOST
	FALLBACK_HOSTS
	MIN_APP_VERSION
	ABUSE_EMAIL
	FORWARD_TIMEOUT_MS
)

temp_dir="$(mktemp -d /tmp/hookgo-secrets.XXXXXX)"
trap 'rm -rf "$temp_dir"' EXIT
secrets_file="$temp_dir/secrets.json"

# This is the same dotenv grammar used by Wrangler 4. Values are written only
# to the mode-700 temporary directory and are never printed to the terminal.
node - "$env_file" "$secrets_file" "${config_var_names[@]}" <<'NODE'
const fs = require("node:fs");

const [, , source, destination, ...plainVarNames] = process.argv;
const plainVars = new Set(plainVarNames);
const dotenv = fs.readFileSync(source, "utf8").replace(/\r\n?/g, "\n");
const line = /(?:^|^)\s*(?:export\s+)?([\w.-]+)(?:\s*=\s*?|:\s+?)(\s*'(?:\\'|[^'])*'|\s*"(?:\\"|[^"])*"|\s*`(?:\\`|[^`])*`|[^#\r\n]+)?\s*(?:#.*)?(?:$|$)/mg;
const secrets = {};
const skipped = [];

let match;
while ((match = line.exec(dotenv)) !== null) {
	const key = match[1];
	let value = (match[2] || "").trim();
	const quote = value[0];
	value = value.replace(/^(['"`])([\s\S]*)\1$/mg, "$2");
	if (quote === '"') {
		value = value.replace(/\\n/g, "\n").replace(/\\r/g, "\r");
	}

	if (plainVars.has(key)) {
		skipped.push(key);
	} else {
		secrets[key] = value;
	}
}

const secretNames = Object.keys(secrets);
if (skipped.length > 0) {
	console.log(`Config vars skipped: ${skipped.join(", ")}`);
}
if (secretNames.length === 0) {
	console.error("error: no secrets found after excluding wrangler.jsonc vars");
	process.exit(1);
}

console.log(`Secrets to upload: ${secretNames.join(", ")}`);
fs.writeFileSync(destination, JSON.stringify(secrets), { mode: 0o600 });
NODE

wrangler_args=(secret bulk "$secrets_file")
if [[ -n "$wrangler_env" ]]; then
	wrangler_args+=(--env "$wrangler_env")
fi

echo "Worker: hookgo"
echo "Target: $target"
echo "Source: $env_file"
echo "Non-config entries will be uploaded as encrypted Worker secrets."

if [[ "$assume_yes" != true ]]; then
	if [[ ! -t 0 ]]; then
		echo "error: confirmation requires a terminal; pass --yes for CI" >&2
		exit 1
	fi
	read -r -p "Continue? [y/N] " answer
	case "$answer" in
		y|Y|yes|YES) ;;
		*)
			echo "Cancelled."
			exit 0
			;;
	esac
fi

npx --no-install wrangler "${wrangler_args[@]}"
