# SoundJams (unofficial)

Listen to SoundCloud with friends, in sync, on the real soundcloud.com. One person hosts; everyone who opens the invite link hears the same moment of the same track. Friends can queue tracks and chat while they listen.

**Unofficial.** An independent open-source project, not made by, affiliated with or endorsed by SoundCloud. It plays music through SoundCloud's own player in each person's browser: nothing is downloaded or re-streamed.

## Install (Chrome or Edge)

Add [SoundJams from the Chrome Web Store](https://chromewebstore.google.com/detail/soundjams/kcbdobeeflkjamigkedmcimlkleebmij). It updates itself. In Edge, choose **Allow extensions from other stores** if asked.

<details><summary>Install from the source instead</summary>

1. On this page, press **Code → Download ZIP** and unzip it somewhere you'll keep it.
2. Open `chrome://extensions` (or `edge://extensions`) and turn on **Developer mode**.
3. Press **Load unpacked** and pick the `extension` folder inside the unzipped folder.

</details>

**Updating.** Open **Room options** during a Jam to check for `v0.4.15`. A ZIP install does not update itself. Download the ZIP again, replace the old folder's contents in place, then press reload ↻ on Jam in `chrome://extensions` and reload your SoundCloud tabs. For a Git install, run `git pull` and reload the same way. Tabs left open from before an update say "Jam was updated. Reload this page."

A step-by-step page for friends: [`docs/install/index.html`](docs/install/index.html).

## Use it

1. Open any track on soundcloud.com and press play.
2. Press **Start Jam** in the Jam pill (bottom right). The page address now ends in `#jam=…`: press **Invite** to copy the link for your friends.
3. Friends open the link. Without SoundJams they are offered the store first. On a first visit, finish SoundCloud’s consent choice before pressing **Join & listen**.

If SoundCloud interrupts playback, **Waiting for SoundCloud** means the room is still connected. SoundJams waits for playback to become ready, then shows **Getting back in sync…** while recovering. This message does not identify the interruption as an ad.

The host controls playback. **Host paused** means everyone is waiting for the host. If you pause or seek on your own as a guest, **Out of sync** appears. Press **Resync** to follow again.

Song changes keep your browsing page in place. SoundJams uses SoundCloud’s own playback controls; if it cannot start a track in place, it asks you to open that track yourself instead of moving your page.

When a queued track is selected, SoundJams briefly silences intervening playback while that track loads, so an unrelated autoplay pick does not play through the handoff. This can still leave a short loading gap.

While in a Jam, click **+ Jam** beside SoundCloud’s track actions on a track page or in search results. **Added** confirms the track is in the shared queue.

**Invite** copies a link to the Jam's invite page. Friends who have SoundJams from the store go straight to the song and press **Join & listen**. Everyone else gets a button to add it, and the Jam opens when they come back to the page. With a copy installed from source, press **Open Jam on SoundCloud** there.

**One Jam at a time.** Joining a friend's Jam ends the Jam you were hosting, for everyone in it, and leaves any other Jam you were listening to in this browser. Only opening an invite in another tab changes nothing.

Use the **SoundJams toolbar icon** to open the panel on SoundCloud or get to a SoundCloud tab. In **Room options**, the host can lock the Jam to new listeners. In **People**, open the actions beside a listener to make them host or remove them. Removing a listener replaces the invite link for everyone still in the room.

Drag the collapsed Jam pill to either side of the page and release to dock it in that bottom corner. The expanded panel follows the pill. You can also choose **Move to other side** in **Room options**.

When a queued song plays, Now Playing shows who added it.

The queue shows who added each track. The host can open **Room options** to pause guest additions or clear upcoming tracks. Open **People** to transfer hosting to a joined listener running v0.4.0 or later. Transferring keeps the same invite link and shared queue.

Open **People** to see who’s listening or edit your name. Choose **+ Add** beside **Up next** to paste a SoundCloud track link into the queue. Hover over a clipped queue title to read it in full. Press the song or artist name in the panel to open its page. In narrower windows the folded Jam is a small round button.

The **Chat** tab is for talking while you listen. The tab counts new messages. While the panel is folded, a new message shows above the pill and a pink ring stays on the pill's dot until you've seen it. The host can clear the chat from **Room options**. Press **Add timestamp** to put the song's current time in your message, or type a time such as 1:18 yourself. The host can press a time in the chat to take everyone there while that song is on.

**Profile pictures.** Starting or joining while signed in automatically shows your SoundCloud photo to the room, even when your Jam name is different. Signed-out listeners use initials. A signed-in listener with a missing or unavailable image gets a profile icon. Opening an invitation alone does not share your photo.

While **Reconnecting…** is visible, room controls are disabled. **Leave locally** exits this tab’s Jam without ending it for everyone. Guests leave with **Leave** on the Jam pill. Hosts see **End Jam** there; in smaller windows, open the panel first to see it. As the host, reconnect if necessary, confirm and wait for the server to acknowledge it.

Testing alone? Open the invite in a different browser profile: SoundCloud pauses your other tabs when one starts playing.

**In Sync Arrivals.** Since v0.3.6, an invite preview stays out of the listener list and peak count. Pressing Join adds you to the room. Once playback advances in sync, everyone gets a short notification. Paused rooms wait for playback to resume. A reconnect does not replay the greeting. Older guests still count when they open the link.

## How it works

- `extension/content/player.js` adapts SoundCloud's playback. It runs inside the page, because SoundCloud's audio element isn't in the page's document. When SoundCloud changes its site, this is the file to fix. It handles both the classic site and the redesign (`/n/…` pages and the redesigned track page that signed-in users get inside an embedded frame).
- `extension/content/track-actions.js` adds queue buttons on classic pages and accessible same-origin embedded pages; the panel also offers **Add this track to Jam** when browsing a track.
- `extension/content/sync.js` holds the sync rules: pure functions, unit-tested.
- `extension/content/jam.js` holds the room connection, the sync loop and the panel.
- `server/server.js` is a small WebSocket server (Node 22, one dependency: `ws`). Rooms live in memory and expire minutes after everyone leaves.

What the server sees and keeps is described in [`docs/PRIVACY.md`](docs/PRIVACY.md): no accounts, no tracking of its own, nothing stored on disk.

## Run your own server

The extension points at a shared free server (`SERVER` at the top of `extension/content/jam.js`). It sleeps when idle, so the first Jam can take up to a minute. To run your own:

- **Locally:** `cd server && npm install && npm start` (port 3000), then set `SERVER` to `ws://localhost:3000`. Chrome may ask whether soundcloud.com may reach your local network: allow it.
- **On Render** (free plan, `render.yaml` included): fork this repo, then in Render choose **New → Blueprint** and pick your fork. When `https://<name>.onrender.com/health` says `ok`, set `SERVER` to `wss://<name>.onrender.com` and reload the extension.

Any Node 22 host with WebSockets works. Run one instance: rooms are kept in memory.

## Automated merge checks

Run these commands from the project root with Node 22 or later. The browser checks use Edge on Windows. Set `EDGE` to your browser executable if installed elsewhere.

```powershell
npm ci --prefix server
npm ci --prefix tests/e2e
node --test tests/sync.test.js
npm test --prefix server
node tests/e2e/stability.e2e.js
```

The local stability suite uses a simulated player. It checks room and playback behavior, keyboard focus and both motion preferences without streaming music.

### Additional automated checks on SoundCloud

For the automated host and guest check, start the local server with `npm start --prefix server`. In a second PowerShell window at the project root, run the following commands. Two visible Edge profiles open real SoundCloud pages.

```powershell
$env:JAM_SERVER = 'ws://localhost:3000'
node tests/e2e/jam.e2e.js
```

Stop the server before running these separate checks. They use local ports 3000 and 3001.

- `node tests/e2e/redesign.e2e.js` checks SoundCloud's redesigned player.
- `node tests/e2e/restart.e2e.js` checks recovery after a room server restart.
- `node tests/e2e/waking.e2e.js` checks the message shown while a server wakes up.

## Contributing

Bug reports and pull requests are welcome. If something breaks after a SoundCloud update, an issue that says which page and whether you were signed in helps most.

## License

[MIT](LICENSE).
