# Releasing a new version

The same steps every time. Steps 1–5 are the release; steps 6–7 need the store account.

1. **Tests.** All must pass:
   - `node --test tests/sync.test.js`
   - `npm test --prefix server`
   - `node tests/e2e/stability.e2e.js`
   - with `server/` running locally: `JAM_SERVER=ws://localhost:3000 node tests/e2e/jam.e2e.js`
   - `node tests/e2e/redesign.e2e.js`
2. **Version.** Bump `"version"` in `extension/manifest.json`. The store refuses a version it has already seen.
3. **Commit and tag.** Commit, then `git tag v<version>` (for example `v0.3.3`) and push both: `git push origin main --tags`. A tag marks exactly what was shipped.
4. **Package.** On Windows, from the repo folder (Windows' own `tar`, not `Compress-Archive`, which writes `\` into paths that the store and other systems can misread):
   ```powershell
   cd extension; tar.exe -a -c -f ..\dist\soundjams-<version>.zip manifest.json content icons; cd ..
   ```
   The ZIP must have `manifest.json` at its top level. Keep every ZIP in `dist/` (it's git-ignored): to undo a bad release, upload the last good ZIP again with a higher version number.
5. **Server first.** If the server changed, push to `main` and check that Render redeployed (`https://soundcloud-jam-server.onrender.com/health` shows `ok`) *before* uploading the extension. The server must keep working with the version people already have.
6. **Upload.** Chrome Web Store developer dashboard → Jam → Package → Upload new package → the ZIP → Submit for review.
7. **Check live.** When it's approved, reload Jam on desktop A and laptop B, check the version in the panel footer, and run a short Jam: join, pause, skip, Hype.
