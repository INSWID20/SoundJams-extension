# Releasing a new version

The same steps every time. Steps 1–5 are the release; steps 6–7 need the store account.

1. **Tests.** All must pass:
   - `node --test tests/sync.test.js`
   - `npm test --prefix server`
   - `node tests/e2e/stability.e2e.js`
   - with `server/` running locally: `JAM_SERVER=ws://localhost:3000 node tests/e2e/jam.e2e.js`
   - `node tests/e2e/redesign.e2e.js`
2. **Version.** Bump `"version"` in `extension/manifest.json`. The store refuses a version it has already seen.
3. **Commit locally and review publication.** Commit the reviewed changes in the private workspace, which has no remote. Never push its history or tags to the public repository. From Git Bash in the workspace, run `DRY_RUN=1 bash tools/publish-public.sh`. This private helper copies only release files into a separate clone of `https://github.com/INSWID20/SoundJams-extension`, checks the complete staged tree, and previews the diff. It preserves the public repository's own ignore file. New release files must be reviewed and staged locally first. Publish only after the owner explicitly says to push that specific change: rerun `bash tools/publish-public.sh`, review the diff, then type `push`. Public commits use `INSWID20 <INSWID20@users.noreply.github.com>`. If a release tag is needed, create it in the public clone against the published commit; never transfer private tags. The helper does not push tags.
4. **Package.** On Windows, from the repo folder (Windows' own `tar`, not `Compress-Archive`, which writes `\` into paths that the store and other systems can misread):
   ```powershell
   New-Item -ItemType Directory -Force dist | Out-Null
   tar.exe -a -c -f dist\soundjams-<version>.zip -C extension manifest.json background.js welcome.html content icons
   tar.exe -tf dist\soundjams-<version>.zip
   ```
   Replace `<version>` with the manifest version (currently `0.4.5`). Build from the same reviewed extension files that were published. The listing must show `manifest.json`, `background.js` and `welcome.html` at its top level, plus `content/` and `icons/`, without an enclosing `extension/` folder. Keep every ZIP in `dist/` (it's git-ignored): to undo a bad release, rebuild the last good extension with a higher manifest version number and upload that ZIP.
5. **Server first.** If the server changed, publish through the separate release clone as described above, then confirm the deployment service is connected to the public release repository. Check that Render deployed the expected public commit and that `https://soundcloud-jam-server.onrender.com/health` shows `ok` *before* uploading the extension. A health response alone does not confirm the deployed revision. The server must keep working with the version people already have.
6. **Upload.** Chrome Web Store developer dashboard → Jam → Package → Upload new package → the ZIP → Submit for review.
7. **Check live.** When it's approved, reload Jam on desktop A and laptop B, check the version in the panel footer, and run a short Jam: join, pause, skip, Hype.
