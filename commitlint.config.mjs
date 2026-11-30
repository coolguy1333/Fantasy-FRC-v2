// Checked on every pull request (.github/workflows/pr-title.yml): each commit
// message must follow conventional commits, with the same types as PR titles.
export default {
  extends: ["@commitlint/config-conventional"],
  rules: {
    "type-enum": [2, "always", ["feat", "fix", "docs", "chore", "refactor", "test", "ci", "perf", "build"]]
  }
};
