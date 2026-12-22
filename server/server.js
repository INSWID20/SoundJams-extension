// Room server for the SoundCloud Jam extension. Trimmed from the web prototype's server.js:
// the host's extension reports the real SoundCloud player; the server keeps the room's clock.
const http = require('node:http');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {randomUUID} = require('node:crypto');
const {WebSocketServer} = require('ws');
const {roomId,welcome,rememberGuest,removeListener} = require('./room-access');

const EXTENSION_ORIGINS = new Set(['https://soundcloud.com']);
// soundcloud.com/<user>/<this> are profile or listing pages, not tracks.
const NOT_TRACKS = new Set(['tracks','likes','reposts','albums','sets','popular-tracks','followers','following','comments','spotlight']);

// Validates a track coming from a client. Returns a clean copy or null.
function cleanTrack(t){
  if(!t||typeof t!=='object')return null;
  let u;try{u=new URL(t.url);}catch{return null;}
  if(u.protocol!=='https:'||!['soundcloud.com','www.soundcloud.com','m.soundcloud.com'].includes(u.host)||u.username||u.password||!/^\/[\w-]+\/[\w-]+\/?$/.test(u.pathname))return null;
  const path=u.pathname.replace(/\/$/,''),[artist,slug]=path.slice(1).split('/');
  if(NOT_TRACKS.has(slug)||artist==='discover')return null;
  const text=(v,fallback)=>typeof v==='string'&&v.trim()?v.trim().slice(0,200):fallback;
  const d=Number(t.duration);
  return {id:randomUUID(),url:'https://soundcloud.com'+path,title:text(t.title,slug.replaceAll('-',' ')),artist:text(t.artist,artist),duration:Number.isFinite(d)&&d>0&&d<86400?d:0};
}
// SoundCloud's phone app shares on.soundcloud.com/<code> links. Read where that one site redirects to (never another
// site's, never the page itself) and hand back the real address, or null.
async function resolveShort(url){
  let u;try{u=new URL(url);}catch{return null;}
  if(u.host!=='on.soundcloud.com')return null;
  for(let hop=0;hop<3&&u.protocol==='https:'&&u.host==='on.soundcloud.com';hop++){
    const res=await fetch(u,{method:'HEAD',redirect:'manual',signal:AbortSignal.timeout(5000)}).catch(()=>null);
    const to=res?.headers.get('location');if(!to)return null;
    try{u=new URL(to,u);}catch{return null;}
  }
  return u.host==='on.soundcloud.com'?null:u.href;
}
// Tracks the host's tab hands back after a restart keep their ids, so nobody's player restarts the song.
function restoredTrack(t){
  const track=cleanTrack(t);if(!track)return null;
  if(/^[\da-f-]{36}$/.test(t.id))track.id=t.id;
  const addedBy=cleanName(t.addedBy);if(addedBy)track.addedBy=addedBy;
  return track;
}
const seconds=v=>Number.isFinite(v)&&v>=0?v:null;
// A display name: plain text, no control or text-direction characters, at most 20 characters.
const cleanName=v=>typeof v==='string'?v.replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g,'').replace(/(\p{M}{2})\p{M}+/gu,'$1').trim().slice(0,20):'';
const nameOf=s=>s.name||(s.host?'Host':'Guest');

