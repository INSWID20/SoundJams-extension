# Privacy: SoundJams (unofficial)

This policy describes SoundJams and its room server. It is based on the code in this repository (`server/` and `extension/`).

Jam lets a group of friends listen to the same SoundCloud track at the same moment. It is an independent project, not made by or affiliated with SoundCloud.

## What the extension needs

- It runs only on `soundcloud.com` pages.
- It asks for no extra browser permissions: it can't read other sites, your history, bookmarks or downloads.
- **Your tabs.** When you press the toolbar button, SoundJams asks your open tabs which one shows a Jam panel, switches to it, or opens SoundCloud if there is none. When you join a Jam, it tells your other SoundCloud tabs, so a Jam you were in there ends. Only SoundCloud pages can answer; it can't see the addresses or titles of other tabs.
- It has no accounts, no cookies of its own, no ads and no tracking. The server counts how many Jams happen (see below), with nothing that identifies anyone.

## What is sent to the Jam server, and why

Only to the room server at `soundcloud-jam-server.onrender.com`.

**Before a Jam:** hovering over the Jam pill or opening the panel sends the server an empty request, at most once a minute, to wake it up. It contains no details about you or what you are playing, but like any request it shows the server's host your IP address. Opening an invite link connects you to that Jam so you can see what is playing; your name and photo are not sent until you join.

**The invite page.** An invite link opens a page on the Jam server, which asks your browser one thing: whether SoundJams is installed. The answer stays in your browser and only decides whether the song or the store button is shown. The chat key is the part of the link after the #, which browsers do not send to servers; the page's code passes it on to the SoundCloud address in your browser.

**While you are in a Jam:**

| Data | Why |
|---|---|
| The SoundCloud address, title, artist and length of the track the host is playing, and of tracks added to the queue | So everyone opens the same track |
| Whether the host is playing or paused, and the position in the track | To keep everyone in sync |
| Chat messages you send (up to 200 characters), with your Jam name and, when signed in, your photo's filename. Everyone who has joined the Jam sees them, from the moment they join (up to the last 50). Anyone with the invite link can join, so treat chat as visible to whoever gets the link. The server notes which song was on when each was sent, keeps them in memory, never writes them to logs, and drops them when the host deletes them, removes their sender or the room is deleted. A message keeps the name and photo it was sent with, even after you change them or leave. Messages are encrypted in your browser with a key carried in the invite link, so the room server stores only scrambled text (names and photos are not encrypted). The invite page comes from the same server and handles that key in your browser, so this relies on the page being the one published in this repository. The panel is closed to the page’s scripts, but this does not protect against SoundCloud itself: its page can see the address an invite is opened at and could record what you type. Don’t send passwords or private details | So friends can talk about the music |
| The display name you type, if any (up to 20 characters). It also stays on tracks you added and messages you sent until those or the room are gone | To show the room who is listening |
| The public SoundCloud avatar filename, or a default icon marker when signed in without a usable photo | To show your profile picture alongside your Jam name |
| A random room code and random access codes for the host and for listeners who have joined | To join the right room, let the host control it, and let people reconnect |

Anyone with the invite link can connect and receive the tracks, queue, names and avatar filenames. Starting a Jam or pressing **Join & listen** shares your SoundCloud photo automatically when signed in. Simply opening an invitation does not share your photo. Your picture may identify you even if you choose a different Jam name. Jam reads the account control on the page and does not request your credentials.

## What is kept, and for how long

- Rooms live only in the server's memory. Nothing is written to disk.
- **Usage counts.** When a Jam ends, the server writes one line to its log: how many people were in it at most and how many minutes it lasted, for example `stats jam_ended peak=3 minutes=42`. It never logs room codes, names, photos, tracks or IP addresses. These lines stay in the host's log (Render) for as long as Render keeps logs, and exist only to know whether people use Jam.
- **Your IP address, in memory only, to stop abuse.** The server counts how many connections and open Jams come from each address (at most 10 and 3), so one script can't fill the server. It also remembers which addresses sent a chat message in the last five seconds, to stop flooding; those are cleared at the next message or with the room. Otherwise the address is kept only while you are connected or your Jam is open. It is never written to the log or disk, and is never shown to anyone.
- The server keeps your photo's filename on the active connection and drops it on disconnect or when the extension reports sign-out. Chat messages you already sent keep it, as described above. The server does not download or store the photo.
- An empty room is deleted after 1 minute (10 minutes if a guest had joined). When the host presses **End Jam**, the room is deleted at once. A server restart deletes every room; if the host's tab is still open, it reopens the Jam by sending the server the current track, queue and settings again.
- The server is hosted on Render. Like any host, Render can see your IP address when you connect and may keep its own standard connection logs. See Render's privacy policy.

## What stays in your browser

- On soundcloud.com, until you clear the site's data: your display name so you don't retype it, which side the pill sits on, and that you have seen the welcome.
- For the current tab only (cleared when the tab closes): the room code, your access codes (including the host's), the chat key, whether you have been in sync, and whether the panel is open.
- SoundCloud's own page can read the values above.
- **The moving edge of the pill.** While you are in a Jam, the extension measures how loud the song's low, middle and high sounds are, inside your browser. The sound is not recorded, saved or sent anywhere. For songs whose sound can't be measured, it reads SoundCloud's own loudness drawing of the song, by asking soundcloud.com for the track's page and SoundCloud's file server (`sndcdn.com`) for the drawing.
- To show track titles and artwork, the extension asks SoundCloud's public oEmbed service (`soundcloud.com/oembed`) about tracks in the room. That request goes to SoundCloud, as any visit to soundcloud.com does.
- Each listener’s browser loads profile photos directly from SoundCloud’s image service (`i1.sndcdn.com`) without a referrer. Normal browser caching may apply.

For track changes without page navigation, SoundJams uses SoundCloud’s already-loaded player and track resolver. SoundCloud handles the resulting playback requests using the browser’s existing SoundCloud session.

## Contact

Questions or deletion requests: open an issue at https://github.com/INSWID20/SoundJams-extension/issues. Because rooms live only in memory and expire within minutes, there is normally nothing left to delete.

Last updated: December 27, 2026.
