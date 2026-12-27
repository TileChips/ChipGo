# ChipGO Workbench

The [Desktop entry](src/client.jsx) and [Community entry](src/community.jsx) connect the same [panels](src/panels/) and [data loader](src/data/loader.mjs) to DSH. Run `npm run test:workbench` at the repository root to check both bundles. The [native bridge](src/bridge.js) exposes desktop actions when the host supports them. [Layout viewer](layout-window.html) runs in a separate window.

Build the browser files alone with `npm run build -w plugins/dsh/workbench`. The [Community package](../README.md) adds a sidebar entry and leaves native controls disabled.

From the repository root, run `npm run build:workbench -w desktop` to build and stage the plugin in `desktop/.runtime/chipgo-workbench/`. Edit `src/` and the layout assets. The generated JavaScript bundles are ignored by Git.
