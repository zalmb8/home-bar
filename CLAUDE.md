# Home Bar App — Agent Working Guide

@AGENTS.md

## Visual Verification for UI Stories (Orca Built-in Browser)

Playwright (`npm run test:e2e` / `--project=mobile-360` / `--project=display-1080p`) is the authoritative automated gate for behavior, security, `scrollWidth`, and touch-target assertions.

Whenever you build or modify UI routes or components (`src/app/**/page.tsx`, `src/components/**`), **after Playwright passes**, also run a quick visual craft pass in Orca's built-in browser to catch issues assertions miss (contrast, truncation, awkward wrapping, modal alignment, responsive card-to-table transitions):

1. Load the browser CLI reference if needed:
   ```text
   orca skills get orca-cli --reference references/browser.md
   ```
2. Start the built standalone server against your test database on an isolated port (e.g., `PORT=3100+`) so parallel worktrees never collide on `3000`.
3. Open a headless tab and pin its `browserPageId`:
   ```text
   orca tab create --url http://127.0.0.1:<port>/gate --headless --json
   ```
4. Capture `orca full-screenshot --page <id>` across key states (populated, empty, error/modal) at the target viewports for the page:
   - **Mobile-first (`360px`+):** `orca viewport --page <id> --width 360 --height 800 --scale 3 --mobile --json` (or `orca set device --page <id> --name "iPhone 15" --json`)
   - **Desktop (`md:`+ tables/admin):** `orca viewport --page <id> --width 1280 --height 800 --json`
   - **Promotion Mode slideshow (`/promotion`):** `orca viewport --page <id> --width 1920 --height 1080 --json`
5. Inspect the saved PNGs with your file reader tool and check `orca console --page <id> --limit 50 --json`. Fix any visual blemishes before committing.
6. Close the tab (`orca tab close --index ...` or via `orca tab list --json`) and stop your local server before reporting completion.
