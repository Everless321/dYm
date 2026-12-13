## Summary

<!-- Briefly describe what this PR changes and why. Both English and Simplified Chinese are welcome. -->

## Related Issue

<!-- Link any related issue, e.g., Closes #123 -->

## Verification Checklist

- [ ] `npm run typecheck` and `npm run build` pass for both Node/Main and Web/Renderer
- [ ] `npm test` (`vitest run`) passes, with new/updated unit tests for behavioral changes
- [ ] Modified TypeScript/React files pass `npx eslint <files>` and Prettier formatting
- [ ] If modifying `docs/`, `npm run docs:build` succeeds
- [ ] If modifying `src/panel/` or `panel/`, `npm run panel:build` succeeds
- [ ] No raw credentials, cookies, or personal user data are included in code, fixtures, or screenshots
