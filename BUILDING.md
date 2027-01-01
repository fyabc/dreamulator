# Building Dreamulator from the web source package

在发布版「许可与源码」页面下载 ZIP。请将下载文件的 SHA-256 与页面上显示的完整校验值比较。
Windows 可用 `Get-FileHash <文件名> -Algorithm SHA256`，Linux 可用 `sha256sum <文件名>`。
解压后进入 `dreamulator` 目录。以下命令可从源码构建本机版和不带示例世界的静态版。

## Build and run

Use Python 3.12, uv, Node.js 22.18 or newer and npm. Start in the extracted
`dreamulator` directory. Network access is needed for dependencies, including the
pinned Pyodide wheels. The two lockfiles specify the Python and web dependencies.

```sh
uv sync --locked
cd frontend
npm ci
npm run build
cd ..
uv run dreamulator serve
```

Open the local address printed by the server. Create a world there or run
`uv run dreamulator init myworld --template earthlike`. To build the standalone
browser application at the site root, run the following from the project root.

```sh
cd frontend
npm run build:static:local:frontend
npm run preview:static
```

The full Pages pipeline is in [.github/workflows/deploy-pages.yml](.github/workflows/deploy-pages.yml).
It uses the static environment for a subdirectory deployment. Example worlds and user
files are separate from application source. To include your own static examples,
prepare their inputs and computed outputs in `data/worlds` and run
`npm run build:static` under `frontend`. See [data credits](src/dreamulator/notices/DATA.txt)
for external datasets. Optional model weights are separate downloads.

## Distribution

The main program is GPL-3.0-only. Read [LICENSE](LICENSE),
[Project.txt](src/dreamulator/notices/Project.txt) and
[SOURCES.txt](src/dreamulator/notices/SOURCES.txt). The web build emits notices for
bundled dependencies, including the runtime source links, in `notices/THIRD-PARTY.txt`.
See [supplement sources](frontend/notices/ORIGINS.txt). Independently licensed
data, model files, fonts and the conlang package retain their terms.

Deploy the complete output directory together, including `notices/`. Keep matching
archives available to recipients for each version you continue to distribute.
The download uses the SHA-256 of the source ZIP, independent of the Git label.
The build reads the working copies of public tracked files. Review and add new
source files to Git before packaging. Outside Git, maintain the file list in
`SOURCE-MANIFEST.json` when adding or removing files. Rebuilding can change
timestamps, Git labels and toolchain output. The digest identifies the actual
download, not a promise of bit-identical compiled binaries.
