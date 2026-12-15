/** Commitlint configuration requiring conventional commits with lowercase subjects. */

export default {
  extends: ["@commitlint/config-conventional"],
  rules: {
    "subject-case": [2, "always", "lower-case"],
    "body-max-line-length": [0],
  },
};
