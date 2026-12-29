PREFIX ?= $(HOME)/.local

.PHONY: build lint test smoke install
build:
	pnpm build

lint:
	pnpm exec prettier --check "{core,adapters,plugins/*,cli}/src/**/*.ts" "{core,adapters,plugins/*,cli}/test/**/*.mjs" "cli/web/*" "scripts/*.mjs" "plugins/codex/build.mjs" "plugins/claude/build.mjs" "plugins/claude/plugin/hooks/*.js" "cli/build.mjs"
	pnpm check

# Exercise shared code and just the host being published.
.PHONY: verify-codex verify-dsh verify-claude
verify-codex verify-dsh verify-claude: verify-%:
	pnpm exec prettier --check "{core,adapters,cli,plugins/shared,plugins/acp,plugins/$*}/src/**/*.ts" "{core,adapters,cli,plugins/shared,plugins/acp,plugins/$*}/test/**/*.mjs" "cli/web/*" scripts/distribution.mjs scripts/bundle.mjs $(wildcard plugins/$*/plugin/hooks/*.js) scripts/$*.test.mjs cli/build.mjs $(wildcard plugins/$*/build.mjs)
	pnpm exec tsc -b cli plugins/$*
	pnpm --filter ./cli bundle
	pnpm --filter ./plugins/$* bundle
	node --test adapters/test/*.test.mjs core/test/*.test.mjs cli/test/*.test.mjs plugins/shared/test/*.test.mjs plugins/$*/test/*.test.mjs scripts/$*.test.mjs

test:
	pnpm test

smoke:
	pnpm smoke

install:
	pnpm install --frozen-lockfile
	pnpm exec tsc -b cli
	pnpm --filter @compforge/teamwork-cli bundle
	install -d "$(DESTDIR)$(PREFIX)/bin"
	install -m 755 cli/dist/teamwork "$(DESTDIR)$(PREFIX)/bin/teamwork"
