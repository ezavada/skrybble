# Vendored PDG MVC framework

`pdg-mvc-app/` is the complete `src/js/mvc-app` directory from public
[PDG v1.3.0](https://github.com/ezavada/pdg/tree/v1.3.0) at commit
`29d3a5bbc8f0d8f377f0a92e56ace077f329d1cf`.
`pdg-defs.js` is the matching `src/js/pdg-defs.js` file. Both match the release
sources byte for byte. No local framework patches are applied.

This snapshot includes Scene-clock-based MVC animation and the Unicode editing
improvements previously carried by Skrybble. It requires a PDG v1.3 runtime;
`./skrybble` downloads and verifies the pinned public release automatically.

The files are distributed under `PDG-LICENSE`. To update the dependency,
replace the whole MVC directory and `pdg-defs.js` from one PDG revision and
record its provenance here. Update `tools/pdg-release.env` with the matching
release commit, assets and hashes together.
Run the smoke, unit and drawing suites against the matching runtime.
