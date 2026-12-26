import baseConfig from "@multica/eslint-config/base";

export default [
  { ignores: ["dist/**", "ui/main.js"] },
  ...baseConfig,
];
