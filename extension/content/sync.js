// Sync rules shared by jam.js and the tests. No DOM, no network: pure decisions.
// `room` is the server's state message; `player` is player.js getState(); times are ms, positions seconds.
const JamSync={
  // Seek a guest (and re-anchor the room to the host) beyond this many seconds apart. Was 1.5: live tests found guests
  // settling 0.6-0.8 s ahead of the host after every track change (the room's clock starts before the host's audio does).
  DRIFT:0.5,
  END:3, // a track is "ending" in its last END seconds
  // Where the room's playhead is right now. `offset` = server clock minus this computer's clock.
  expected(room,now,offset){
    const p=room.position+(room.playing?(now+offset-room.at)/1000:0);
    return Math.max(0,room.track.duration?Math.min(room.track.duration,p):p);
  },
  // The server clock minus ours, from the fastest of the recent pings ({rtt, offset}): a slow ping's answer can be off
  // by up to half its round trip, which at DRIFT 0.5 would make guests seek away and back.
  clockOffset(pongs){
    return pongs.reduce((a,b)=>b.rtt<a.rtt?b:a).offset;
  },
  roomEnding(room,now,offset){
    return!!room.track.duration&&JamSync.expected(room,now,offset)>=room.track.duration-JamSync.END;
  },
  // What a guest's player must do to match the room: {load:url} or {seek?, play?}.
  guestPlan(room,player,now,offset){
    // Let SoundCloud finish its interruption before correcting, but a paused room still stops the sound.
    if(player?.waiting)return room.playing?{}:{play:false};
    if(!player||player.url!==room.track.url)return{load:room.track.url};
    const plan={},p=JamSync.expected(room,now,offset);
    // A stream of another length is not the room's song (an ad, a preview): seeking in it would skip it.
    const otherStream=room.track.duration>0&&player.duration>0&&Math.abs(player.duration-room.track.duration)>3;
    if(!otherStream&&Math.abs(player.position-p)>JamSync.DRIFT)plan.seek=p;
    if(room.playing!==player.playing)plan.play=room.playing;
    return plan;
  },
  // Host: the room clock drifted from the host's real player (buffering, a small seek): the corrected position, or null.
  hostCorrection(room,player,now,offset){
    if(!player||player.url!==room.track.url)return null;
    return Math.abs(player.position-JamSync.expected(room,now,offset))>JamSync.DRIFT?player.position:null;
  },
  // Did the track just play to its end? SoundCloud jumps back to 0:00 when a track ends, so judge from
  // where the player was the last time it was seen playing ({url, position, duration}) on this url, not from where it is now.
  justFinished(lastPlaying,url){
    return!!lastPlaying&&lastPlaying.url===url&&lastPlaying.duration>0&&lastPlaying.position>=lastPlaying.duration-JamSync.END;
  },
  // Host's player and the room disagree on the track. Who moved?
  //   'load'  the room moved on (queue): open the room's track
  //   'share' the host opened another track on SoundCloud: tell the room
  //   'wait'  our own change is still on its way to the server
  //   null    same track
  // justLoaded: the room's track was opened a few seconds ago. SoundCloud's autoplay can still replace it
  // about a second after a track ends, so a different track then is SoundCloud's pick, not the host's: reopen.
  hostTrackAction(room,player,reported,awaiting,justLoaded=false){
    if(!player||player.url===room.track.url)return null;
    if(awaiting)return'wait';
    return room.track.url!==reported||justLoaded?'load':'share';
  },
  // Guest: what a change seen on SoundCloud's own player means.
  //   'detach' the guest paused, seeked or picked another track: leave them alone until Resync
  //   'wait'   the track ended: wait for the host's next one (SoundCloud jumps to 0:00, often without 'ended')
  //   null     not the guest's doing
  // g: {ending, ownChange (our own command or a room track switch is in flight), justLoaded (room's track opened seconds ago), detached, waiting}
  guestChange(room,change,g){
    if(change.reason==='waiting'||change.reason==='playing')return null;
    if(change.state?.waiting&&['pause','ended','durationchange','track'].includes(change.reason))return null;
    // Following a late host pause or seek is not the player ending the track.
    if(g.ownChange&&change.reason!=='ended')return null;
    if(g.ending)return change.reason==='durationchange'?null:'wait';
    if(change.reason==='ended'||g.detached||g.waiting)return null;
    const otherTrack=!!change.state&&change.state.url!==room.track.url;
    // Right after opening the room's track, a switch is SoundCloud's autoplay: the tick reopens the room's.
    if(g.justLoaded&&otherTrack)return null;
    if(change.reason==='seeked'||(change.reason==='track'&&otherTrack))return'detach';
    return change.reason==='pause'&&room.playing?'detach':null;
  },
  // Guest tick: the player stopped mid-track while the room plays. Polling can see the guest's pause before the event.
  guestPaused(room,player,wasPlaying,g){
    return!!(wasPlaying&&player&&!player.waiting&&!player.playing&&room.playing&&!g.ownChange&&!g.ending&&player.url===room.track.url);
  },
};
if(typeof module==='object')module.exports=JamSync;
