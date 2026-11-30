.PHONY: help dev build start stop restart logs clean sync-claude docker-up docker-down docker-logs docker-rebuild docker-shell db-up db-down db-logs db-generate test-db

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
	@echo "  make sync-claude       Sync phone CLAUDE.md from global"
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

dev:
	npm run dev

build:
	npm run build

# ============================================================================
# DOCKER (production stack on dock01: hits pg01)
# ============================================================================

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

clean:
	rm -rf dist node_modules

.DEFAULT_GOAL := help
