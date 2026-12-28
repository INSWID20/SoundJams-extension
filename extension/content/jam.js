// Jam panel and room sync. Isolated-world content script: talks to the room server over a WebSocket
// and to player.js (in the page) over window CustomEvents. The sync decisions live in sync.js (JamSync).
(()=>{
// The room server. For local testing use 'ws://localhost:3000' (and run server/ with npm start).
const SERVER='wss://soundcloud-jam-server.onrender.com';
const HEALTH=new URL('/health',SERVER.replace(/^ws/,'http')).href;

// ---------- bridge to player.js ----------
let callId=0;const pending=new Map();
addEventListener('jam:reply',e=>{
  let m;try{m=JSON.parse(e.detail);}catch{return;}
  const done=pending.get(m?.id);if(done){pending.delete(m.id);done(m.result);}
});
function player(fn,...args){
  return new Promise(resolve=>{
    const origin=room,id='jam'+(++callId);pending.set(id,result=>{
      if(fn==='getState'&&origin===room)observePlayback(result);
      if(fn==='loadTrack'&&playbackLoading===id){playbackLoading=null;if(playbackNotice==='waiting')setPlaybackNotice(result===true?'recovering':null);}
      resolve(result);
    });
    if(fn==='loadTrack'){
      playbackLoading=id;
      setTimeout(()=>{if(playbackLoading===id&&pending.has(id)&&online())setPlaybackNotice('waiting');},2000);
    }
    dispatchEvent(new CustomEvent('jam:cmd',{detail:JSON.stringify({id,fn,args})}));
    // loadTrack may wait up to a minute for the visitor to close SoundCloud's sign-in popup.
    const owner=currentTick;
    setTimeout(()=>{
      const done=pending.get(id);if(!done)return;pending.delete(id);
      if(fn==='loadTrack'&&currentTick===owner)player('cancelLoad');
      done(null);
    },fn==='loadTrack'?90000:12000);
  });
}

// ---------- room ----------
let socket=null,active=false,room=null,host=false,state=null,offset=0,lastPong=0,lastPing=0,connectSince=0,pongs=[];
let entered=false; // the server accepted this connection into the room (welcome)
let ready=false,ending=false,endTimer,reconnectSince=null,reconnectNotice; // wait for fresh room state
let resumeToken=null;
let restoreToken=null,restoring=null,goneSince=null; // the server restarted: the host's tab reopens the room, guests wait for it
let supportsRoomAccess=false,joining=false;
let retryDelay=1500; // doubles up to 30 s while the server stays unreachable or refuses us
const online=()=>ready&&socket?.readyState===1;
let joined=false,detached=false,waitingForHost=false,selfUntil=0,wasPlaying=false;
let currentTick=null,replay=false;
let lastPlaying=null; // the player's state the last time it was seen playing
let stuck=null; // host: the room's track would not start here; the host starts it with SoundCloud's play
let loadFailed=false; // guest: detached because the host's track would not open, not by the guest's choice
let outdated=false; // the extension was updated or removed: this tab still runs the old copy
let renaming=false; // the name field is open again after a name was saved
let signinBox=false; // SoundCloud's sign-in box is blocking playback (and page scrolling) until it is closed
let playbackNotice=null,playbackSample=null,playbackLoading=null;
function setPlaybackNotice(value){if(playbackNotice===value)return;playbackNotice=value;playbackSample=null;render();}
function observePlayback(p){
  if(!state||!joined||!online()||ending||detached||waitingForHost||!state.playing)return setPlaybackNotice(null);
  if(p?.waiting)return setPlaybackNotice('waiting');
  if(!playbackNotice||playbackLoading)return;
  if(playbackNotice==='waiting')setPlaybackNotice('recovering');
  const aligned=p?.playing&&p.url===state.track.url&&(host||Math.abs(p.position-JamSync.expected(state,now(),offset))<=JamSync.DRIFT);
  if(aligned&&playbackSample!==null&&p.position>playbackSample)return setPlaybackNotice(null);
  playbackSample=aligned?p.position:null;
}
let loadedUntil=0; // SoundCloud's autoplay may still override a track opened before then
let reported=null,awaiting=null,awaitingUntil=0;
const now=()=>Date.now();
const roomFromHash=()=>/(?:^#|&)jam=([\w-]{8,64})/.exec(location.hash)?.[1]||null;
const send=m=>{if(socket?.readyState===1&&(m.type==='ping'||m.type==='enter'||ready&&!ending))socket.send(JSON.stringify(m));};
const expect=(url)=>{awaiting=url;awaitingUntil=now()+3000;};
function next(track,index){
  if(!online()||ending||!state.queue.some(t=>t.id===track.id))return;
  expect('next');
  player('holdTrack',track.url,true,5000); // a rejected/stale next must not leave this tab muted
  send({type:'next',id:track.id,index}); // index only for pre-0.2.6 servers
}
const myName=()=>localStorage.getItem('jam-name')||'';

// Chat is end-to-end encrypted (AES-GCM). The key travels only in the invite link's #fragment, so the room server
// never has it. It does not protect against SoundCloud's own page, which can see the address the link is opened at.
let keyText=null,chatKey=null;
const opened_=new Map(); // ciphertext -> readable text, or null
const b64=bytes=>btoa(String.fromCharCode(...bytes)).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
const unb64=text=>Uint8Array.from(atob(text.replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0));
// One line, at most 200 characters, no control or text-direction characters. Runs on both ends: a sender can be anyone.
const cleanText=v=>Array.from(v.slice(0,2000).replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200b\u200c\u200e\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g,'').replace(/(\p{M}{2})\p{M}+/gu,'$1').trim()).slice(0,200).join('');
function useKey(text){
  if(text===keyText)return;
  keyText=text;opened_.clear();
  chatKey=text?crypto.subtle.importKey('raw',unb64(text),'AES-GCM',false,['encrypt','decrypt']).catch(()=>null):null;
}
async function seal(text){
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const sealed=await crypto.subtle.encrypt({name:'AES-GCM',iv},await chatKey,new TextEncoder().encode(text));
  return b64(new Uint8Array([...iv,...new Uint8Array(sealed)]));
}
async function unseal(data){
  try{
    const bytes=unb64(data);
    return cleanText(new TextDecoder().decode(await crypto.subtle.decrypt({name:'AES-GCM',iv:bytes.slice(0,12)},await chatKey,bytes.slice(12))));
  }catch{return null;}
}

// Guests connect for the invitation preview before joining. Only share after Join.
let lastAvatar=null,checkingAvatar=null;
async function refreshAvatar(){
  if(!joined||!online()||ending||checkingAvatar===socket)return;
  const origin=checkingAvatar=socket;
  const avatar=await player('getAvatar');
  if(checkingAvatar===origin)checkingAvatar=null;
  if(origin!==socket||!joined||!online()||ending||avatar===lastAvatar)return;
  lastAvatar=avatar;send({type:'avatar',avatar});
}
setInterval(refreshAvatar,3000);
addEventListener('focus',refreshAvatar);

function connect(){
  lastAvatar=null;
  const old=socket;socket=null;old?.close(); // never two room connections at once (Start Jam while already in one)
  const s=new WebSocket(SERVER);socket=s;entered=false;lastPong=lastPing=0;pongs=[];
  s.onopen=async()=>{
    if(socket!==s)return;
    send({type:'ping',sent:now()}); // answered before the room's state, so the first state already has a clock
    for(let i=1;i<3;i++)setTimeout(()=>send({type:'ping',sent:now()}),i*300);
    if(room){
      const key=sessionStorage.getItem('jam-key-'+room);
      const resume=resumeToken||sessionStorage.getItem('jam-resume-'+room);
      return send({type:'enter',room,key,resume,roomAccess:true,synced:sessionStorage.getItem('jam-synced')===room,
        canHost:true,preview:!joined&&!resume,name:joined||key||resume?myName():''});
    }
    const p=await player('getState');
    if(socket!==s)return;
    if(!p){toast('Play a track first, then start a Jam.');return leave();}
    if(p.waiting){toast('Wait for SoundCloud to finish loading or its interruption, then start the Jam.');return leave();}
    send({type:'enter',track:p,playing:p.playing,position:p.position,name:myName(),canHost:true,roomAccess:true});
  };
  s.onmessage=e=>{if(socket!==s)return;let m;try{m=JSON.parse(e.data);}catch{return;}onMessage(m);};
  s.onclose=e=>{
    if(socket!==s)return;
    if(e?.code===4001)return onMessage({type:'replaced'});
    if(e?.code===4002)return onMessage({type:'removed'});
    reconnect();
  };
}
function reconnect(){
  const s=socket;socket=null;s?.close();
  clearTimeout(endTimer);endArmed=0;ready=ending=false;
  joining=false;
  if(state&&reconnectSince===null){
    reconnectSince=now();
    reconnectNotice=setTimeout(render,2000);
  }
  if(state)resetPlayback();
  render();
  if(active){
    setTimeout(()=>{if(active&&!socket)connect();},retryDelay);
    retryDelay=Math.min(30000,retryDelay*2);
  }
}
// The room vanished while we were in it. True: it is being brought back, don't leave.
function reopen(code){
  if(host){
    // After 5 min away it more likely expired: don't revive last night's Jam.
    if(code!=='gone'||!restoreToken||restoring===socket||now()-reconnectSince>300000)return false;
    restoring=socket;
    send({type:'enter',room,restore:restoreToken,track:state.track,queue:state.queue,playing:state.playing,
      position:JamSync.expected(state,now(),offset),guestQueueOpen:state.guestQueueOpen,locked:state.locked,
      name:myName(),canHost:true,roomAccess:true});
    return true;
  }
  if(code!=='gone'&&(code!=='locked'||goneSince===null))return false;
  goneSince??=now();
  if(now()-goneSince>60000)return false;
  retryDelay=3000;reconnect();
  return true;
}
function onMessage(m){
  if(m.type==='added')return pendingAdds.get(m.url)?.('Added');
  if(m.type==='full')return pendingAdds.get(m.url)?.('Queue full');
  if(m.type==='pong'){lastPong=now();pongs=[...pongs.slice(-4),{rtt:lastPong-m.sent,offset:m.at-(m.sent+lastPong)/2}];offset=JamSync.clockOffset(pongs);return;}
  if(m.type==='error'&&!entered&&state&&joined&&reopen(m.code))return;
  // Refused before welcome (e.g. the room is gone for good): leave instead of showing a frozen room.
  if(m.type==='error'){if(!entered||m.code==='locked')leave();if(m.code==='slow'&&unsent)return putBack();toast(m.message);return;}
  if(m.type==='ended'){leave();toast('The host ended the Jam.');return;}
  if(m.type==='removed'){leave();toast('The host removed you from this Jam or refreshed the invite.');return;}
  if(m.type==='replaced'){leave();toast('This Jam is open in another tab.');return;}
  if(m.type==='role'){
    host=m.host;restoreToken=m.restore||null;
    if(host)sessionStorage.setItem('jam-key-'+room,m.key);
    else sessionStorage.removeItem('jam-key-'+room);
    if(m.resume){
      resumeToken=m.resume;sessionStorage.setItem('jam-resume-'+room,m.resume);
    }
    clearTimeout(endTimer);
    endArmed=0;ending=false;
    resetPlayback();
    detached=loadFailed=false;
    takingHost=host;
    toast(host?'You’re hosting the Jam now.':m.name+' is hosting the Jam now.');
    return;
  }
  if(m.type==='welcome'){
    const previous=room;
    me=m.me||null;
    entered=true;room=m.room;host=m.host;restoreToken=m.restore||null;if(host)joined=true;
    supportsRoomAccess=m.roomAccess===true;
    if(m.resume){
      resumeToken=m.resume;joined=true;sessionStorage.setItem('jam-resume-'+room,m.resume);
    }
    if(joining)leaveOtherJams();
    joining=false;
    if(previous&&previous!==room){
      sessionStorage.removeItem('jam-key-'+previous);
      sessionStorage.removeItem('jam-resume-'+previous);
      if(sessionStorage.getItem('jam-synced')===previous)sessionStorage.setItem('jam-synced',room);
      toast('Invite refreshed: old links no longer work. Press Invite to copy the new one'+(state?': '+inviteLink():'.'));
    }
    if(m.key)sessionStorage.setItem('jam-key-'+room,m.key);
    else sessionStorage.removeItem('jam-key-'+room);
    sessionStorage.setItem('jam-room',room);
    // A host makes the key; a refreshed invite keeps it under the new room code.
    useKey(sessionStorage.getItem('jam-chatkey-'+room)||keyText||(host?b64(crypto.getRandomValues(new Uint8Array(16))):null));
    if(previous&&previous!==room)sessionStorage.removeItem('jam-chatkey-'+previous);
    if(keyText)sessionStorage.setItem('jam-chatkey-'+room,keyText);
    if(roomFromHash()!==room)history.replaceState(history.state,'',location.pathname+location.search+'#jam='+room);
    render();return;
  }
  if(m.type==='state'){
    const prev=state,first=!ready;state=m;ready=true;
    retryDelay=1500; // reset here, not on open: a refused connection opens and then closes
    reconnectSince=goneSince=null;clearTimeout(reconnectNotice);
    if(first&&restoring===socket&&m.locked)toast('The server restarted. Unlock the Jam to let your friends back in.');
    if(first&&unsent&&!m.chat?.some(line=>line.text===unsent.sealed))putBack(); // lost with the old connection
    if(first)refreshAvatar();
    if(prev&&prev.track.id!==m.track.id){
      resetPlayback(true);
      replay=host&&prev.track.url===m.track.url;
      if(loadFailed){loadFailed=detached=false;} // a new track gets a fresh try
      // The room moved to another track: until the guest's tick has opened it, SoundCloud's own events
      // (its autoplay pick, the jump to 0:00) are not the guest choosing to leave.
      if(!host&&!detached)selfUntil=Math.max(selfUntil,now()+3000);
    }
    if(waitingForHost&&(!roomEnding()||(!prev?.playing&&m.playing)))waitingForHost=false;
    render();tick();
  }
  if(m.type==='arrival'&&joined){
    if(m.self)sessionStorage.setItem('jam-synced',room);
    showArrival(m);
  }
}
// The free server sleeps when idle and takes up to a minute to wake: say so after a few seconds.
function begin(){connectSince=now();setTimeout(render,4100);connect();render();}
function start(){active=true;room=null;useKey(null);begin();}
function enterRoom(id){
  active=true;room=id;
  // Take the chat key out of the address bar once read.
  const key=/[#&]k=([\w-]{22})(?:&|$)/.exec(location.hash)?.[1];
  if(key){sessionStorage.setItem('jam-chatkey-'+id,key);history.replaceState(history.state,'',location.pathname+location.search+'#jam='+id);}
  useKey(sessionStorage.getItem('jam-chatkey-'+id));
  begin();
}
// One Jam at a time: joining a friend's Jam ends the one this person hosts, and leaves any other they listen to.
// background.js passes the news to this person's other tabs.
function joinedElsewhere(joinedRoom){
  if(!joined||!room||joinedRoom===room)return; // the same room: trying your own invite
  const wasHost=host,mine=room,key=sessionStorage.getItem('jam-key-'+room);
  player('pause');leave();
  if(wasHost&&key){sessionStorage.setItem('jam-key-'+mine,key);endRoom(mine);}
  toast(wasHost?'Your Jam ended because you joined another one.':'You left this Jam because you joined another one.');
}
function leaveOtherJams(){
  chrome.runtime?.sendMessage?.({type:'joined',room})?.catch(()=>{});
  // This tab hosted a Jam before the invite was opened in it: its host key is still here.
  for(const name of Object.keys(sessionStorage))if(name.startsWith('jam-key-')&&name!=='jam-key-'+room)endRoom(name.slice(8));
}
// Ends a Jam this tab no longer shows. The host key goes only once the server says it is over; if the server can't be
// reached, the Jam is paused without its host and expires there by itself.
function endRoom(id){
  const old=new WebSocket(SERVER),key=sessionStorage.getItem('jam-key-'+id);
  old.onopen=()=>old.send(JSON.stringify({type:'enter',room:id,key,canHost:true,roomAccess:true}));
  old.onmessage=e=>{
    let m;try{m=JSON.parse(e.data);}catch{return;}
    if(m.type==='welcome'&&m.host)return old.send(JSON.stringify({type:'end'}));
    if(m.type==='ended'||m.type==='error'&&m.code==='gone'||m.type==='welcome')sessionStorage.removeItem('jam-key-'+id);
    if(['ended','error','welcome'].includes(m.type))old.close();
  };
}
function leave(){
  heard=null;seen=0;tab='music';renderedChat='';$('messages').replaceChildren();$('chatText').value='';unsent=null;failed=[];
  active=false;const s=socket;socket=null;s?.close();
  ready=ending=false;lastAvatar=null;clearTimeout(endTimer);
  reconnectSince=null;clearTimeout(reconnectNotice);retryDelay=1500;resumeToken=restoreToken=restoring=goneSince=null;supportsRoomAccess=joining=false;
  $('faces').replaceChildren();renderedFaces=null;
  if(room){sessionStorage.removeItem('jam-room');sessionStorage.removeItem('jam-key-'+room);sessionStorage.removeItem('jam-resume-'+room);sessionStorage.removeItem('jam-synced');sessionStorage.removeItem('jam-chatkey-'+room);}
  useKey(null);
  clearTimeout(arrivalTimer);$('arrival').textContent='';
  room=state=null;host=joined=detached=loadFailed=false;
  takingHost=false;
  endArmed=0;
  resetPlayback();
  $('url').value='';
  if(roomFromHash())history.replaceState(history.state,'',location.pathname+location.search);
  render();
}

// ---------- keeping the player and the room together ----------
let takingHost=false;
function resetPlayback(keepTransition=false){
  playbackNotice=playbackSample=playbackLoading=null;
  syncSample=null;
  // Invalidate pending bridge replies before stopping navigation in the page.
  currentTick=reported=awaiting=stuck=lastPlaying=null;
  wasPlaying=waitingForHost=replay=signinBox=false;
  loadedUntil=selfUntil=0;
  player('cancelLoad',keepTransition);
}
async function tick(){
  if(!state||!joined||currentTick||!online()||ending)return;
  const valid=()=>currentTick===valid;
  currentTick=valid;
  try{
    if(host&&takingHost){
      await guestTick(valid);
      if(valid()){
        takingHost=false;
        if(loadFailed)stuck=state.track.url;
      }
    }else await(host?hostTick(valid):guestTick(valid));
  }finally{if(valid())currentTick=null;}
}
async function hostTick(valid){
  const p=await player('getState');if(!p||!valid()||p.waiting)return;
  if(replay&&p.url===state.track.url){
    // A second queue entry with the same URL still starts at the beginning.
    if(!await player('seek',0)||!valid())return;
    replay=false;reported=p.url;loadedUntil=now()+6000;
    await player('play');return;
  }
  // Until the host starts the room's track (or plays something else), don't let the old track take the room back.
  if(stuck){if(p.url===state.track.url||p.playing)stuck=null;else return;}
  if(p.playing)lastPlaying=p;
  // The track just ended and SoundCloud jumped back to 0:00: that is not a pause to share. The 'ended' handler moves the room on.
  else if(p.url===state.track.url&&p.position<1&&JamSync.justFinished(lastPlaying,p.url))return;
  if(awaiting&&now()>awaitingUntil)awaiting=null;
  const action=JamSync.hostTrackAction(state,p,reported,awaiting,now()<loadedUntil);
  if(action==='wait')return;
  if(action==='load'){
    const ok=await player('loadTrack',state.track.url);
    if(!valid())return;
    replay=false;
    reported=state.track.url;loadedUntil=now()+6000;
    if(ok!==true){
      // Before: the old track kept playing here, got shared after 6 s and pulled every guest back. Pause both instead.
      stuck=state.track.url;await player('pause');if(!valid())return;
      send({type:'play',value:false,position:0});
      toast('Couldn’t start '+state.track.title+(typeof ok==='string'?' ('+ok+')':'')+'. Press play on its SoundCloud page and everyone follows.');render();
    }
    return;
  }
  // SoundCloud moved on by itself at the end of the room's track (it may not fire 'ended'): the shared queue goes first.
  if(action==='share'&&state.queue.length&&trackEnding())return next(state.queue[0],0);
  if(action==='share'){reported=p.url;expect(p.url);send({type:'track',...p});return;}
  reported=p.url;
  if(p.playing!==state.playing)return send({type:'play',value:p.playing,position:p.position});
  if(p.duration&&Math.abs(p.duration-state.track.duration)>0.5)return send({type:'track',...p});
  const fix=JamSync.hostCorrection(state,p,now(),offset);
  if(fix!==null)send({type:'seek',value:fix});
}
// A player can report playing while buffering. Require two aligned samples
// with advancing audio before announcing a guest, once per room in this tab.
let syncSample=null,syncSentAt=0;
function checkArrival(p,plan){
  if(host)return;
  if(sessionStorage.getItem('jam-synced')===room)return;
  const previous=syncSample;syncSample=null;
  if(!online()||!state.hostOnline||!state.playing||!p?.playing||signinBox||
     plan.load||plan.seek!==undefined||plan.play!==undefined)return;
  syncSample=p.position;
  if(previous!==null&&p.position>previous&&now()-syncSentAt>3000){
    syncSentAt=now();
    send({type:'synced',track:state.track.id});
  }
}
async function guestTick(valid){
  if(detached)return;
  for(let i=0;i<2;i++){ // a second pass lines up position and play state right after opening a track
    const p=await player('getState');if(!valid())return;
    if(p?.waiting&&state.playing)return;
    if(waitingForHost&&!roomEnding()){waitingForHost=false;render();}
    // The guest paused with SoundCloud's button; polling can notice before the pause event arrives.
    if(p?.playing)lastPlaying=p;
    const userPaused=JamSync.guestPaused(state,p,wasPlaying,guestNow());
    wasPlaying=!!p?.playing;
    if(userPaused)return detach();
    if(waitingForHost){if(p?.playing){selfUntil=now()+1500;await player('pause');}return;}
    const plan=JamSync.guestPlan(state,p,now(),offset);
    checkArrival(p,plan);
    if(plan.load){
      selfUntil=Infinity;const ok=await player('loadTrack',plan.load);
      if(!valid())return;
      selfUntil=now()+1500;loadedUntil=now()+6000;wasPlaying=false;
      if(ok!==true){toast('Could not open the host’s track'+(typeof ok==='string'?': '+ok:'')+'.');detached=loadFailed=true;render();return;}
      continue;
    }
    if(plan.seek===undefined&&plan.play===undefined)return;
    selfUntil=now()+1500;
    if(plan.seek!==undefined)await player('seek',plan.seek);
    if(!valid())return;
    if(plan.play===true)await player('play');else if(plan.play===false)await player('pause');
    return;
  }
}
// Changes made with SoundCloud's own buttons.
addEventListener('jam:change',e=>{
  let m;try{m=JSON.parse(e.detail);}catch{return;}
  if(m.reason==='signin'){signinBox=true;return render();}
  if(m.reason==='signin-closed'||m.reason==='play'&&signinBox){signinBox=false;render();if(m.reason==='signin-closed')return;}
  // A pause while reconnecting is still the guest's (or SoundCloud's other-device pause): don't undo it on reconnect.
  if(!state||!joined||ending||!online()&&m.reason!=='pause')return;
  if(m.reason==='otherdevice')toast('SoundCloud paused this tab: your account started playing on another device. One account plays on one device at a time.');
  if(host){
    if(takingHost||m.state?.waiting)return;
    // SoundCloud also fires 'ended' while switching tracks, so only trust it near the room's end.
    // Block SoundCloud's autoplay when the shared queue has a next track.
    if(m.reason==='ended'&&trackEnding()&&state.queue.length)next(state.queue[0],0);
    tick();return;
  }
  const ask=JamSync.guestChange(state,m,guestNow());
  if(ask==='wait'){waitingForHost=true;render();}
  else if(ask==='detach')detach();
});
function trackEnding(){return roomEnding()||JamSync.justFinished(lastPlaying,state.track.url);}
function roomEnding(){return JamSync.roomEnding(state,now(),offset);}
function guestNow(){return{ending:trackEnding(),ownChange:now()<selfUntil,justLoaded:now()<loadedUntil,detached,waiting:waitingForHost};}
function detach(){syncSample=null;playbackNotice=playbackSample=null;detached=true;player('cancelLoad');render();}
function resync(){detached=waitingForHost=wasPlaying=loadFailed=false;render();tick();}

// ---------- panel ----------
// A quiet dark panel over SoundCloud's dark page; the pill's edge is the one moving part. The pill below it always shows
// the one next action (Start, Join, Resync) and, in a Jam, the way out; the panel above it opens for the track and queue.
const rootEl=document.createElement('div');rootEl.id='jam-extension-root';
const shadow=rootEl.attachShadow({mode:'closed'}) // the page's scripts can't read the panel, chat included;
const icon=d=>`<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const ICON={
  send:icon('<path d="M8 13V3.5M3.8 7.5L8 3.3l4.2 4.2"/>'),
  person:icon('<circle cx="8" cy="5" r="2.7"/><path d="M2.5 14c0-5.5 11-5.5 11 0"/>'),
  more:icon('<path d="M3 8h.01M8 8h.01M13 8h.01" stroke-width="2.5"/>'),
  fold:icon('<path d="M4 6l4 4 4-4"/>'),
  link:icon('<path d="M6.5 9.5l3-3"/><path d="M7.5 4.5l1-1a2.8 2.8 0 014 4l-1 1"/><path d="M8.5 11.5l-1 1a2.8 2.8 0 01-4-4l1-1"/>'),
  check:icon('<path d="M3.5 8.5l3 3 6-7"/>'),
  play:'<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M5 3.5v9l7.5-4.5z" fill="currentColor"/></svg>',
  remove:icon('<path d="M5 5l6 6M11 5l-6 6"/>'),
  clock:icon('<circle cx="8" cy="8" r="5.6"/><path d="M8 4.9V8l2.2 1.4"/>'),
  note:icon('<path d="M6 12V4l6-1.5v8"/><circle cx="4.5" cy="12" r="1.5"/><circle cx="10.5" cy="10.5" r="1.5"/>'),
};
shadow.innerHTML=`<style>
:host{all:initial}
*{box-sizing:border-box}
[hidden]{display:none!important}
/* 340px where the side margin has room; narrower (down to 260px) where it would cover SoundCloud's 1240px column. */
.dock{--inset:clamp(20px,4vw,26px);position:fixed;right:var(--inset);bottom:76px;width:min(clamp(260px,calc((100% - 1240px) / 2 - var(--inset) - 6px),340px),calc(100vw - 2 * var(--inset)));max-height:calc(100dvh - 90px);z-index:2147483000;display:flex;flex-direction:column;align-items:stretch;gap:10px;
  font:13px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI Variable Text","Segoe UI",system-ui,sans-serif;color:#F2F2F7;color-scheme:dark;
  --bg:#1C1C1E;--raise:#2C2C2E;--line:rgba(255,255,255,.08);--text:#F2F2F7;--dim:#C2B9C7;--faint:#AAA1B0;--live:#F2304B;--warn:#FFD60A;--rim:rgb(255,196,228)}
::selection{background:rgba(242,48,75,.35)}
p,h4,ol{margin:0;padding:0}
button,input{font:inherit;color:inherit}
button{cursor:pointer;border:0;background:none;padding:0;display:inline-flex;align-items:center;justify-content:center;gap:6px}
button:disabled{cursor:default;opacity:.48}
button:focus-visible,input:focus-visible{outline:2px solid var(--live);outline-offset:2px}
.primary{height:32px;padding:0 14px;border-radius:16px;background:var(--text);color:#111;font-weight:600;transition:transform .15s,background .15s}
.primary:hover{background:#fff}.primary:active{transform:scale(.97)}
.ghost{height:32px;padding:0 10px;border-radius:16px;color:var(--dim);font-weight:500;transition:background .15s,color .15s}
.ghost:hover{background:var(--raise);color:var(--text)}
.icon{flex:none;width:28px;height:28px;border-radius:14px;color:var(--dim);transition:background .15s,color .15s,transform .25s}
.icon:hover{background:var(--raise);color:var(--text)}
#copy{padding:0 12px 0 10px;margin-right:2px;background:#56344c;color:#ffe2f0;font-weight:600}#copy:hover:enabled{background:#6b4260;color:#fff}

.dock.left{left:var(--inset);right:auto}
.dock:not(.expanded) .open{touch-action:none;cursor:grab}
.dock.dragging .open{cursor:grabbing}
.panel{position:relative;isolation:isolate;container-type:inline-size;width:100%;min-height:0;display:flex;flex-direction:column;background:#201c24;border:1px solid var(--line);border-radius:20px;
  box-shadow:0 18px 48px rgba(0,0,0,.55),0 2px 8px rgba(0,0,0,.35);overflow:hidden;transform-origin:100% 100%;animation:open .22s cubic-bezier(.2,.8,.2,1)}
@keyframes open{from{opacity:0;transform:translateY(6px) scale(.98)}}
.glow{position:absolute;inset:0 0 auto;height:190px;pointer-events:none;z-index:-1;overflow:hidden;
  background:radial-gradient(ellipse at 88% 12%,#4d364d,transparent 76%);mask-image:linear-gradient(#000 15%,transparent)}
.glow img{width:100%;height:100%;object-fit:cover;filter:blur(25px) saturate(145%) brightness(.33);opacity:.65;transform:scale(1.3)}
header{display:flex;justify-content:flex-end;align-items:center;gap:4px;padding:10px 10px 6px 8px;min-height:48px}
header .msg{flex:1;overflow-wrap:anywhere;color:var(--text);font-weight:500}
#peopleToggle{margin-right:auto}
/* Narrow panel: the faces stand for People, so Invite, options and fold always fit. */
@container(max-width:330px){#peopleToggle{font-size:0;gap:0}#queue li button:not(.icon){width:30px;padding:0}#queue li button span{display:none}#faces span:nth-child(4){display:none}}
.body{padding:12px 16px 15px;display:grid;grid-template-columns:minmax(0,1fr);gap:12px;overflow:hidden auto;scrollbar-width:thin;scrollbar-color:#3A3A3C transparent}
.msg{color:var(--dim);font-size:12.5px}
.dot{width:8px;height:8px;border-radius:50%;background:#636366;flex:none;position:relative}
.dock.live .dot{background:var(--live)}
.dock.warn .dot{background:var(--warn)}

.room{display:grid;grid-template-columns:minmax(0,1fr);gap:12px}
.now{display:flex;align-items:center;gap:12px;min-width:0}
.art{width:56px;height:56px;border-radius:9px;background:#3a2c3f;flex:none;display:grid;place-items:center;color:#d9bfd2;overflow:hidden;box-shadow:inset 0 0 0 1px var(--line)}
.art img{width:100%;height:100%;object-fit:cover;display:block}
.meta{min-width:0}.meta p{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.meta .title{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;white-space:normal;overflow-wrap:anywhere}
.title{font-weight:650;font-size:16px;line-height:1.25;letter-spacing:-.015em}.artist{margin-top:2px;color:#d8d0dc;font-size:13px}
.meta a{color:inherit;text-decoration:none}.meta a[href]:hover{text-decoration:underline}.meta a:focus-visible{outline:2px solid var(--live);outline-offset:-2px}

.rail{height:4px;border-radius:2px;background:#3A3A3C;overflow:hidden}
.fill{height:100%;width:0;background:var(--text);border-radius:2px}
#music{display:grid;grid-template-columns:minmax(0,1fr);gap:12px}
.tabs{display:flex;gap:18px;border-bottom:1px solid var(--line)}
.tabs button{height:32px;margin-bottom:-1px;border-bottom:2px solid transparent;color:var(--dim);font-size:13px;font-weight:600}
.tabs button:hover{color:var(--text)}
.tabs button[aria-pressed=true]{color:var(--text);border-bottom-color:var(--live)}
#unread{min-width:17px;height:17px;padding:0 5px;border-radius:9px;background:#56344c;color:#ffe2f0;font-size:11px;font-weight:650;font-style:normal;line-height:17px;text-align:center;font-variant-numeric:tabular-nums}
/* Folded: a still pink ring round the dot until the new messages are seen. */
.dock.unread:not(.expanded) .dot{box-shadow:0 0 0 1.5px #241d29,0 0 0 2.75px #ffc4e4}
#messages{display:flex;flex-direction:column;gap:2px;height:238px;max-height:36dvh;margin:0 -4px 0 0;padding-right:4px}
#messages li{flex:none;align-items:flex-end;gap:8px;min-height:0;padding:0}
#messages li:first-child{margin-top:auto}
#messages li.first:not(:first-child){margin-top:10px}
#messages .listener-avatar{width:26px;height:26px;font-size:11px}
#messages li:not(.last) .listener-avatar{visibility:hidden}
#messages div{min-width:0;max-width:78%}
#messages small{display:block;margin:0 0 3px 10px;color:var(--dim);font-size:12px}
#messages p{width:fit-content;max-width:100%;padding:7px 11px;border-radius:15px;background:var(--raise);font-size:13px;line-height:1.35;overflow-wrap:anywhere}
#messages li.mine{justify-content:flex-end}#messages li.mine p{margin-left:auto;background:#5a3552;color:#fff0f6}
#messages li.empty{margin:auto;font-size:12.5px}
#messages .del{flex:none;width:24px;height:24px;border-radius:12px;opacity:0}
#messages li:hover .del,#messages .del:focus-visible{opacity:1}
#messages .host-label{padding:1px 5px;font-size:10px}
#chatForm{display:block;position:relative;margin-top:10px}
#chatText{width:100%;height:38px;padding:0 44px 0 14px;border-radius:19px}
#chatText:focus-visible{outline:0;border-color:#8d5a80}
#chatForm button{position:absolute;right:4px;top:4px;width:30px;height:30px;padding:0;border-radius:15px;background:var(--text);color:#111}
#chatForm button:hover{background:#fff}
#chatText:placeholder-shown+button{background:transparent;color:var(--faint)}
#chatForm #chatTime{position:static;width:auto;height:26px;margin-top:6px;padding:0 8px;gap:6px;border-radius:8px;background:none;color:var(--dim);font-size:12px;font-weight:600}
#chatTime svg{width:14px;height:14px}
#chatForm #chatTime:hover{background:var(--raise);color:var(--text)}
.at{font-weight:650;font-variant-numeric:tabular-nums;color:#ffb3cf}
#messages button.at{display:inline;height:auto;min-height:0;padding:0;background:none;color:#ffb3cf;font:inherit;font-weight:650;font-variant-numeric:tabular-nums;border-radius:3px}
#messages button.at:hover{background:none;text-decoration:underline;text-underline-offset:2px}
.queue-head{display:flex;justify-content:space-between;align-items:center;gap:8px}
.queue-head h4{gap:8px;color:var(--text);font-size:13px}
.queue-head button{height:28px}
.queue-section{border-top:1px solid var(--line);padding-top:8px}
.sheet{padding:10px 12px;border:1px solid var(--line);background:#19161d;border-radius:12px}
.room-menu{display:grid;gap:2px}
.room-menu button{justify-self:stretch;justify-content:flex-start;min-height:34px;padding:0 8px;margin:0 -8px;border-radius:8px;font-size:12.5px}
.room-menu button:hover:enabled{background:var(--raise)}
#roomSettings small{color:var(--faint);font-size:11.5px;margin-top:6px}

h4{display:flex;justify-content:space-between;font-size:12px;font-weight:600;color:var(--dim)}
h4 span{font-weight:400;color:var(--faint);font-variant-numeric:tabular-nums}
ol{list-style:none;display:grid;grid-template-columns:minmax(0,1fr);gap:2px;margin-top:4px;overflow:auto;scrollbar-width:thin;scrollbar-color:#3A3A3C transparent}
li{display:flex;align-items:center;gap:8px;min-height:43px;padding:4px 4px 4px 0;border-radius:8px}
li .t{flex:1;min-width:0;line-height:1.35;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
li .by{display:flex;margin-top:1px;color:var(--dim);font-size:12px;line-height:1.35}
li .by small{font-size:inherit;overflow:hidden;text-overflow:ellipsis}
li .by small+small{flex:none;max-width:68%;color:var(--faint)}li .by small+small::before{content:"·";margin:0 5px}
/* Whole rows only: as many as the window has room for, and scrolling stops on a row. */
#queue{--rows:3;max-height:calc(var(--rows)*48px - 2px);scroll-snap-type:y mandatory;margin-right:-6px;padding-right:2px}
#queue li{height:46px;min-height:0;scroll-snap-align:start}#queue li.empty{height:28px}
@media(min-height:860px){#queue{--rows:4}}@media(min-height:1000px){#queue{--rows:5}}
li button{height:28px;padding:0 10px;border-radius:13px;background:var(--raise);font-size:12px;font-weight:600;transition:background .15s}
li button:hover{background:#3A3A3C}
li .icon{width:28px;padding:0;background:none}
li.empty{min-height:24px;color:var(--dim);font-size:12px}
form{display:flex;gap:6px;margin-top:8px}
input{flex:1;min-width:0;height:34px;border-radius:10px;border:1px solid var(--line);background:#141416;padding:0 11px;font-size:12.5px;caret-color:var(--live)}
input::placeholder{color:var(--faint)}
form button{height:34px;padding:0 13px;border-radius:10px;background:var(--raise);font-weight:600;font-size:12.5px}
form button:hover{background:#3A3A3C}
#people{display:grid;gap:2px;margin:0 0 12px}
.listener{display:flex;align-items:center;gap:10px;min-width:0;min-height:44px;padding:5px 0}
.listener-avatar{display:grid;place-items:center;flex:none;width:30px;height:30px;border-radius:50%;overflow:hidden;background:#493444;color:#ffdeeb;font-size:12px;font-weight:600}
.listener-avatar img{width:100%;height:100%;object-fit:cover}
.listener-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px}
.host-label{flex:none;font-size:11px;color:var(--dim);padding:3px 7px;border-radius:6px;background:var(--raise)}
.person-actions{position:relative;flex:none}
.person-actions summary{display:grid;place-items:center;width:32px;height:32px;border-radius:8px;list-style:none;cursor:pointer;color:var(--dim)}
.person-actions summary::-webkit-details-marker{display:none}
.person-actions summary:hover,.person-actions[open] summary{background:var(--raise);color:var(--text)}
.person-actions summary:focus-visible{outline:2px solid var(--live);outline-offset:2px}
.person-options{position:absolute;right:0;top:34px;z-index:5;min-width:154px;padding:4px;border-radius:10px;background:#302b35;box-shadow:0 8px 24px rgba(0,0,0,.45)}
.person-options button{display:block;width:100%;min-height:34px;padding:6px 10px;text-align:left;border-radius:6px;font-size:12px;white-space:nowrap}
.person-options button:hover{background:#493444}
.person-options .remove-person{color:#ffb6c0}
.panel:has(#welcome:not([hidden])) header{position:absolute;top:0;right:0;z-index:1}
.panel:has(#welcome:not([hidden])) .body{padding-top:18px}
#welcome h3{margin:0;padding-right:28px;font-size:18px;font-weight:650;letter-spacing:-.01em;line-height:1.3;text-wrap:balance}
#welcome>p{margin:4px 0 0;color:var(--dim)}
#welcome ol{display:block;max-height:none;margin:14px 0;padding:0;counter-reset:step}
#welcome li{display:flex;align-items:flex-start;gap:11px;min-height:0;padding:6px 0;counter-increment:step}
#welcome li::before{content:counter(step);flex:none;display:grid;place-items:center;width:22px;height:22px;border-radius:50%;background:#493444;color:#ffdeeb;font-size:11px;font-weight:650;font-variant-numeric:tabular-nums}
#welcome li span{padding-top:2px;text-wrap:pretty}
#welcome b{font-weight:650;white-space:nowrap}
#welcome button{width:100%;background:var(--raise);color:var(--text)}
#welcome:not([hidden])~#note{font-size:12px;text-align:center}
#addCurrent{margin-bottom:8px}
#addForm{display:flex;gap:6px}
#faces{display:flex;flex:none;padding-left:5px}
#faces span{display:grid;place-items:center;width:26px;height:26px;border-radius:50%;margin-left:-5px;
  color:#201e26;font-size:11px;font-weight:650;background:#d0c2ff;border:1px solid var(--bg)}
#faces span:nth-child(2){background:#ffd0b4}#faces span:nth-child(3){background:#afdfd8}
#faces span:nth-child(4){background:#edbddb}
#faces span{overflow:hidden}
#faces img{width:100%;height:100%;object-fit:cover;display:block}
#people,.me span{min-width:0;overflow-wrap:anywhere}
.room-menu label{display:flex;justify-content:space-between;align-items:center;gap:12px;min-height:40px;cursor:pointer;font-weight:500}
.room-menu label small{display:block;color:var(--dim);font-size:11.5px;font-weight:400}
.room-menu input[type=checkbox]{appearance:none;flex:none;width:34px;height:20px;margin:0;padding:2px;border:0;border-radius:10px;background:#4a454f;cursor:pointer;transition:background .15s}
.room-menu input[type=checkbox]::before{content:"";display:block;width:16px;height:16px;border-radius:50%;background:#fff;transition:transform .15s}
.room-menu input[type=checkbox]:checked{background:#b72039}
.room-menu input[type=checkbox]:checked::before{transform:translateX(14px)}
.room-menu input:disabled{opacity:.48;cursor:default}
.me{display:flex;align-items:center;gap:10px;color:var(--dim);font-size:12.5px}
.me input{flex:1;height:30px}
.me b{color:var(--text);font-weight:600}
#rename{margin-left:auto;height:28px}

.pill{position:relative;flex:none;width:100%;isolation:isolate;container-type:inline-size;display:flex;align-items:center;gap:4px;height:48px;padding:0 8px 0 6px;border-radius:24px;
  box-shadow:0 10px 30px rgba(0,0,0,.5),0 1px 4px rgba(0,0,0,.3)}
.edge{position:absolute;inset:0;width:100%;height:100%;overflow:visible;z-index:-1;pointer-events:none;fill:url(#pillTint);stroke:var(--rim);stroke-opacity:.32;stroke-linejoin:round}
.aura{position:absolute;inset:0;z-index:-2;border-radius:24px;pointer-events:none;opacity:0;box-shadow:0 0 22px 3px var(--rim)}
.pill .open{flex:1;justify-content:flex-start;min-width:0;height:36px;padding:0 10px;border-radius:18px;gap:9px}
.pill .open:hover{background:var(--raise)}
.pill b{font-size:14px;font-weight:650;letter-spacing:-.01em}
.pill .info{color:var(--dim);font-size:12.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
.pill .primary{margin-left:2px}
#leave{flex:none;height:32px;padding:0 12px;border-radius:16px;color:var(--text);font-weight:600;font-size:12.5px;white-space:nowrap;transition:background .15s,color .15s}
#leave:enabled:hover,#leave.confirm{background:#b72039;color:#fff}
.pill:has(.confirm) .info{display:none}
@container(max-width:290px){#resync:not([hidden])~#leave{padding:0 8px}.pill .open:has(~#resync:not([hidden])) .info{display:none}}
#trackCredit{color:var(--faint);font-size:12px;margin:0}

.toast{flex:none;overflow:auto;overflow-wrap:anywhere;max-height:22dvh;max-width:min(340px,100%);padding:9px 14px;border-radius:12px;background:#2C2C2E;border:1px solid var(--line);color:var(--text);font-size:12.5px;box-shadow:0 10px 30px rgba(0,0,0,.5)}
.toast:empty{display:none}
#arrival{background:#302534;color:#ffdeeb;max-width:100%}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}

/* Laptop screens: tighten up, and give an open menu the now-playing block's space so the queue stays usable. */
@media(max-height:720px){
  .dock{bottom:64px;max-height:calc(100dvh - 76px);gap:8px}
  header{min-height:40px;padding-top:6px;padding-bottom:2px}
  .body{padding:8px 16px 10px;gap:8px}.room{gap:8px}
  .art{width:44px;height:44px}.title{font-size:15px}
  #queue{--rows:2}
  .room-menu label{min-height:36px}.room-menu button{min-height:28px}
  #messages{height:168px}
  .room:has(#roomSettings:not([hidden]),#peopleSheet:not([hidden])) :is(.now,.now+div){display:none}
}

/* No room beside the 1240px column (260px + inset each side, plus scrollbar): fold to a corner button. Join and Resync keep the full pill. */
@media(max-width:1838px){
  .dock:not(.expanded):not(:has(#join:not([hidden]),#resync:not([hidden]))){
    --inset:clamp(16px,calc((100% - 1240px) / 2 - 54px),20px);pointer-events:none; /* room for the circle's tallest peak */
    &>*{pointer-events:auto}
    .pill{width:48px;align-self:flex-end;padding:0}
    &.left .pill{align-self:flex-start}
    .open{justify-content:center;padding:0;gap:4px;height:48px;border-radius:24px}
    .info,#leave,#start{display:none}
  }
}

/* Short and wide: the tall peaks would touch SoundCloud's player. */
@media(min-width:1839px) and (max-height:720px){.dock:not(.expanded){bottom:76px}}

@media(prefers-reduced-motion:reduce){
  *,*::after{animation:none!important;transition:none!important;transform:none!important}
  .room-menu input[type=checkbox]:checked::before{transform:translateX(14px)!important}
}
</style>
<div class="dock" id="dock">
  <p class="toast" id="arrival" role="status"></p>
  <p class="toast" id="toast" role="alert"></p>
  <section class="panel" id="panel" aria-label="Jam" hidden>
    <div id="glow" class="glow" aria-hidden="true"></div>
    <header>
      <button class="ghost" id="peopleToggle" type="button" title="People" aria-controls="peopleSheet" aria-expanded="false" hidden><span id="faces"></span>People</button>
      <button class="ghost" id="copy" aria-label="Copy invite link" title="Copy invite link">${ICON.link}<span>Invite</span></button>
      <button class="icon" id="settingsToggle" type="button" aria-label="Room options" title="Room options" aria-controls="roomSettings" aria-expanded="false" hidden>${ICON.more}</button>
      <button class="icon" id="min" aria-label="Fold the Jam panel">${ICON.fold}</button></header>
    <div class="body">
      <p class="msg" id="msg"></p>
      <div id="welcome" hidden><h3>Welcome to SoundJams</h3>
        <p>Listen to SoundCloud with friends, in sync.</p>
        <ol><li><span>Play a track and press <b>Start Jam</b>.</span></li>
          <li><span>Press <b>Invite</b> and send the link to a friend.</span></li>
          <li><span>They open it and press <b>Join &amp; listen</b>. They need SoundJams too.</span></li></ol>
        <button class="ghost" id="gotIt" type="button">Got it</button>
      </div>
      <div class="room" id="live">
        <div class="sheet" id="peopleSheet" hidden>
          <div id="people" role="list" aria-label="People in this Jam"></div>
          <label class="me" id="nameRow"><span>Your name</span><input id="name" maxlength="20" autocomplete="nickname" spellcheck="false"></label>
          <p class="me" id="named" hidden><span>You’re <b id="myname"></b></span><button class="ghost" id="rename">Change name</button></p>
        </div>
        <div class="room-menu sheet" id="roomSettings" hidden>
          <div class="room-menu" id="queueControls" hidden>
            <label><span>Lock Jam<small>No one new can join</small></span><input id="lockJam" type="checkbox" role="switch" aria-label="Lock Jam"></label>
            <label><span>Guests can add tracks<small>Let listeners fill the queue</small></span><input id="guestQueue" type="checkbox" role="switch" aria-label="Let guests add tracks"></label>
            <button id="clearQueue" type="button">Clear queue</button>
            <button id="clearChat" type="button">Clear chat</button>
          </div>
          <button id="moveDock" type="button">Move to other side</button>
          <small>SoundJams · unofficial · v${chrome.runtime.getManifest().version}</small>
        </div>
        <div class="tabs" id="tabs" hidden><button id="tabMusic" type="button" aria-pressed="true">Music</button><button id="tabChat" type="button" aria-pressed="false">Chat<i id="unread" hidden></i></button></div>
        <div id="chat" hidden><ol id="messages" role="log" aria-label="Jam chat"></ol>
          <form id="chatForm"><input id="chatText" required maxlength="200" autocomplete="off" aria-label="Message the Jam" placeholder="Message the Jam"><button id="chatSend" aria-label="Send" title="Send">${ICON.send}</button><button id="chatTime" type="button" title="Puts the song’s current time in your message. The host can click it to jump there.">${ICON.clock}Add timestamp</button></form></div>
        <div id="music">
        <div class="now"><div class="art" id="art">${ICON.note}</div><div class="meta"><p class="title"><a id="title"></a></p><p class="artist"><a id="artist"></a></p><p id="trackCredit" hidden></p></div></div>
        <div aria-hidden="true"><div class="rail"><div class="fill" id="fill"></div></div>
          <div class="sr"><span id="pos">0:00</span><span id="dur"></span></div></div>
        <div class="queue-section"><div class="queue-head"><h4>Up next <span id="qcount"></span></h4><button class="ghost" id="addToggle" type="button" aria-controls="add" aria-expanded="false">+ Add</button></div>
        <p id="queuePaused" hidden>Guest queueing paused</p>
        <ol id="queue"></ol>
          <div id="add" hidden><button class="ghost" id="addCurrent" type="button" hidden>Add this track to Jam</button><form id="addForm"><input id="url" type="url" required aria-label="SoundCloud track link" placeholder="Paste a track link"><button>Add</button></form></div>
        </div>
        </div>
      </div>
      <p class="msg" id="exitNote" hidden>Leaving locally gives up host access without ending the Jam for others.</p>
      <button class="ghost" id="localExit" hidden>Leave locally</button>
      <p class="msg" id="note" hidden>People in a Jam see the name you choose, never your SoundCloud username. If you’re signed in, they also see your SoundCloud photo. Unofficial, not made by SoundCloud.</p>
    </div>
  </section>
  <p class="sr" id="say" role="status"></p>
  <div class="pill" id="pill"><i class="aura" id="aura" aria-hidden="true"></i><svg class="edge" aria-hidden="true"><defs><linearGradient id="pillTint" x2="1" y2=".6"><stop stop-color="#302534"/><stop offset="1" stop-color="#1c1b20"/></linearGradient></defs><path id="edge"/></svg>
    <button class="open" id="open" aria-controls="panel" aria-expanded="false"><span class="dot"></span><b>Jam</b><span class="info" id="info"></span></button>
    <button class="primary" id="start">Start Jam</button>
    <button class="primary" id="join">Join &amp; listen</button>
    <button class="primary" id="resync">Resync</button>
    <button id="leave" type="button" hidden>Leave</button>
  </div>
</div>`;
const $=id=>shadow.getElementById(id);
// SoundCloud's one-key shortcuts (space, 0-9, M, L…) listen on the page and see the panel, not our field or button, as
// the target: typing a name would seek, and Space on a focused button would pause. Keys pressed in the panel stay in it.
for(const type of ['keydown','keypress','keyup'])shadow.addEventListener(type,e=>e.stopPropagation());
const two=n=>String(Math.floor(n)).padStart(2,'0');
const fmt=t=>t>=3600?Math.floor(t/3600)+':'+two(t%3600/60)+':'+two(t%60):Math.floor(t/60)+':'+two(t%60);
const reduceMotion=matchMedia('(prefers-reduced-motion: reduce)');
let toastTimer;
let arrivalTimer;
function showArrival(m){
  const note=$('arrival');
  note.textContent=m.self?'You’re in sync':m.name+' is in sync';
  clearTimeout(arrivalTimer);
  arrivalTimer=setTimeout(()=>note.textContent='',2600);
  if(reduceMotion.matches||document.hidden)return;
  const ring=[{boxShadow:'0 0 0 0 #ffc9e8'},{boxShadow:'0 0 0 7px transparent'}];
  $('pill').animate(ring,850);
  $('faces').children[m.index]?.animate(ring,850);
  note.animate([{opacity:0,transform:'translateY(8px)'},{opacity:1,transform:'none'}],220);
}
function toast(t){$('toast').textContent=t;clearTimeout(toastTimer);toastTimer=setTimeout(()=>$('toast').textContent='',5000);}

// Open or folded. Folding is remembered for this tab; a room opens the panel the first time you join it.
let opened=false;
// First visit: the panel opens itself with three steps, until it is dismissed, folded or a Jam is started.
let welcome=!localStorage.getItem('jam-welcomed');
function welcomed(){if(welcome){welcome=false;localStorage.setItem('jam-welcomed','1');}}
let openSheet=null;
const sheets={peopleSheet:'peopleToggle',roomSettings:'settingsToggle',add:'addToggle'};
function showSheet(id){
  openSheet=id;
  for(const [sheet,toggle] of Object.entries(sheets)){
    $(sheet).hidden=sheet!==id;
    $(toggle).setAttribute('aria-expanded',String(sheet===id));
  }
}
for(const [sheet,toggle] of Object.entries(sheets)){
  $(toggle).onclick=()=>{
    showSheet(openSheet===sheet?null:sheet);
    if(openSheet==='add')$('url').focus();
  };
}
function setOpen(v){
  opened=v;
  if(v)wakeServer();
  if(!v){showSheet(null);welcomed();}
  sessionStorage.setItem('jam-open',v?'1':'0');
  render();
  if(v&&tab==='chat')$('messages').scrollTop=$('messages').scrollHeight;
}
const dock=$('dock'),pill=$('pill'),dragHandle=$('open');
let lastWake=-Infinity;
function wakeServer(){
  if(now()-lastWake<60000)return;
  lastWake=now();
  fetch(HEALTH,{mode:'no-cors',cache:'no-store'}).catch(()=>{});
}
pill.addEventListener('pointerenter',wakeServer);
chrome.runtime?.onMessage?.addListener((message,_sender,reply)=>{
  if(message?.type==='joined')return joinedElsewhere(message.room);
  if(message?.type!=='open-jam-panel')return;
  setOpen(true);
  reply(true);
});
function dockOnLeft(left){
  dock.classList.toggle('left',left);
  localStorage.setItem('jam-dock-side',left?'left':'right');
}
dock.classList.toggle('left',localStorage.getItem('jam-dock-side')==='left');
$('moveDock').onclick=()=>dockOnLeft(!dock.classList.contains('left'));
let drag=null,suppressOpen=false;
dragHandle.addEventListener('pointerdown',e=>{
  suppressOpen=false;
  if(opened||!e.isPrimary||e.button!==0)return;
  dock.getAnimations().forEach(animation=>animation.cancel());
  drag={id:e.pointerId,x:e.clientX,y:e.clientY,rect:pill.getBoundingClientRect(),moved:false};
  dragHandle.setPointerCapture(e.pointerId);
});
dragHandle.addEventListener('pointermove',e=>{
  if(drag?.id!==e.pointerId)return;
  const dx=e.clientX-drag.x,dy=e.clientY-drag.y;
  if(!drag.moved&&Math.hypot(dx,dy)<6)return;
  drag.moved=true;
  const {rect}=drag;
  const x=Math.max(-rect.left,Math.min(innerWidth-rect.right,dx));
  const y=Math.max(-rect.top,Math.min(innerHeight-rect.bottom,dy));
  dock.classList.add('dragging');
  dock.style.translate=x+'px '+y+'px';
});
function finishDrag(e){
  if(drag?.id!==e.pointerId)return;
  const moved=drag.moved;
  drag=null;
  if(!moved)return;
  suppressOpen=true;
  const before=pill.getBoundingClientRect();
  dock.style.translate='';
  dock.classList.remove('dragging');
  if(e.type==='pointerup')dockOnLeft(e.clientX<innerWidth/2);
  const after=pill.getBoundingClientRect();
  if(!matchMedia('(prefers-reduced-motion: reduce)').matches){
    dock.animate([{transform:`translate(${before.x-after.x}px,${before.y-after.y}px)`},{transform:'none'}],
      {duration:180,easing:'ease-out'});
  }
}
for(const event of ['pointerup','pointercancel','lostpointercapture'])dragHandle.addEventListener(event,finishDrag);
dragHandle.addEventListener('click',e=>{
  if(suppressOpen&&e.detail){e.stopImmediatePropagation();e.preventDefault();}
},true);
$('open').onclick=e=>{setOpen(!opened);if(opened&&e.detail===0)$('min').focus();};
$('min').onclick=()=>{setOpen(false);$('open').focus();};
shadow.addEventListener('keydown',e=>{
  if(e.key!=='Escape'||!opened)return;
  const menu=shadow.querySelector('.person-actions[open]');
  if(menu){e.preventDefault();menu.open=false;menu.querySelector('summary').focus();return;}
  if(openSheet){
    const toggle=sheets[openSheet];
    showSheet(null);
    $(toggle).focus();
  }else{
    setOpen(false);
    $('open').focus();
  }
});

$('gotIt').onclick=()=>{setOpen(false);$('open').focus();};
// Leave takes the place of Join and Start: the second half of a double-click must not press the button that just appeared.
let swappedAt=0;
const justSwapped=e=>e.detail>0&&now()-swappedAt<500;
$('start').onclick=e=>{if(justSwapped(e))return;welcomed();opened=sessionStorage.getItem('jam-open')!=='0';start();};
$('join').onclick=()=>{
  if(!online()||joined||joining)return;
  if(supportsRoomAccess){
    joining=true;opened=true;render();
    send({type:'join',name:myName()});
    return;
  }
  send({type:'join',name:myName()});
  joined=true;opened=true;leaveOtherJams();render();tick();refreshAvatar();
};
let endArmed=0; // the host's first click asks, the second (within 3 s) ends the Jam for everyone
$('localExit').onclick=()=>{if(!online())leave();};
$('leave').onclick=e=>{
  if(ending||justSwapped(e))return;
  if(!host)return leave();
  if(!online())return;
  if(now()<endArmed&&e.detail===2)return; // a double-click is one decision, not the confirmation too
  if(now()>endArmed){endArmed=now()+3000;render();setTimeout(render,3000);return;}
  send({type:'end'});
  restoreToken=null; // if the answer is lost, find out whether it ended; never reopen it
  // Keep the host key until the server confirms. Re-enter to check if the reply was lost.
  ending=true;endTimer=setTimeout(reconnect,6000);render();
};
$('name').value=myName();
$('name').onchange=()=>{const n=$('name').value.trim().slice(0,20);$('name').value=n;localStorage.setItem('jam-name',n);send({type:'name',name:n});renaming=false;render();};
$('name').onblur=()=>{if(renaming){renaming=false;render();}};
$('rename').onclick=()=>{renaming=true;render();$('name').focus();$('name').select();};
$('resync').onclick=resync;
let copiedTimer;
// The server's invite page opens the song for friends who have SoundJams and offers the store to those who don't.
function inviteLink(){return new URL('/join/'+room,HEALTH).href+(keyText?'#k='+keyText:'');}
$('copy').onclick=async()=>{
  if(!state||!room)return;
  const link=inviteLink();
  try{await navigator.clipboard.writeText(link);}catch{return toast(link);}
  const b=$('copy');b.innerHTML=ICON.check+'<span>Copied</span>';
  clearTimeout(copiedTimer);copiedTimer=setTimeout(()=>{b.innerHTML=ICON.link+'<span>Invite</span>';},1600);
};
$('addForm').onsubmit=e=>{
  e.preventDefault();
  if(!online()||ending)return toast('Try adding the track again shortly.');
  const url=$('url').value.trim().replace('://m.soundcloud.com/','://soundcloud.com/').replace('://soundcloud.com/n/','://soundcloud.com/');
  $('url').value='';
  addTrack(url);
};
$('guestQueue').onchange=()=>send({type:'guestQueue',open:$('guestQueue').checked});
JamRoomAccess.bind($,send);
$('clearQueue').onclick=()=>{
  if(confirm('Remove all upcoming tracks?'))send({type:'clearQueue'});
};
$('addCurrent').onclick=()=>{const url=JamTrackActions.currentUrl();if(url)quickAdd(url);};
async function addTrack(url,direct=false){
  const origin=socket,requestedRoom=room;
  const request=pendingAdds.get(url);
  if(!online()||ending)return toast('Try adding the track again shortly.');
  // Ask SoundCloud's public oEmbed for the real title so the queue doesn't show the link's last part.
  const j=await oembed(url);
  if(room!==requestedRoom||direct&&request!==pendingAdds.get(url))return;
  if(origin!==socket||!online()||ending){
    if(!direct&&!$('url').value)$('url').value=url;
    return toast('Connection changed. Try adding the track again.');
  }
  const artist=j?.author_name,title=j?String(j.title||'').replace(new RegExp(' by '+String(artist).replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+'$'),''):undefined;
  send({type:'add',url,title,artist,direct});
}

const pendingAdds=new Map();
const addFeedback=new Map();
function quickAdd(url){
  if(!joined||!online()||ending||pendingAdds.has(url))return;
  JamTrackActions.status(url,'Adding…',true);
  if(JamTrackActions.currentUrl()===url){$('addCurrent').textContent='Adding…';$('addCurrent').disabled=true;}
  const timeout=setTimeout(()=>finish('Check queue'),10000);
  function finish(label){
    clearTimeout(timeout);pendingAdds.delete(url);
    const feedback={label};addFeedback.set(url,feedback);
    JamTrackActions.status(url,label,true);
    if(JamTrackActions.currentUrl()===url){$('addCurrent').textContent=label;$('addCurrent').disabled=true;}
    setTimeout(()=>{
      if(addFeedback.get(url)!==feedback)return;
      addFeedback.delete(url);
      JamTrackActions.status(url,'+ Jam',false);
      if(!pendingAdds.has(JamTrackActions.currentUrl())){$('addCurrent').textContent='Add this track to Jam';$('addCurrent').disabled=!online()||ending;}
    },2000);
  }
  pendingAdds.set(url,finish);addTrack(url,true);
}
function watchActions(enabled){
  JamTrackActions.watch(enabled,quickAdd);
  const url=JamTrackActions.currentUrl();
  $('addCurrent').hidden=!enabled||!url;
  $('addCurrent').disabled=pendingAdds.has(url)||addFeedback.has(url);
  $('addCurrent').textContent=addFeedback.get(url)?.label||(pendingAdds.has(url)?'Adding…':'Add this track to Jam');
  if(!enabled)for(const finish of [...pendingAdds.values()])finish('Disconnected');
}
const oembeds=new Map();
function oembed(url){
  if(!oembeds.has(url))oembeds.set(url,fetch('/oembed?format=json&url='+encodeURIComponent(url)).then(r=>r.ok?r.json():null).catch(()=>null)
    .then(j=>{if(!j)oembeds.delete(url);return j;})); // a failed lookup is tried again next time
  return oembeds.get(url);
}
let artFor=null;
// The pill takes the track's colour: the artwork's average for its body, dark enough for the pill's text on any cover, and
// the artwork's strongest colour, light and leaning to SoundJams' pink, for its rim and glow.
const PILL_TINT=['#302534','#1c1b20'],RIM=[255,196,228]; // default, before a track's artwork is known
function paintPill(body,rim){
  [...$('pillTint').children].forEach((stop,i)=>stop.setAttribute('stop-color',body[i]));
  dock.style.setProperty('--rim',`rgb(${rim})`);
}
function tintPill(img){
  try{
    const c=document.createElement('canvas');c.width=c.height=16;
    const x=c.getContext('2d',{willReadFrequently:true});x.drawImage(img,0,0,16,16);
    const d=x.getImageData(0,0,16,16).data,sum=[0,0,0],vivid=[0,0,0];let weight=0;
    for(let i=0;i<d.length;i+=4){
      const strength=(Math.max(d[i],d[i+1],d[i+2])-Math.min(d[i],d[i+1],d[i+2]))**2;weight+=strength;
      for(let k=0;k<3;k++){sum[k]+=d[i+k];vivid[k]+=d[i+k]*strength;}
    }
    const n=d.length/4,avg=sum.map(v=>v/n),light=.3*avg[0]+.59*avg[1]+.11*avg[2],dim=Math.min(1,62/light);
    const strong=weight/n>400?vivid.map(v=>v/weight):RIM,most=Math.max(...strong); // a grey cover has no colour to take
    paintPill([1,.6].map(k=>`rgb(${avg.map(v=>Math.round(v*dim*k))})`),strong.map((v,k)=>Math.round((.35*255+.65*255*v/most)*.6+RIM[k]*.4)));
  }catch{} // the browser will not read this picture: keep the default tint
}
function showArt(url){
  if(artFor===url)return;artFor=url;$('art').innerHTML=ICON.note;$('glow').replaceChildren();
  paintPill(PILL_TINT,RIM);
  oembed(url).then(j=>{
    if(artFor!==url||!j?.thumbnail_url)return;
    const img=new Image();img.alt='';img.onload=()=>{if(artFor===url){$('art').replaceChildren(img);$('glow').replaceChildren(img.cloneNode());}};img.src=j.thumbnail_url;
    const sample=new Image();sample.crossOrigin='anonymous';sample.onload=()=>{if(artFor===url)tintPill(sample);};sample.src=j.thumbnail_url;
  });
}

// ---------- the pill's edge follows the song while a Jam plays; still when paused or the panel is open ----------
// player.js measures the song once a frame (jam:level: bass, mid, treble, kick, snare, hat, lift) and the edge is drawn in
// that same frame. Nothing moves on its own: a hit pushes peaks out where they stand and lets them fall back, the next hit
// stands somewhere else, and the slow roll only turns while the bass is changing. Outward only: a dip would open a gap
// the pill's shadow does not cover.
// Peaks: how many round the edge, half their width, their height (px) and how fast they fall (s). The circle has its own
// set: the pill's would fuse into a blob on it. Heights add up to less than the room beside the pill (see .dock right).
const EDGES={
  pill:{step:2,even:0,hits:[{n:9,half:34,high:17,fall:.16},{n:15,half:10,high:12,fall:.085},{n:45,half:5,high:2.8,fall:.05}],roll:[4,3.4],hum:[9,1.8]},
  circle:{step:1,even:.7,hits:[{n:7,half:9.5,high:10.6,fall:.15},{n:11,half:5,high:7.6,fall:.08},{n:19,half:3,high:1.6,fall:.05}],roll:[3,1.6],hum:[5,.9]},
};
const UNEVEN=[1,.46,.8,.36,.92,.56,.7],ASIDE=[0,.13,-.1,.16,-.15,.07,-.05]; // heights and places: no two neighbours alike, so it reads as drawn, not as a gear
const peaks=[0,1,2].map(()=>({now:0,armed:true,count:0,heights:[0,0],turns:[0,0]})); // two of each: one rises as the last still falls
let drawnAt=0,raf=0,metering=false,shape=EDGES.pill,outline=null;
let bass=0,bassUsual=0,bassLast=0,push=0,turn=0,hum=0,humUsual=0,rim=0,glow=0;
const can=()=>$('dock').classList.contains('live')&&!$('dock').classList.contains('expanded')&&!document.hidden&&!reduceMotion.matches;
function measureEdge(w,h){ // the resting outline: points, the way out from each and how tall peaks may be there, walked along the top, right cap, bottom, left cap
  shape=w>h+20?EDGES.pill:EDGES.circle;
  const r=h/2-.5,L=w-h,length=2*L+2*Math.PI*r,n=Math.max(48,Math.round(length/shape.step)),at=new Float32Array(n*5);
  for(let i=0;i<n;i++){
    let s=i*length/n,x=h/2,angle,ends=L>20?.4:1; // low peaks on the pill's round ends, or they turn square
    if(s<L){x+=s;angle=-Math.PI/2}else if((s-=L)<Math.PI*r){x+=L;angle=s/r-Math.PI/2}else if((s-=Math.PI*r)<L){x+=L-s;angle=Math.PI/2}else angle=(s-L)/r+Math.PI/2;
    if(Math.abs(angle)===Math.PI/2)ends=Math.min(1,ends+Math.min(s,L-s)/45);
    const dx=Math.cos(angle),dy=Math.sin(angle);at.set([x+r*dx,h/2+r*dy,dx,dy,ends],i*5);
  }
  outline={n,length,at};
}
function drawEdge(){
  if(!outline)return;
  const{n,length,at}=outline,parts=new Array(n);
  for(let i=0;i<n;i++){
    const u=i/n;let out=0;
    for(let k=0;k<3;k++){
      const{n:count,half,high}=shape.hits[k],p=peaks[k];let tall=0;
      for(let j=0;j<2;j++){
        if(p.heights[j]<.004)continue;
        const place=u*count+p.turns[j],site=Math.floor(place),of=site%count%7,near=1-Math.abs(place-site-.5-ASIDE[of]*(1-shape.even))*length/count/half;
        if(near>0)tall=Math.max(tall,p.heights[j]*near**2.2*(shape.even+(1-shape.even)*UNEVEN[of]));
      }
      tall*=high*at[i*5+4];out=k===2?out+tall:Math.max(out,tall); // fine treble teeth ride on whichever peak is taller
    }
    out+=bass*shape.roll[1]*(.5+.5*Math.cos(2*Math.PI*shape.roll[0]*u+turn))+hum*shape.hum[1]*(.5+.5*Math.cos(2*Math.PI*shape.hum[0]*u-turn));
    parts[i]=(at[i*5]+out*at[i*5+2]).toFixed(1)+','+(at[i*5+1]+out*at[i*5+3]).toFixed(1);
  }
  const edge=$('edge');
  edge.setAttribute('d','M'+parts.join('L')+'Z'); // straight segments keep the tips sharp
  edge.style.strokeOpacity=(.32+.68*rim).toFixed(2);edge.style.strokeWidth=(1+.6*rim).toFixed(2);
  $('aura').style.opacity=glow.toFixed(2);
}
const toward=(from,to,dt,up,down)=>from+(to-from)*(1-Math.exp(-dt/(to>from?up:down)));
function moveEdge(song){
  const t=performance.now(),dt=Math.min(.1,(t-drawnAt)/1000);drawnAt=t;
  const lift=song[6];
  peaks.forEach((p,k)=>{
    const hit=song[3+k],push=hit**.55*Math.min(1,hit/.25); // dense songs rarely score a full hit: lift the middle, not the wobble in a held note
    if(p.armed&&hit>.1){ // a new hit: stand somewhere else (golden steps never line up with the last ones)
      p.armed=false;p.now=1-p.now;p.count++;p.turns[p.now]=p.count*.618%shape.hits[k].n;
    }else if(hit<.04)p.armed=true;
    for(let j=0;j<2;j++)p.heights[j]=toward(p.heights[j],j===p.now?push*(.85+.15*lift):0,dt,.008,shape.hits[k].fall);
  });
  // What is held becomes the new rest: only a part of a long note or a drone keeps the edge raised.
  bassUsual=toward(bassUsual,song[0],dt,1.2,.6);humUsual=toward(humUsual,song[1],dt,1.2,.6);
  bass=toward(bass,Math.max(0,song[0]-.75*bassUsual),dt,.05,.18);hum=toward(hum,Math.max(0,song[1]-.6*humUsual),dt,.08,.2);
  push=toward(push,Math.min(1,Math.abs(song[0]-bassLast)*6),dt,.03,.35);bassLast=song[0];
  turn+=push*3*dt;
  const strong=Math.max(...peaks[0].heights,.6*Math.max(...peaks[1].heights));
  rim=strong*strong;glow=toward(glow,strong*(.06+.3*lift),dt,.02,.22);
  if(Math.max(strong,...peaks[2].heights,bass,hum,glow)<.01){for(const p of peaks)p.heights.fill(0);bass=hum=push=rim=glow=0;drawEdge();return false;}
  drawEdge();return true;
}
const REST=[0,0,0,0,0,0,0];
function settle(){raf=0;if(moveEdge(REST))raf=requestAnimationFrame(settle);} // the music stopped: let what is up fall back
function letGo(){if(!raf){drawnAt=performance.now();raf=requestAnimationFrame(settle);}}
addEventListener('jam:level',e=>{
  const song=String(e.detail||'').split(',').map(Number);
  if(song.length!==7||!song.every(v=>v>=0&&v<=1)||!can())return letGo();
  if(raf){cancelAnimationFrame(raf);raf=0;}
  moveEdge(song);
});
// Measure the song only while the edge can be seen moving.
function watchMusic(){
  if(metering===can())return;
  metering=!metering;player('setMeter',metering);
  if(reduceMotion.matches){cancelAnimationFrame(raf);raf=0;for(const p of peaks)p.heights.fill(0);bass=hum=rim=glow=0;drawEdge();}
  else if(!metering)letGo();
}
reduceMotion.addEventListener('change',watchMusic);
document.addEventListener('visibilitychange',watchMusic);
new ResizeObserver(([e])=>{measureEdge(e.borderBoxSize[0].inlineSize,e.borderBoxSize[0].blockSize);drawEdge();}).observe($('pill'));

const waking=()=>now()-connectSince>4000;
function render(){
  player('setEndPlan',state&&joined&&!detached&&online()&&!ending?
    {token:state.track.id,current:state.track.url,next:state.queue[0]?.url,duration:state.track.duration,enabled:state.playing&&(!host||state.queue.length>0)}:null);
  dock.classList.toggle('expanded',opened);
  const canQueue=host||state?.guestQueueOpen!==false;
  const live=!!(state&&joined);
  const offline=!!state&&!online();
  const showReconnect=offline&&reconnectSince!==null&&now()-reconnectSince>=2000;
  watchActions(!!state&&joined&&online()&&!ending&&canQueue);
  $('queueControls').hidden=!state||!host||!online()||ending;
  $('queuePaused').hidden=state?.guestQueueOpen!==false;
  for(const id of ['copy','peopleToggle','settingsToggle'])$(id).hidden=!live;
  $('addToggle').hidden=!canQueue;
  if(!live||(openSheet==='add'&&!canQueue))showSheet(null);
  $('url').disabled=$('addForm').querySelector('button').disabled=!canQueue||offline||ending;
  $('url').placeholder=canQueue?'Paste a soundcloud.com track link':'Guest queueing is paused';
  const out=live&&(showReconnect||ending||!state.hostOnline||detached||waitingForHost||!!stuck||!!playbackNotice);
  dock.classList.toggle('warn',out);
  dock.classList.toggle('live',!!(live&&!out&&state.playing));
  watchMusic();
  $('msg').hidden=welcome&&!active&&!outdated||live&&!out&&!signinBox&&!loadFailed; // the welcome has its own line
  $('start').hidden=active||outdated;
  $('join').hidden=!(state&&!joined);
  $('resync').hidden=!live||host||!detached;
  if($('leave').hidden===live)swappedAt=now();
  $('leave').hidden=!live;
  $('panel').hidden=!opened;
  $('open').setAttribute('aria-expanded',String(opened));
  $('open').setAttribute('aria-label',(opened?'Fold':'Open')+' the Jam panel');
  $('live').hidden=!live;$('note').hidden=live;
  $('welcome').hidden=!welcome||active||outdated;
  $('leave').disabled=ending||(host&&offline);
  $('msg').textContent=
    outdated?'Jam was updated. Reload this page to keep listening.':
    !active?'Listen to this track with friends, in sync.':
    showReconnect?'Reconnecting…':
    ending?'Ending the Jam…':
    !state?(socket?(waking()?'Waking up the Jam server. This can take a minute.':'Connecting…'):'Reconnecting…'):
    !joined?'You’re invited to listen to '+state.track.title+'.':
    !state.hostOnline?'The host disconnected. Paused.':
    !host&&signinBox?'Close SoundCloud’s sign-in box to start listening.':
    !host&&loadFailed?'Couldn’t open the host’s track. Press Resync to try again.':
    !host&&detached?'You paused or moved. Press Resync to rejoin.':
    !host&&waitingForHost?'Waiting for the host’s next track…':
    host&&stuck?'Press play on SoundCloud to start the next track for everyone.':
    !state.playing?(host?'Paused for everyone.':'The host paused.'):
    playbackNotice==='waiting'?'Waiting for SoundCloud playback. Your Jam is still connected; we’ll catch you up automatically.':
    playbackNotice==='recovering'?'Getting back in sync…':
    host?'You’re hosting.':
    'Listening with the host.';
  renderStatus();
  $('localExit').hidden=!offline;
  $('exitNote').hidden=!offline||!host;
  if(!state)return dock.classList.remove('unread');
  for(const b of shadow.querySelectorAll('#join,#resync,#live button:not(#moveDock,.tabs button),#name'))b.disabled=offline||ending;
  $('join').disabled=offline||ending||joining;
  renderRoom();
  $('addCurrent').disabled=offline||ending||pendingAdds.has(JamTrackActions.currentUrl())||addFeedback.has(JamTrackActions.currentUrl());
  $('addForm').querySelector('button').disabled=!canQueue||offline||ending;
}
function renderStatus(){
  const said=$('msg').textContent;
  if($('say').textContent!==said)$('say').textContent=said;
  $('info').textContent=
    outdated?'Reload this page':
    !active?'Listen together':
    state&&!online()&&reconnectSince!==null&&now()-reconnectSince>=2000?'Reconnecting…':
    ending?'Ending…':
    !state?(socket?(waking()?'Waking server…':'Connecting…'):'Reconnecting…'):
    !joined?'Invited':
    !state.hostOnline?'Host offline':
    signinBox&&!host?'Close sign-in box':
    stuck&&host?'Press play':
    !detached&&state.playing&&playbackNotice==='waiting'?'Waiting for SoundCloud':
    !detached&&state.playing&&playbackNotice==='recovering'?'Getting back in sync…':
    detached?'Out of sync':
    waitingForHost?'Up next soon':
    !state.playing?(host?'Paused':'Host paused'):
    state.listeners+' listening';
}
// Keep loaded images across playback updates. A failed photo stays a silhouette.
let renderedFaces=null;
function renderFaces(people){
  const faces=$('faces'),visible=people.slice(0,4),key=JSON.stringify(visible);
  if(key===renderedFaces)return;
  renderedFaces=key;
  faces.replaceChildren();faces.hidden=!visible.length;
  for(const p of visible){
    const badge=document.createElement('span');badge.title=p.name;
    if(!JamRoomAccess.photo(badge,p,ICON.person,p.name+'’s SoundCloud photo'))badge.setAttribute('aria-hidden','true');
    faces.append(badge);
  }
}
// Song and artist open their pages. SoundCloud's own link switches page without stopping the music; with none on screen,
// use a new tab, because a reload would cut playback.
function linkTrack(url){
  const track=JamTrackActions.trackUrl(url);
  for(const [id,href] of [['title',track],['artist',track?.replace(/\/[^/]+$/,'')]]){
    if(href)$(id).href=href;else $(id).removeAttribute('href');
  }
}
for(const id of ['title','artist'])$(id).onclick=e=>{
  const href=$(id).getAttribute('href');
  if(!href||e.ctrlKey||e.metaKey||e.shiftKey)return;
  e.preventDefault();
  const path=new URL(href).pathname;
  const own=[...document.querySelectorAll('a[href]')].find(a=>a.origin===location.origin&&a.pathname.replace(/^\/n(?=\/)/,'')===path);
  if(own)own.click();else window.open(href,'_blank','noopener');
};
// Text chat, in its own tab. An older server sends no list, so there are no tabs.
let opening=false,renderedChat='',heard=null,seen=0,tab='music',me=null,sentAt=0;
let unsent=null,failed=[]; // the message on its way, until the Jam shows it; and those that didn't make it
function refill(){if(failed.length&&!$('chatText').value)$('chatText').value=failed.shift();}
function putBack(){
  if(!unsent)return;
  failed.push(unsent.text);unsent=null;refill();
  toast(failed.length?'Your last message wasn’t sent. It comes back after the one you’re typing.':'Your message wasn’t sent. It’s back in the box.');
  render();
}
function showTab(name){
  tab=name;showSheet(null);render();
  if(name==='chat'){$('messages').scrollTop=$('messages').scrollHeight;$('chatText').focus();}
}
$('tabMusic').onclick=()=>showTab('music');$('tabChat').onclick=()=>showTab('chat');
function renderChat(){
  $('tabs').hidden=!state.chat;
  const chatting=!!state.chat&&tab==='chat';
  $('chat').hidden=!chatting;$('music').hidden=chatting;
  $('tabMusic').setAttribute('aria-pressed',String(!chatting));$('tabChat').setAttribute('aria-pressed',String(chatting));
  const sealed=state.chat||[];
  if(unsent&&sealed.some(m=>m.text===unsent.sealed)){unsent=null;refill();} // delivered
  $('chatText').disabled=!keyText;$('chatSend').disabled=!keyText||!online()||ending||!!unsent;
  $('chatTime').hidden=!keyText;
  $('chatText').placeholder=keyText?'Message the Jam':'To chat, join from the Invite link';
  const unread=sealed.filter(m=>!opened_.has(m.text));
  if(unread.length){
    if(!opening){
      opening=true;const key=keyText;
      Promise.all(unread.map(async m=>[m.text,await unseal(m.text)])).then(read=>{
        opening=false;if(key===keyText)for(const [text,words] of read)opened_.set(text,words); // left meanwhile: keep nothing
        if(state)render();
      });
    }
    return;
  }
  for(const text of opened_.keys())if(!sealed.some(m=>m.text===text))opened_.delete(text); // deleted or pushed out
  const chat=sealed.map(m=>({...m,text:opened_.get(m.text)||'Can’t read this message.'}));
  const key=JSON.stringify([host,chat,state.track.id,state.track.duration]),last=chat.at(-1)?.n||0;
  // The history you get when joining is not unread.
  if(heard===null&&state.chat||chatting&&opened)seen=last;
  seen=Math.min(seen,last); // a restarted server numbers its messages from 1 again
  const fresh=chat.filter(m=>m.n>seen&&(!me||m.from!==me)).length;
  $('unread').hidden=!fresh;$('unread').textContent=fresh>9?'9+':String(fresh);
  dock.classList.toggle('unread',fresh>0);if(fresh&&!opened)$('open').setAttribute('aria-label','Open the Jam panel, new messages');
  $('tabChat').setAttribute('aria-label',fresh?'Chat, '+fresh+' new':'Chat');
  $('clearChat').hidden=!chat.length;
  if(key===renderedChat){if(state.chat)heard??=last;return;} // an empty chat looks like the preview's: what comes next is new
  renderedChat=key;
  const list=$('messages'),atEnd=list.scrollHeight-list.scrollTop-list.clientHeight<24;
  // Your own messages sit on the right; a run from one person shows their name once and their picture at its end.
  const sender=m=>m&&(m.from||m.name);
  list.replaceChildren(...chat.map((m,i)=>{
    const li=document.createElement('li'),words=document.createElement('div'),text=document.createElement('p');
    const mine=!!me&&m.from===me,first=sender(chat[i-1])!==sender(m),last=sender(chat[i+1])!==sender(m);
    li.className=[mine&&'mine',first&&'first',last&&'last'].filter(Boolean).join(' ');
    const face=document.createElement('span');face.className='listener-avatar';face.setAttribute('aria-hidden','true');
    JamRoomAccess.photo(face,m,ICON.person);
    if(first){
      const who=document.createElement('small');who.textContent=m.name;if(mine)who.className='sr';
      // A separate badge, not part of the name, so a guest can't type their way into looking like the host.
      if(m.host){const badge=document.createElement('span');badge.className='host-label';badge.textContent='Host';who.append(' ',badge);}
      words.append(who);
    }
    text.append(...withTimes(m));words.append(text);li.append(...(mine?[words,face]:[face,words]));
    if(host){
      const x=document.createElement('button');x.type='button';x.className='icon del';x.innerHTML=ICON.remove;
      x.setAttribute('aria-label','Delete message from '+m.name);x.title='Delete message';
      x.onclick=()=>send({type:'deleteChat',n:m.n});
      mine?li.prepend(x):li.append(x);
    }
    return li;
  }));
  if(!chat.length){const li=document.createElement('li');li.className='empty';li.textContent='Say something to the Jam';list.append(li);}
  if(atEnd)list.scrollTop=list.scrollHeight;
  // Folded: show a new message above the pill.
  if(heard!==null&&last>heard&&!opened&&joined){
    const m=chat.at(-1);$('arrival').textContent=m.name+': '+m.text;
    clearTimeout(arrivalTimer);arrivalTimer=setTimeout(()=>$('arrival').textContent='',5000);
  }
  if(state.chat)heard=last;
}
// Times like 1:18 in a message point into the song that was playing when it was sent. The host can press one to take
// everyone there; once another song is on, they are plain text again.
const songOf=track=>String(track.id).slice(0,8);
function withTimes(m){
  if(m.song!==songOf(state.track))return[m.text];
  return m.text.split(/(?<![\d:])((?:\d{1,2}:)?\d{1,2}:[0-5]\d)(?![\d:])/).map((part,i)=>{
    const at=i%2?part.split(':').reduce((sum,n)=>sum*60+Number(n),0):NaN;
    if(!(at<(state.track.duration||Infinity)))return part;
    const el=document.createElement(host?'button':'span');el.className='at';el.textContent=part;
    if(host){el.type='button';el.title='Jump everyone to '+part;el.setAttribute('aria-label',el.title);el.onclick=()=>jumpTo(at,m.song);}
    return el;
  });
}
async function jumpTo(at,song){
  const p=await player('getState');
  if(!host||!online()||ending||songOf(state.track)!==song)return;
  // During an ad or while loading, a seek would land in the wrong stream.
  if(!p||p.waiting||p.url!==state.track.url)return toast('Can’t jump right now. Try again once the song is playing.');
  await player('seek',at);tick(); // the room follows the host's player, as with SoundCloud's own bar
}
$('chatTime').onclick=()=>{
  const field=$('chatText'),i=field.selectionStart,time=fmt(JamSync.expected(state,now(),offset));
  const words=(i&&field.value[i-1]!==' '?' ':'')+time+' ';
  if(field.value.length+words.length<=field.maxLength)field.setRangeText(words,i,field.selectionEnd,'end');
  field.focus();
};
$('chatForm').onsubmit=async e=>{
  e.preventDefault();
  const text=cleanText($('chatText').value),key=keyText;
  if(!text||!key||!online()||ending||unsent||now()-sentAt<1100)return; // one at a time, one a second: keep the text
  const mine=unsent={text};
  sentAt=now();$('chatText').value='';render();
  try{mine.sealed=await seal(text);}catch{}
  if(unsent!==mine)return; // left, or the connection dropped and it is back in the box
  if(!mine.sealed||!online()||ending)return putBack();
  send({type:'chat',text:mine.sealed});
  setTimeout(()=>{if(unsent===mine&&online())putBack();},10000); // never answered; offline, the reconnect decides
};
$('clearChat').onclick=()=>send({type:'clearChat'});
let renderedQueue=null;
function renderRoom(){
  renderChat();
  $('name').placeholder=host?'Host':'Guest';
  const named=!!myName()&&!renaming;$('nameRow').hidden=named;$('named').hidden=!named;$('myname').textContent=myName();
  const confirming=host&&!ending&&now()<endArmed;
  $('leave').textContent=!host?'Leave':ending?'Ending…':confirming?'End for everyone?':'End Jam';
  $('leave').classList.toggle('confirm',confirming);
  const people=JamRoomAccess.people(state.people||[]);
  JamRoomAccess.render($,people,host,online()&&!ending,state.locked===true,ICON.person);
  $('guestQueue').checked=state.guestQueueOpen!==false;
  $('clearQueue').hidden=!state.queue.length;
  $('clearQueue').disabled=!state.queue.length||!online()||ending;
  if(joined)renderFaces(people);
  $('title').title=$('title').textContent=state.track.title;$('artist').textContent=state.track.artist;linkTrack(state.track.url);showArt(state.track.url);
  $('trackCredit').hidden=!state.track.addedBy;
  $('trackCredit').textContent=state.track.addedBy?'Added by '+state.track.addedBy:'';
  $('dur').textContent=state.track.duration?fmt(state.track.duration):'';
  // Status updates (including the delayed waking check) must not steal keyboard focus.
  const key=[host,state.guestQueueOpen,...state.queue.map(t=>t.id)].join('/');
  if(key===renderedQueue)return;
  renderedQueue=key;
  const q=$('queue');q.replaceChildren();
  $('qcount').textContent=state.queue.length?String(state.queue.length):'';
  state.queue.forEach((t,index)=>{
    const li=document.createElement('li'),span=document.createElement('span'),line=document.createElement('span'),by=document.createElement('small');
    span.className='t';line.className='by';span.title=t.title+' — '+t.artist;span.textContent=t.title;by.textContent=t.artist;line.append(by);span.append(line);li.append(span);
    if(t.addedBy){
      const credit=document.createElement('small');
      credit.textContent='Added by '+t.addedBy;
      span.title+='\n'+credit.textContent;
      line.append(credit);
    }
    if(host){const b=document.createElement('button');b.innerHTML=ICON.play+'<span>Play</span>';b.title='Play now';b.setAttribute('aria-label','Play '+t.title+' now');
      b.onclick=()=>next(t,index);
      const x=document.createElement('button');x.className='icon';x.innerHTML=ICON.remove;x.title='Remove';x.setAttribute('aria-label','Remove '+t.title+' from the queue');
      x.onclick=()=>send({type:'remove',id:t.id});li.append(b,x);}
    q.append(li);
  });
  if(!state.queue.length){const li=document.createElement('li');li.className='empty';li.textContent='Queue is empty';q.append(li);}
}
setInterval(()=>{
  if(!state||!opened||!online())return;
  const p=JamSync.expected(state,now(),offset);
  $('fill').style.width=Math.min(100,100*p/(state.track.duration||1))+'%';$('pos').textContent=fmt(p);
},250);
setInterval(tick,1000);
// A long track load holds the sync tick; keep its interruption status observable.
setInterval(()=>{if(playbackLoading&&state&&joined&&online())player('getState');},1000);
setInterval(()=>{
  // A dropped network can leave the socket looking open: a ping still unanswered 10 s later means start over.
  // (Not "no pong for N s": Chrome runs timers in silent background tabs only once a minute.)
  if(socket?.readyState===1&&lastPing>lastPong&&now()-lastPing>10000)return reconnect();
  if(socket?.readyState===1){lastPing=now();send({type:'ping',sent:lastPing});}
},15000);
// After the extension is updated or removed, this tab keeps running the old copy, still in the room (Chrome doesn't put the new
// copy into open tabs). Step out, keeping the room in the address and the tab's storage, so a reload rejoins with the new one.
setInterval(()=>{
  if(outdated||chrome.runtime?.id)return;
  if(joined)player('pause'); // its sound would double the same room playing in an updated tab
  outdated=true;active=false;const s=socket;socket=null;s?.close();state=null;resetPlayback();render();
},2000);
addEventListener('hashchange',()=>{const r=roomFromHash();if(r&&r!==room){if(host)send({type:'end'});leave();enterRoom(r);}});

document.documentElement.append(rootEl);
const initial=roomFromHash()||sessionStorage.getItem('jam-room');
opened=sessionStorage.getItem('jam-open')==='1'||(!!initial&&sessionStorage.getItem('jam-open')!=='0');
// An invited friend already has one clear next step (Join), so the steps are for everyone else.
if(initial){welcomed();enterRoom(initial);}else{opened=opened||welcome;render();}
})();
