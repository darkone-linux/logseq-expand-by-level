# logseq-expand-by-level
# darkone@darkone.yt

_default:
	@just --list

# Launch Vite dev server
dev:
	npm run dev

# Clean build outputs
clean:
	rm -rf dist
	@echo "Cleaned dist/"

# Build the plugin
build:
	npm run build

# Bump version, write the CHANGELOG entry, commit and tag: just bump [patch|minor|major]
bump type="patch":
	#!/usr/bin/env bash
	set -euo pipefail
	OLD=$(node -p "require('./package.json').version")
	npm version {{type}} --no-git-tag-version --no-commit-hooks > /dev/null
	NEW=$(node -p "require('./package.json').version")
	echo "Bumping $OLD → $NEW"
	# New entry from the commits since the last tag, under the "# Changelog" title.
	ENTRY=$(git-cliff --config cliff.toml --unreleased --tag "v$NEW" 2>/dev/null | sed '/./,$!d')
	{ head -n 2 CHANGELOG.md; printf '%s\n\n' "$ENTRY"; tail -n +3 CHANGELOG.md; } > CHANGELOG.md.new
	mv CHANGELOG.md.new CHANGELOG.md
	git add package.json package-lock.json CHANGELOG.md
	git commit -m "Release v$NEW"
	git tag "v$NEW"
	echo "Done — run: git push && git push --tags"

# Typecheck, build, bump, push branch and tag; publish.yml builds the GitHub release: just release <patch|minor|major>
release level:
	#!/usr/bin/env bash
	set -euo pipefail
	case "{{level}}" in patch|minor|major) ;; *) echo "usage: just release <patch|minor|major>" >&2; exit 1 ;; esac
	[ "$(git branch --show-current)" = main ] || { echo "Not on main." >&2; exit 1; }
	[ -z "$(git status --porcelain)" ] || { echo "Working tree not clean." >&2; exit 1; }
	# Behind origin, the push would be refused after bump already committed and tagged.
	git fetch -q origin main
	[ -z "$(git rev-list HEAD..origin/main)" ] || { echo "main is behind origin — pull first." >&2; exit 1; }
	# Same build as publish.yml: a red workflow after the push means a tag without a release.
	npm ci
	npx tsc --noEmit
	npm run build
	just bump {{level}}
	NEW=$(node -p "require('./package.json').version")
	git push --atomic origin main "v$NEW"
	echo "Pushed v$NEW — publish.yml builds the GitHub release."
