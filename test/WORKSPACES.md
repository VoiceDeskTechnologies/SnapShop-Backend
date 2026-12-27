# Merchant and platform browser checks

Build the matching frontend with `npm run build` before running this test. Use a clean local checkout without production environment files. From the backend directory with dependencies installed, run the following PowerShell commands.

```powershell
$env:CHROME_BIN = 'C:/Program Files/Google/Chrome/Application/chrome.exe'
$env:CAPTURE = '1'
npm run test:workspaces
node test/workspace-report.mjs
```

The default paths assume sibling `frontend` and `backend` folders. For separate release checkouts, set `FRONTEND_DIR` to the built Next.js folder and `SNAPSHOP_TEST_MIGRATIONS` to the local backend's `supabase/migrations` directory. The test uses a fresh PGlite database, Fastify, a local identity stub and a temporary browser context. It never needs a real Supabase session. The elevated request limit applies only to this test instance. Keep the default loopback port 31876 free or set `TEST_PORT`.

The runner discovers both route trees and compares them with `workspace-headings.json`. Add a fixture and an expected heading for each new page. Each rendered page is checked at 320, 360, 390, 768, 1024, 1280 and 1440 CSS pixels. Search and filter checks flag collapsed fields, buttons with excessive dimensions, overlapping controls and icons inside the text area. The unknown-module fallback checks the missing-page response. PayPal exercises denied consent. The editor has its own full-screen layout and preview check. Other pages exercise workspace search and mobile navigation.

Find results in `$env:TEMP/snapshop-workspaces/results.json`. Set `REPORT_DIR` to change the directory. With `CAPTURE=1` the runner saves the top 840 pixels of each rendered page at 320 pixels wide. For a focused rerun set `ONLY` to a regular expression such as `^/settings`. Clear the filter before reporting a full pass.

The report command creates a searchable, standalone `workspace-report.html` in the results folder. Run it after a full capture in the same folder.

For a focused menu and registration run in PowerShell, set `$env:ONLY='^/(dashboard|admin|online-store/editor|apps/installed)$'` and `$env:REGISTRATION='1'` before running the browser test. The registration test measures controls at eight widths and walks through the landing page signup steps with a simulated new email. It stops before account creation. Menu checks cover touch, mouse, keyboard dismissal, switching dropdowns, expanding submenus and using the collapsed desktop navigation.

A pass covers local rendering, redirects, monitored browser errors, layout and the interactions in the script. It does not validate every role or mutation, live authentication, payment settlement, delivery services or physical-device behavior.
