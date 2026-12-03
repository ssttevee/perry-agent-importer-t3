# perry-agent-importer-t3

Convert T3 Code threads into session import bundles for [Perry](https://github.com/ssttevee/perry-agent).

The tool reads the local T3 Code database (read-only, from a copy) and writes a `perry-import-v1` bundle. Perry imports the bundle into a workspace. The bundle format is in the Perry repository: `docs/import-format.md` and `docs/import-format.schema.json`.

Status: in development. See `docs/work/README.md`.

## License

MIT or Apache-2.0, at your option.
