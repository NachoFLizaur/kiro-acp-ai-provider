# Engine defaults in tests

Ordinary `bun test` pins the internal default to v2 through a test-only preload. Existing startup fixtures use the v2 protocol. The production package never reads the test-only environment setting and exposes no default override in its entry points.

`bun run test:engines` runs the recorded files twice: the v2 pin, then the production default. When that default is v3, v2-only ACP peers exercise the classified startup fallback. The default-selection probes verify both modes in separate processes.

The preload keeps startup-count and partially stubbed-client fixtures on their intended protocol. Setting v2 in each fixture would duplicate setup; a public environment override would add a user-visible bypass. The shared test-only setting avoids both.

`engine-matrix.json` records eligible files and exclusions. Engine-specific payload/permission/startup fixtures remain in the full pinned suite or their explicit-engine suites; an excluded v2-internals test is not evidence of v3 behavioral parity.
