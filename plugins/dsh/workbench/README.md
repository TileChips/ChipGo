# ChipGO Workbench

The [client entry](src/client.jsx) connects React panels to DSH. The [native bridge](src/bridge.js) exposes desktop actions when the host supports them. [Layout viewer](layout-window.html) runs in a separate window.

From the repository root, run `npm run build:workbench -w desktop` to build and stage the plugin in `desktop/.runtime/chipgo-workbench/`. Edit `src/` and the layout assets. The generated JavaScript bundles are ignored by Git.