const inviteImage=readFileSync(join(__dirname,'invite-icon.png'));
const publicOrigin=process.env.RENDER_EXTERNAL_URL||'https://soundcloud-jam-server.onrender.com';
function serveInvite(res,id){
  const room=rooms.get(id);
  const target=room&&new URL(room.track.url);
  if(target)target.hash='jam='+id;
  const title='Join a SoundJams session';
  const description='You’re invited to listen to SoundCloud together and share a live queue.';
  res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});
  res.end(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<meta property="og:type" content="website"><meta property="og:site_name" content="SoundJams">
<meta property="og:title" content="${title}"><meta property="og:description" content="${description}">
<meta property="og:image" content="${publicOrigin}/invite-icon.png"><meta property="og:image:alt" content="SoundJams">
<meta name="twitter:card" content="summary">
<style>
body{margin:0;min-height:100svh;display:grid;place-items:center;background:#18151a;color:#f8f1f7;font:16px system-ui}
main{width:min(30rem,calc(100% - 3rem));text-align:center}
p{color:#d0c1ce;line-height:1.55}
a{display:inline-block;padding:.8rem 1.25rem;border-radius:2rem;background:#763462;color:white;font-weight:650}
details{margin:1rem auto;text-align:left;max-width:24rem}
summary{cursor:pointer}
details a{background:none;padding:0;text-decoration:underline}
</style></head><body><main>
<img src="/invite-icon.png" width="80" height="80" alt="">
<h1>${title}</h1>
${target?`<p>${description}</p><a href="${target.href}">Open Jam on SoundCloud</a>
<p>On a phone? Open this link on a computer to join.</p>
<details><summary>Need to install SoundJams?</summary>
<ol><li>Download and unzip the <a href="https://github.com/INSWID20/SoundJams-extension/archive/refs/heads/main.zip" target="_blank" rel="noopener">SoundJams ZIP</a>.</li>
<li>In Chrome, Edge, or Brave, open Extensions, turn on Developer mode, then choose Load unpacked and select the extracted <code>extension</code> folder.</li>
<li>Return to this invite and select Open Jam on SoundCloud.</li></ol></details>`:'<p>This Jam has ended. Ask the host for a new invite.</p>'}
</main></body></html>`);
}

const server=http.createServer((req,res)=>{
  if(req.url==='/health')return res.end('ok');
  if(req.method==='GET'){
    if(req.url==='/invite-icon.png'){
      res.writeHead(200,{'Content-Type':'image/png','Cache-Control':'public, max-age=86400'});
      return res.end(inviteImage);
    }
    const invite=/^\/join\/([\da-f-]{36})$/i.exec(req.url.split('?')[0]);
    if(invite)return serveInvite(res,invite[1]);
  }
  res.writeHead(404);res.end();
});
const rooms=new Map(),connections=new Map(); // open connections per visitor address
// Big enough for a host's tab to hand back a full 40-track queue.
const ws=new WebSocketServer({server,maxPayload:65536});
// Where this listener's chat starts. Kept by listener id, so a reload doesn't lose what they had already seen.
function joinChat(r,s){
  if(r.since.has(s.listenerId))return;
  r.since.set(s.listenerId,s.host?0:r.said);
  if(r.since.size>512)r.since.delete(r.since.keys().next().value);
}
function position(r){
  const p=r.position+(r.playing?(Date.now()-r.anchor)/1000:0);
  return r.track.duration?Math.min(r.track.duration,p):p;
}
function anchor(r,p){r.position=r.track.duration?Math.min(r.track.duration,p):p;r.anchor=Date.now();}
const members=r=>[...r.peers].filter(s=>!s.preview);
function broadcast(r,only){
  const active=members(r);
  r.peak=Math.max(r.peak,active.length);
  const people=active.map(s=>({id:s.canHost?s.listenerId:undefined,listenerId:s.listenerId,name:nameOf(s),host:!!s.host,avatar:s.avatar}));
  const state={type:'state',track:r.track,queue:r.queue,playing:r.playing,position:position(r),at:Date.now(),listeners:active.length,hostOnline:active.some(s=>s.host),guestQueueOpen:r.guestQueueOpen,locked:r.locked,people};
  // An invite preview sees no chat, and each listener only what was said since they joined.
  for(const s of only?[only]:r.peers)s.send(JSON.stringify(s.preview?state:{...state,chat:r.chat.filter(line=>line.n>r.since.get(s.listenerId))}));
}
ws.on('connection',(s,req)=>{
  // ws emits 'error' for a bad frame (e.g. over maxPayload); without a listener that crashes the server. ws closes the socket itself.
  s.on('error',()=>{});
  if(req.headers.origin){
    let ok=false;
    try{const o=new URL(req.headers.origin);ok=EXTENSION_ORIGINS.has(o.origin)||o.host===req.headers.host;}catch{}
    if(!ok)return s.close(1008);
  }
  // Per-visitor limits, so one script can't fill every room slot or the server's memory.
  // On Render, Cloudflare sets CF-Connecting-IP and refuses requests that bring their own (checked live 2026-12-19);
  // X-Forwarded-For can be faked. Without Cloudflare (local runs) the socket's own address is used.
  // shortcut: a household or dorm shares one address; 3 Jams and 10 tabs at once is plenty for friends, raise if it bites.
  const addr=s.addr=String(req.headers['cf-connecting-ip']||req.socket.remoteAddress);
  if((connections.get(addr)||0)>=10)return s.close(1008);
  connections.set(addr,(connections.get(addr)||0)+1);
  s.on('close',()=>{const n=connections.get(addr)-1;if(n>0)connections.set(addr,n);else connections.delete(addr);});
  let r,burst=0,last=Date.now(),hypeAt=0,chatAt=0,lookingUp=false;s.seen=Date.now();
  s.on('pong',()=>{s.seen=Date.now();});
  const error=(message,code)=>s.send(JSON.stringify({type:'error',message,code}));
  s.on('message',raw=>{
    s.seen=Date.now();
    if(Date.now()-last>1000){burst=0;last=Date.now();}
    if(++burst>40)return s.close(1008);
    let m;try{m=JSON.parse(raw);}catch{return;}if(!m||typeof m!=='object')return;
    if(m.type==='ping')return s.send(JSON.stringify({type:'pong',sent:m.sent,at:Date.now()}));
    if(r&&!r.peers.has(s))return;
    if(!r){
      if(m.type!=='enter')return;
      if(m.room){
        r=rooms.get(m.room);
        if(!r&&m.roomAccess===true&&(typeof m.resume==='string'||typeof m.key==='string')){
          r=[...rooms.values()].find(room=>m.key===room.key||room.guests.has(m.resume));
        }
      }
      const restoring=!r&&typeof m.restore==='string'&&roomId(m.restore)===m.room;
      if(m.room&&!r&&!restoring)return error('This Jam has ended. Ask the host for a new link.','gone');
      if(!r){
        if(rooms.size>=1000)return error('Too many Jams right now. Try again later.');
        if([...rooms.values()].filter(x=>x.owner===s.addr).length>=3)return error('You already have 3 Jams open. End one before starting another.');
        const track=restoring?restoredTrack(m.track):cleanTrack(m.track);
        if(!track)return error('Open a SoundCloud track before starting a Jam.');
        const restore=restoring?m.restore:randomUUID();
        r={id:roomId(restore),restore,key:randomUUID(),track,queue:[],chat:[],said:0,talk:new Map(),since:new Map(),guestQueueOpen:true,locked:false,guests:new Map(),position:0,anchor:Date.now(),playing:!!m.playing,peers:new Set(),created:Date.now(),peak:0,owner:s.addr};
        if(restoring){
          if(Array.isArray(m.queue))r.queue=m.queue.slice(0,40).map(restoredTrack).filter(Boolean);
          r.guestQueueOpen=m.guestQueueOpen!==false;r.locked=m.locked===true;
        }
        anchor(r,seconds(m.position)??0);
        rooms.set(r.id,r);s.host=true;
      }
      s.host=!!s.host||m.key===r.key;
      const resumed=!s.host&&m.roomAccess===true&&r.guests.get(m.resume);
      if(r.locked&&!s.host&&!resumed){r=null;return error('This Jam is locked. Ask the host to unlock it.','locked');}
      s.name=cleanName(m.name);
      s.listenerId=resumed||randomUUID();
      s.roomAccess=m.roomAccess===true;
      if(resumed){s.resumeToken=m.resume;s.synced=m.synced===true;}
      s.canHost=m.canHost===true;
      // Older clients don't distinguish previews. New guests opt in on Join.
      s.preview=!s.host&&!resumed&&m.preview===true;
      r.peers.add(s);
      // One tab per person: the newest wins. A duplicated host tab copies the host key, and two hosts would fight.
      for(const peer of r.peers)if(peer!==s&&(s.host?peer.host&&peer.roomAccess:resumed&&peer.resumeToken===s.resumeToken&&!peer.host)){
        r.peers.delete(peer);
        peer.send(JSON.stringify({type:'replaced'}));
        peer.close(4001);
      }
      if(!s.host&&!s.preview)r.hadGuest=true;
      rememberGuest(r,s);
      if(!s.preview)joinChat(r,s);
      s.send(JSON.stringify({...welcome(r,s),me:s.listenerId}));
      if(s.preview)return broadcast(r,s);
    }else if(s.preview){
      if(m.type!=='join'||!rooms.has(r.id))return;
      if(r.locked){
        r.peers.delete(s);
        error('This Jam is locked. Ask the host to unlock it.','locked');
        return s.close();
      }
      s.preview=false;r.hadGuest=true;s.name=cleanName(m.name);joinChat(r,s);
      if(rememberGuest(r,s))s.send(JSON.stringify({...welcome(r,s),me:s.listenerId}));
    }else if(m.type==='synced'){
      const active=members(r);
      if(s.host||s.synced||m.track!==r.track.id||!r.playing||!active.some(p=>p.host))return;
      s.synced=true;
      const arrival={type:'arrival',name:nameOf(s),index:active.indexOf(s)};
      for(const listener of active)listener.send(JSON.stringify({...arrival,self:listener===s}));
      return;
    }else if(m.type==='name'){
      s.name=cleanName(m.name);
    }else if(m.type==='avatar'){
      // Only a public SoundCloud filename, or the built-in signed-in placeholder.
      const avatar=typeof m.avatar==='string'&&/^(?:default|avatars-[\w-]{1,180}\.(?:jpe?g|png|webp|avif))$/i.test(m.avatar)?m.avatar:undefined;
      if(s.avatar===avatar)return;
      s.avatar=avatar;
    }else if(m.type==='add'){
      if(!s.host&&!r.guestQueueOpen)return error('The host has paused guest queueing.');
      const addedBy=nameOf(s);
      if(r.queue.length>=40){
        if(m.direct===true)return s.send(JSON.stringify({type:'full',url:m.url}));
        return error('The queue is full.');
      }
      if(typeof m.url==='string'&&m.url.startsWith('https://on.soundcloud.com/')){
        if(lookingUp)return error('Still opening your last link. Try again in a moment.');
        lookingUp=true;
        const room=r,queue=r.queue;
        return resolveShort(m.url).then(url=>{
          lookingUp=false;
          const track=url&&cleanTrack({url,title:m.title,artist:m.artist});
          if(!track)return error('That SoundCloud link doesn’t open a track.');
          if(!rooms.has(room.id)||!room.peers.has(s)||room.queue!==queue)return;
          if(!s.host&&!room.guestQueueOpen)return error('The host has paused guest queueing.');
          if(room.queue.length>=40)return error('The queue is full.');
          room.queue.push({...track,addedBy});broadcast(room);
        });
      }
      const track=cleanTrack({url:m.url,title:m.title,artist:m.artist});
      if(!track)return error('Use a soundcloud.com/artist/track link.');
      r.queue.push({...track,addedBy});
      if(m.direct===true)s.send(JSON.stringify({type:'added',url:track.url}));
    }else if(m.type==='hype'){
      // Hype makes every listener's pill burst, without saying who. A small message of its own, not the room's state; one a second per person.
      if(Date.now()-hypeAt<1000)return;hypeAt=Date.now();
      const data=JSON.stringify(m.big===true?{type:'hype',big:true}:{type:'hype'});
      for(const p of members(r))p.send(data);
      return;
    }else if(m.type==='chat'){
      // One message a second per person; the room keeps the last 50.
      // Encrypted in the sender's browser with a key from the invite link, which never reaches this server.
      const text=m.text;
      if(typeof text!=='string'||!/^[\w-]{39,1200}$/.test(text)||Date.now()-chatAt<1000)return;chatAt=Date.now();
      // And five in five seconds per address, so extra tabs or reconnecting don't get round the limit.
      const recent=(r.talk.get(s.addr)||[]).filter(t=>chatAt-t<5000);
      if(recent.length>=5)return error('Slow down a little: that message wasn’t sent.');
      r.talk.set(s.addr,[...recent,chatAt]);
      r.chat.push({n:++r.said,from:s.listenerId,name:nameOf(s),host:s.host||undefined,avatar:s.avatar,text});
      if(r.chat.length>50)r.chat.shift();
    }else if(s.host){
      if(m.type==='lock'&&typeof m.locked==='boolean')r.locked=m.locked;
      else if(m.type==='removeListener'){
        if(!removeListener(rooms,r,m.id))return error('That listener has already left.');
        r.chat=r.chat.filter(line=>line.from!==m.id); // their messages go with them
      }
      else if(m.type==='transfer'){
        const target=members(r).find(p=>p.listenerId===m.id&&p.canHost&&!p.host&&p.readyState===1);
        if(!target)return error('That listener is no longer available to host.');
        r.key=randomUUID();
        for(const peer of r.peers){
          const wasHost=peer.host;
          peer.host=peer===target;
          if(wasHost){
            peer.send(JSON.stringify({type:'role',host:false,name:nameOf(target),resume:rememberGuest(r,peer)}));
          }
        }
        target.send(JSON.stringify({type:'role',host:true,key:r.key,restore:r.restore}));
      }
      else if(m.type==='guestQueue'&&typeof m.open==='boolean')r.guestQueueOpen=m.open;
      else if(m.type==='clearQueue')r.queue=[];
      else if(m.type==='clearChat')r.chat=[];
      else if(m.type==='deleteChat')r.chat=r.chat.filter(line=>line.n!==m.n);
      else if(m.type==='play'){anchor(r,seconds(m.position)??position(r));r.playing=!!m.value;}
      else if(m.type==='seek'&&seconds(m.value)!==null)anchor(r,m.value);
      else if(m.type==='next'){
        // Older extensions only send an index. Never substitute another track for a stale id.
        const i=m.id===undefined?m.index:r.queue.findIndex(t=>t.id===m.id);
        if(!Number.isInteger(i)||!r.queue[i])return;
        r.track=r.queue.splice(i,1)[0];anchor(r,0);
      }
      // The host ends the Jam for everyone; without this, guests sit in a paused room until it expires.
      else if(m.type==='end'){const bye=JSON.stringify({type:'ended'});for(const p of r.peers)p.send(bye);r.peers.clear();rooms.delete(r.id);ended(r,Date.now());return;}
      else if(m.type==='remove'){const i=r.queue.findIndex(t=>t.id===m.id);if(i<0)return;r.queue.splice(i,1);}
      else if(m.type==='track'){
        const track=cleanTrack(m);if(!track)return error('That track cannot be shared.');
        // Same track again: only fill in what the player learned (duration), keep its id.
        if(track.url===r.track.url){if(track.duration)r.track.duration=track.duration;}
        else{r.track=track;r.playing=!!m.playing;anchor(r,seconds(m.position)??0);}
      }
      else return;
    }else return;
    broadcast(r);
  });
  s.on('close',()=>{if(!r||!r.peers.delete(s)||s.preview)return;// A host that reloaded has a new connection already: only pause when no host is left.
    if(s.host&&![...r.peers].some(p=>p.host)){anchor(r,position(r));r.playing=false;}r.lastLeft=Date.now();broadcast(r);});
});
// Empty rooms expire after 10 min, or 1 min if no guest ever joined (stops room-slot flooding).
function expire(now=Date.now()){
  for(const [id,r] of rooms)if(!members(r).length&&now-r.lastLeft>(r.hadGuest?600000:60000)){
    rooms.delete(id);ended(r,r.lastLeft);
    for(const p of r.peers)p.send(JSON.stringify({type:'ended'}));
    r.peers.clear();
  }
}
// Usage counts, nothing that identifies anyone (docs/PRIVACY.md). Read them in Render's log search for "stats ".
// shortcut: only as long as Render keeps logs; move to a small stored daily count if they're needed for longer.
function ended(r,at){console.log(`stats jam_ended peak=${r.peak} minutes=${Math.round((at-r.created)/60000)}`);}
setInterval(expire,10000).unref();
// A laptop that sleeps or loses Wi-Fi never closes its connection. Every 15 s the server pings each connection (the
// browser answers by itself, even in a background tab whose timers Chrome slows down); silent for 45 s means gone.
function sweep(now=Date.now()){for(const c of ws.clients){if(now-c.seen>45000)c.terminate();else c.ping();}}
setInterval(sweep,15000).unref();

if(require.main===module)server.listen(process.env.PORT||3000,'0.0.0.0');
module.exports={server,cleanTrack,cleanName,resolveShort,rooms,expire,sweep};
