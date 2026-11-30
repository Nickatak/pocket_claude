.PHONY: help dev build start stop restart logs clean sync-claude sync-phone docker-up docker-down docker-logs docker-rebuild docker-shell db-up db-down db-logs db-generate test-db test-e2e

# ============================================================================
# HELP
# ============================================================================

help:
	@echo "pocket-claude - command reference"
	@echo ""
	@echo "Development"
	@echo "  make db-up             Start local dev Postgres (docker)"
	@echo "  make db-down           Stop local dev Postgres"
	@echo "  make db-logs           Stream dev DB logs"
	@echo "  make db-generate       Generate a migration from schema changes"
	@echo "  make test-db           Run the database tests against a throwaway Postgres"
	@echo "  make test-e2e          Run the browser tests (Playwright) against a throwaway Postgres"
	@echo "  make dev               Run dev server (tsx watch, hot reload)"
	@echo "  make build             Build TypeScript to dist/"
	@echo ""
	@echo "Docker (production stack)"
	@echo "  make docker-up         Build and start container (detached)"
	@echo "  make docker-down       Stop and remove container"
	@echo "  make docker-rebuild    Force rebuild image and restart"
	@echo "  make docker-logs       Stream container logs"
	@echo "  make docker-shell      Shell into running container"
	@echo ""
	@echo "Utilities"
	@echo "  make sync-claude       Build phone prompt + reference snapshot locally"
	@echo "  make sync-phone        Build both, copy them to dock01, restart"
	@echo "  make clean             Remove dist/ and node_modules/"

# ============================================================================
# DEVELOPMENT
# ============================================================================

db-up:
	docker compose -f docker-compose.dev.yml up -d

db-down:
	docker compose -f docker-compose.dev.yml down

db-logs:
	docker compose -f docker-compose.dev.yml logs -f --tail=200

db-generate:
	npm run db:generate

# The database tests against a throwaway Postgres 17 on port 5544, removed
# afterwards whether the tests pass or not. Ready means accepting TCP, which
# the image only does once its first-boot setup has finished.
test-db:
	@docker run -d --rm --name pocket-claude-test-db -e POSTGRES_PASSWORD=test -p 5544:5432 postgres:17 >/dev/null
	@until docker exec pocket-claude-test-db pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1; do sleep 1; done
	@TEST_DATABASE_URL=postgres://postgres:test@127.0.0.1:5544/postgres npm run test:db; \
		status=$$?; docker stop pocket-claude-test-db >/dev/null; exit $$status

# The end-to-end tests, the same way, on port 5545 so both can run at once.
# Chromium comes from `npx playwright install chromium`, once per machine.
test-e2e:
	@docker run -d --rm --name pocket-claude-test-e2e-db -e POSTGRES_PASSWORD=test -p 5545:5432 postgres:17 >/dev/null
	@until docker exec pocket-claude-test-e2e-db pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1; do sleep 1; done
	@TEST_DATABASE_URL=postgres://postgres:test@127.0.0.1:5545/postgres npm run test:e2e; \
		status=$$?; docker stop pocket-claude-test-e2e-db >/dev/null; exit $$status

dev:
	npm run dev

build:
	npm run build

# ============================================================================
# DOCKER (production stack on dock01: hits pg01)
# ============================================================================

# Where `make sync-phone` copies the phone prompt and the reference snapshot.
DEPLOY_HOST ?= nick@10.20.0.110
DEPLOY_DIR ?= tools/pocket_claude
PHONE_WORKSPACE ?= /home/nick/tools/pocket_claude_workspace

docker-up:
	docker compose up -d --build

docker-down:
	docker compose down --remove-orphans

docker-rebuild:
	docker compose up -d --build --force-recreate

docker-logs:
	docker compose logs -f --tail=200

docker-shell:
	docker compose exec pocket-claude sh

# ============================================================================
# UTILITIES
# ============================================================================

sync-claude:
	@cp ~/.claude/output-styles/personal.md config/CLAUDE.md
	@sed -i '1{/^---$$/!q};1,/^---$$/d' config/CLAUDE.md
	@cat config/phone-additions.md >> config/CLAUDE.md
	@echo "Synced config/CLAUDE.md from ~/.claude/output-styles/personal.md (frontmatter stripped, phone overrides appended)"
	@{ sed "s/@DATE@/$$(date +%F)/" config/reference-header.md; cat ~/.claude/CLAUDE.md; } > config/reference-snapshot.md
	@echo "Built config/reference-snapshot.md from ~/.claude/CLAUDE.md"

# The phone prompt is read at server startup, so the restart is what applies
# it; a prompt running at that moment is cut off. The snapshot is read per
# query from the working directory.
sync-phone: sync-claude
	scp -q config/CLAUDE.md $(DEPLOY_HOST):$(DEPLOY_DIR)/config/CLAUDE.md
	scp -q config/reference-snapshot.md $(DEPLOY_HOST):$(PHONE_WORKSPACE)/CLAUDE.md
	ssh $(DEPLOY_HOST) 'cd $(DEPLOY_DIR) && docker compose restart pocket-claude'

clean:
	rm -rf dist node_modules

.DEFAULT_GOAL := help
