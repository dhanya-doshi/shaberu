# AGENTS.md — Mandatory Rules for All AI Agents

These rules are **mandatory** and apply to every AI agent working in this
repository. Violating any of them is a blocking error.

## 1. Never commit directly to `main`

`main` is protected. You must **NEVER** commit, amend, merge, or push directly
to `main`.

## 2. Always work on a branch

Before editing any code, create and switch to a new branch:

- New features: `feat/<name>`
- Bug fixes: `fix/<name>`

```bash
git switch main
git pull --ff-only origin main
git switch -c feat/<name>
```

Only open a Pull Request back into `main` when your work is complete.

## 3. Never commit `.env` files

Never stage, commit, or push any `.env` file (`.env`, `.env.local`,
`.env.*`, etc.). These are already ignored by `.gitignore`. If you need to
document required variables, update `.env.example` with placeholder values
only — never real secrets or credentials.

## 4. Unit tests for every new backend endpoint

Every new backend endpoint **must** ship with unit tests in the same change.
A Pull Request that adds an endpoint without tests is not mergeable.

## 5. Use Conventional Commits

All commit messages must follow the Conventional Commits format:

```
<type>(<scope>): <description>
```

Examples:

```
feat(auth): add password reset endpoint
fix(api): handle empty payload on create
chore(repo): initialize CI pipeline
```

Allowed types include `feat`, `fix`, `chore`, `docs`, `test`, `refactor`,
`perf`, `build`, and `ci`.

## 6. Follow the UI design system

Before changing anything under `frontend/` (pages, components, theme tokens,
Tailwind config, or global CSS), read **`docs/UI_DESIGN.md`**. It is the
canonical, persistent design context for Shaberu's OpenFolio design system:
color/typography/spacing/motion tokens, the screen map (Library & Import Hub,
Active Reader timeline studio, Study Assistant, audio dock), the component
inventory, and the ground rules for accessible, theme-token-driven UI. Keep
that file in sync when the design system changes.

## Enforcement

- CI runs on every Pull Request to `main` (see `.github/workflows/ci.yml`).
- Reviewers (human or agent) must reject changes that break these rules.
