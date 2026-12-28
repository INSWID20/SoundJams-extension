const test=require('node:test');
const assert=require('node:assert/strict');
const WebSocket=require('ws');
const {server,cleanTrack,cleanName,resolveShort,rooms,expire,sweep}=require('./server');

const TRACK={url:'https://soundcloud.com/marckinchen/lana-del-rey-blue-jeans-mk-dark-blue-dub',title:'Blue Jeans (MK Dark Blue Dub)',artist:'MK',duration:377};
let url;
test.before(()=>new Promise(r=>server.listen(0,'127.0.0.1',()=>{url='ws://127.0.0.1:'+server.address().port;r();})));
test.after(()=>server.close());

// A client whose messages can be awaited in order, by type.
// Each client gets its own visitor address (as Cloudflare would set it) unless a test shares one on purpose.
function client(origin='https://soundcloud.com',addr='test-'+Math.random()){
  const s=new WebSocket(url,{origin,headers:{'cf-connecting-ip':addr}}),inbox=[],waiters=[];
  s.on('message',d=>{inbox.push(JSON.parse(d));flush();});
  function flush(){for(const w of [...waiters]){const i=inbox.findIndex(m=>m.type===w.type);if(i>=0){waiters.splice(waiters.indexOf(w),1);w.resolve(inbox.splice(i,1)[0]);}}}
  return{
    s,inbox,
    open:()=>new Promise((res,rej)=>{s.once('open',res);s.once('error',rej);}),
    send:m=>s.send(JSON.stringify(m)),
    next:type=>new Promise((resolve,reject)=>{waiters.push({type,resolve});flush();setTimeout(()=>reject(new Error('no '+type)),2000);}),
    closed:()=>new Promise(res=>s.once('close',code=>res(code))),
  };
}
const welcomeRoomPeers=w=>rooms.get(w.room).peers;
const peopleWithoutIds=state=>state.people.map(({listenerId,...person})=>person);
async function hostRoom(extra={},addr){
  const h=client(undefined,addr);await h.open();
  h.send({type:'enter',track:TRACK,playing:true,position:30,...extra});
  const welcome=await h.next('welcome');const state=await h.next('state');
  return{h,welcome,state};
}

test('cleanTrack accepts only soundcloud.com/artist/track links',()=>{
  assert.equal(cleanTrack({url:'https://m.soundcloud.com/artist/song'}).url,'https://soundcloud.com/artist/song','mobile links become normal ones');
  assert.equal(cleanTrack({url:TRACK.url+'/'}).url,TRACK.url);
  assert.equal(cleanTrack({url:'https://soundcloud.com/a/b'}).title,'b');
  for(const bad of ['http://soundcloud.com/a/b','https://evil.com/a/b','https://soundcloud.com/a','https://soundcloud.com/a/b/c','https://x:y@soundcloud.com/a/b','nope'])
    assert.equal(cleanTrack({url:bad}),null,bad);
  for(const page of ['tracks','likes','reposts','albums','sets','popular-tracks','followers','following','comments','spotlight'])
    assert.equal(cleanTrack({url:'https://soundcloud.com/someone/'+page}),null,page+' is a profile page, not a track');
  assert.equal(cleanTrack({url:'https://soundcloud.com/discover/sets'}),null);
  assert.equal(cleanTrack({...TRACK,duration:-5}).duration,0);
  assert.equal(cleanTrack({...TRACK,title:'x'.repeat(500)}).title.length,200);
});

test('branded invite previews link to the active Jam and handle ended rooms',async t=>{
  const {h,welcome}=await hostRoom();
  t.after(()=>h.s.terminate());
  const origin=url.replace('ws:','http:');
  const invite=origin+'/join/'+welcome.room;
  const response=await fetch(invite+'?source=chat');
  assert.equal(response.status,200);
  assert.equal(response.headers.get('cache-control'),'no-store');
  const page=await response.text();
  assert.ok(page.includes('property="og:title" content="Join a SoundJams session"'));
  assert.ok(page.includes('href="'+TRACK.url+'#jam='+welcome.room+'"'));
  assert.match(page,/works on a computer/);
  assert.ok(page.includes('https://chromewebstore.google.com/detail/soundjams/kcbdobeeflkjamigkedmcimlkleebmij'),'people without the extension get the store');
  assert.ok(page.includes("/^#k=([\\w-]{22})$/"),'the chat key pattern survives the template');
  const image=await fetch(origin+'/invite-icon.png');
  assert.equal(image.headers.get('content-type'),'image/png');
  assert.ok((await image.arrayBuffer()).byteLength>0);
  h.send({type:'end'});
  await h.next('ended');
  const ended=await (await fetch(invite)).text();
  assert.match(ended,/This Jam has ended/);
  assert.doesNotMatch(ended,/Open Jam on SoundCloud/);
});

test('rejects other websites, allows soundcloud.com',async()=>{
  const bad=client('https://evil.example');
  assert.equal(await bad.closed(),1008);
  const ok=client();await ok.open();ok.s.close();
});

test('host creates a room from the track it is playing',async()=>{
  const {h,welcome,state}=await hostRoom();
  assert.equal(welcome.host,true);assert.ok(welcome.key);
  assert.equal(state.track.url,TRACK.url);assert.equal(state.playing,true);
  assert.ok(state.position>=30&&state.position<31);
  h.s.close();
});

test('starting a Jam without a valid track fails',async()=>{
  const h=client();await h.open();
  h.send({type:'enter',track:{url:'https://example.com/a/b'}});
  assert.match((await h.next('error')).message,/Open a SoundCloud track/);
  h.s.close();
});

test('guests follow the host; guest transport commands are ignored',async()=>{
  const {h,welcome}=await hostRoom();
  const g=client();await g.open();
  g.send({type:'enter',room:welcome.room});
  assert.equal((await g.next('welcome')).host,false);
  await g.next('state');await h.next('state');
  g.send({type:'seek',value:200});g.send({type:'play',value:false});
  h.send({type:'seek',value:100});
  const s=await g.next('state');
  assert.ok(s.position>=100&&s.position<101,'guest sees host seek, not its own');
  h.send({type:'play',value:false,position:150});
  const paused=await g.next('state');
  assert.equal(paused.playing,false);assert.equal(paused.position,150);
  h.s.close();g.s.close();
});

test('queue credits use the submitting listener’s Jam name for each copy',async()=>{
  const {h,welcome}=await hostRoom({name:'Alex'});
  const g=client();await g.open();g.send({type:'enter',room:welcome.room,name:'Ana'});
  await g.next('state');await h.next('state');
  g.send({type:'add',url:TRACK.url,direct:true,addedBy:'Alex'});
  assert.equal((await h.next('state')).queue[0].addedBy,'Ana');
  await g.next('state');
  h.send({type:'add',url:TRACK.url});
  assert.deepEqual((await g.next('state')).queue.map(t=>t.addedBy),['Ana','Alex']);
  g.s.close();h.s.close();
});

test('host transfer rotates the key and hands over room controls without restarting playback',async t=>{
  const {h,welcome,state}=await hostRoom({name:'Alex',roomAccess:true});
  const guest=client();
  t.after(()=>{for(const p of [h,guest])p.s.terminate();});
  await guest.open();
  guest.send({type:'enter',room:welcome.room,name:'Ana',canHost:true});
  const joined=await guest.next('state');
  await h.next('state');
  const target=joined.people.find(p=>p.name==='Ana');
  h.send({type:'add',url:TRACK.url});
  await h.next('state');await guest.next('state');
  h.send({type:'transfer',id:target.id});
  const demoted=await h.next('role');
  assert.equal(demoted.host,false);
  assert.ok(demoted.resume);
  const promoted=await guest.next('role');
  assert.equal(promoted.host,true);
  assert.notEqual(promoted.key,welcome.key);
  const handedOver=await guest.next('state');
  await h.next('state');
  assert.equal(handedOver.track.id,state.track.id);
  assert.ok(handedOver.playing&&handedOver.position>=state.position);
  assert.equal(handedOver.queue.length,1);
  h.send({type:'clearQueue'});
  guest.send({type:'guestQueue',open:false});
  const locked=await h.next('state');
  await guest.next('state');
  assert.equal(locked.guestQueueOpen,false);
  assert.equal(locked.queue.length,1);
  h.send({type:'add',url:TRACK.url});
  assert.match((await h.next('error')).message,/paused guest queueing/);
  guest.send({type:'clearQueue'});
  assert.equal((await guest.next('state')).queue.length,0);
  const stale=client();
  await stale.open();
  t.after(()=>stale.s.terminate());
  stale.send({type:'enter',room:welcome.room,key:welcome.key});
  assert.equal((await stale.next('welcome')).host,false);
});

test('lock preserves a guest seat and removal rotates the invite for old and new clients',async t=>{
  const {h,welcome,state}=await hostRoom({roomAccess:true});
  const clients=[h];
  t.after(()=>clients.forEach(peer=>peer.s.terminate()));
  const connect=async message=>{
    const peer=client();clients.push(peer);await peer.open();
    peer.send({type:'enter',room:welcome.room,...message});
    return peer;
  };
  const waitState=async(peer,predicate)=>{
    for(let i=0;i<10;i++){
      const snapshot=await peer.next('state');
      if(predicate(snapshot))return snapshot;
    }
    throw Error('Expected room state did not arrive');
  };
  const old=await connect({name:'Old client'});
  await old.next('welcome');
  const survivor=await connect({name:'Surviving guest',roomAccess:true});
  const survivorSeat=(await survivor.next('welcome')).resume;
  const guest=await connect({name:'Guest with seat',roomAccess:true,preview:true});
  assert.equal((await guest.next('welcome')).resume,undefined);
  guest.send({type:'join',name:'Guest with seat'});
  const {resume}=await guest.next('welcome');
  assert.ok(resume);
  const preview=await connect({roomAccess:true,preview:true});
  await preview.next('welcome');
  h.send({type:'lock',locked:true});
  const locked=await waitState(h,s=>s.locked);
  assert.equal(locked.listeners,4);
  preview.send({type:'join'});
  assert.equal((await preview.next('error')).code,'locked');
  assert.match((await (await connect({})).next('error')).message,/locked/);
  const resumed=await connect({name:'Guest with seat',roomAccess:true,resume});
  assert.equal((await resumed.next('welcome')).resume,resume);
  assert.equal((await resumed.next('state')).listeners,4);
  await guest.next('replaced');
  const victim=locked.people.find(p=>p.name==='Guest with seat').listenerId;
  h.send({type:'removeListener',id:victim});
  await resumed.next('removed');
  const rotated=await h.next('welcome');
  assert.notEqual(rotated.room,welcome.room);
  assert.equal(rotated.key,welcome.key);
  assert.equal((await old.next('welcome')).room,rotated.room);
  const after=await waitState(old,s=>s.listeners===3&&s.locked);
  assert.equal(after.track.id,state.track.id);
  assert.ok(after.playing);
  assert.match((await (await connect({})).next('error')).message,/ended/);
  const revoked=await connect({room:rotated.room,roomAccess:true,resume});
  assert.match((await revoked.next('error')).message,/locked/);
  const restored=await connect({roomAccess:true,resume:survivorSeat});
  assert.equal((await restored.next('welcome')).room,rotated.room);
  const link=await fetch(url.replace('ws:','http:')+'/join/'+welcome.room);
  assert.match(await link.text(),/This Jam has ended/);
  h.send({type:'lock',locked:false});
  await waitState(h,s=>!s.locked&&s.listeners===3);
  const oldRejoin=await connect({room:rotated.room});
  assert.equal((await oldRejoin.next('welcome')).room,rotated.room);
});

test('host track change, same-track duration update, queue and next',async()=>{
  const {h}=await hostRoom({track:{...TRACK,duration:0}});
  h.send({type:'track',...TRACK});
  const updated=await h.next('state');
  assert.equal(updated.track.duration,377);
  h.send({type:'track',...TRACK,duration:380});
  const same=await h.next('state');
  assert.equal(same.track.id,updated.track.id,'same url keeps id');

  h.send({type:'add',url:'https://soundcloud.com/cloonee/cloonee-catch-me-in-amsterdam-ft-sirolf-1'});
  assert.equal((await h.next('state')).queue.length,1);
  h.send({type:'add',url:'https://soundcloud.com/x/c1b3faf8-7e0f',title:'Real Title',artist:'Real Artist'});
  const titled=(await h.next('state')).queue[1];
  assert.equal(titled.title,'Real Title');assert.equal(titled.artist,'Real Artist');
  h.send({type:'add',url:'https://evil.com/a/b'});
  assert.match((await h.next('error')).message,/soundcloud.com/);
  h.send({type:'next',index:0});
  const n=await h.next('state');
  assert.equal(n.track.artist,'cloonee');assert.equal(n.queue.length,1);assert.ok(n.position<1);

  h.send({type:'track',url:'https://soundcloud.com/a/b',title:'B',artist:'A',duration:60,playing:true,position:5});
  const t=await h.next('state');
  assert.equal(t.track.title,'B');assert.ok(t.position>=5&&t.position<6);
  h.s.close();
});

test('hype reaches everyone in the room without saying who, one a second per person',async()=>{
  const {h,welcome}=await hostRoom({name:'Alex'});
  const g=client();await g.open();g.send({type:'enter',room:welcome.room,name:'Ana'});await g.next('state');await h.next('state');
  g.send({type:'hype'});g.send({type:'hype'});g.send({type:'hype'});
  assert.deepEqual(await h.next('hype'),{type:'hype'},'no name');await g.next('hype'); // the sender sees it too
  h.send({type:'ping',sent:1});await h.next('pong');
  assert.equal(h.inbox.filter(m=>m.type==='hype').length,0,'extra hypes within a second are dropped');
  h.send({type:'hype',big:true,name:'Alex'});
  assert.deepEqual(await g.next('hype'),{type:'hype',big:true});
  assert.deepEqual(await h.next('hype'),{type:'hype',big:true});
  g.s.close();h.s.close();
});

test('host leaving pauses the room; host key restores control',async()=>{
  const {h,welcome}=await hostRoom();
  const g=client();await g.open();
  g.send({type:'enter',room:welcome.room});await g.next('state');
  h.s.close();
  const s=await g.next('state');
  assert.equal(s.playing,false);assert.equal(s.hostOnline,false);
  const back=client();await back.open();
  back.send({type:'enter',room:welcome.room,key:welcome.key});
  assert.equal((await back.next('welcome')).host,true);
  back.s.close();g.s.close();
});

test('an old host connection closing after the host reconnected keeps the room playing',async()=>{
  const {h,welcome}=await hostRoom();
  const g=client();await g.open();
  g.send({type:'enter',room:welcome.room});await g.next('state');
  const back=client();await back.open();
  back.send({type:'enter',room:welcome.room,key:welcome.key});await back.next('welcome');
  await g.next('state');
  h.s.close();
  const s=await g.next('state');
  assert.equal(s.playing,true);assert.equal(s.hostOnline,true);
  back.s.close();g.s.close();
});

test('a duplicated host tab replaces the first one, so a room never has two hosts',async t=>{
  const {h,welcome}=await hostRoom({roomAccess:true});
  const g=client();await g.open();g.send({type:'enter',room:welcome.room});await g.next('state');
  const copy=client();await copy.open();t.after(()=>{for(const p of [h,g,copy])p.s.terminate();});
  copy.send({type:'enter',room:welcome.room,key:welcome.key,roomAccess:true});
  assert.equal((await copy.next('welcome')).host,true);
  await h.next('replaced');
  const s=await g.next('state');
  assert.deepEqual([s.people.filter(p=>p.host).length,s.listeners,s.playing],[1,2,true]);
});

test('after a restart only the host’s tab can reopen the Jam, with its invite, tracks and settings',async t=>{
  const {h,welcome}=await hostRoom({roomAccess:true});
  const peers=[h];t.after(()=>peers.forEach(p=>p.s.terminate()));
  const enter=async m=>{const p=client();peers.push(p);await p.open();p.send({type:'enter',room:welcome.room,roomAccess:true,...m});return p;};
  const seat=(await (await enter({name:'Ana'})).next('welcome'));
  assert.equal(seat.restore,undefined,'guests never get the secret');
  await h.next('state');
  h.send({type:'add',url:'https://soundcloud.com/artist/two',title:'Two'});
  const before=await h.next('state');
  rooms.clear(); // what a restart does
  const saved={track:before.track,queue:[...before.queue,{url:'https://evil.com/a/b'}],playing:true,position:70,guestQueueOpen:false};
  assert.equal((await (await enter({resume:seat.resume})).next('error')).code,'gone');
  assert.equal((await (await enter({...saved,restore:welcome.room})).next('error')).code,'gone','the invite code is not enough');
  assert.equal(rooms.size,0);
  const back=await enter({...saved,restore:welcome.restore});
  const again=await back.next('welcome'),state=await back.next('state');
  assert.deepEqual([again.host,again.room],[true,welcome.room]);
  assert.deepEqual([state.track.id,state.queue,state.playing,state.guestQueueOpen],[before.track.id,before.queue,true,false]);
  assert.ok(state.position>=70&&state.position<72);
  const guest=await enter({resume:seat.resume,name:'Ana'});
  assert.equal((await guest.next('welcome')).host,false);
  assert.equal((await guest.next('state')).listeners,2);
});

test('a full queue of long titles fits in one restore message',async t=>{
  const {h,welcome,state}=await hostRoom({roomAccess:true});const back=client();
  t.after(()=>{h.s.terminate();back.s.terminate();});
  rooms.clear();await back.open();
  const long=i=>({id:'00000000-0000-4000-8000-0000000000'+(10+i),url:'https://soundcloud.com/artist/'+'x'.repeat(250)+i,title:'題'.repeat(200),artist:'名'.repeat(200),addedBy:'名'.repeat(20)});
  back.send({type:'enter',room:welcome.room,roomAccess:true,restore:welcome.restore,track:state.track,queue:Array.from({length:40},(_,i)=>long(i))});
  assert.equal((await back.next('state')).queue.length,40);
});

test('after someone is removed, everyone who stays still knows which listener they are',async t=>{
  const {h,welcome}=await hostRoom({roomAccess:true}),all=[h];t.after(()=>all.forEach(c=>c.s.terminate()));
  const join=async name=>{const c=client();all.push(c);await c.open();c.send({type:'enter',room:welcome.room,name,roomAccess:true});return{c,me:(await c.next('welcome')).me};};
  const stays=await join('Ana'),goes=await join('Bo');
  h.send({type:'removeListener',id:goes.me});await goes.c.next('removed');
  assert.equal((await stays.c.next('welcome')).me,stays.me);
  assert.equal((await h.next('welcome')).me,welcome.me);
});

test('a Jam takes 50 newcomers, and at most 60 with listeners coming back',async t=>{
  const {h,welcome}=await hostRoom({roomAccess:true}),peers=rooms.get(welcome.room).peers;
  const enter=async extra=>{const c=client();t.after(()=>c.s.terminate());await c.open();c.send({type:'enter',room:welcome.room,roomAccess:true,...extra});return c;};
  t.after(()=>h.s.terminate());
  const first=await enter(),{resume}=await first.next('welcome');
  first.s.close();
  for(let i=0;i<100&&peers.size>1;i++)await new Promise(r=>setTimeout(r,10));
  const stand={send(){},preview:true,close(){}};for(let i=peers.size;i<50;i++)peers.add({...stand});
  assert.match((await (await enter()).next('error')).message,/full/);
  assert.equal((await (await enter({resume})).next('welcome')).host,false);
  assert.equal(peers.size,51);
  while(peers.size<60)peers.add({...stand});
  assert.equal((await (await enter({resume})).next('welcome')).host,false,'a reload replaces its own connection');
  assert.equal(peers.size,60);
  rooms.get(welcome.room).guests.set('other-seat','someone');
  assert.match((await (await enter({resume:'other-seat'})).next('error')).message,/full/);
  assert.equal(peers.size,60);
});

test('phone links are looked up one at a time per listener',async t=>{
  const real=global.fetch;let asked=0,answer;
  global.fetch=()=>{asked++;return new Promise(r=>{answer=()=>r({headers:{get:()=>'https://soundcloud.com/a/b'}});});};
  t.after(()=>{global.fetch=real;});
  const {h}=await hostRoom();t.after(()=>h.s.terminate());
  for(let i=0;i<5;i++)h.send({type:'add',url:'https://on.soundcloud.com/x'+i});
  assert.match((await h.next('error')).message,/last link/);
  assert.equal(asked,1);
  answer();assert.equal((await h.next('state')).queue.length,1);
  h.send({type:'add',url:'https://on.soundcloud.com/again'});h.send({type:'ping',sent:1});await h.next('pong');
  assert.equal(asked,2,'free again once answered');
  answer();await h.next('state');
});

test('empty rooms expire after 1 min without guests, 10 min with',async()=>{
  const solo=await hostRoom();
  const {h,welcome}=await hostRoom();
  const g=client();await g.open();
  g.send({type:'enter',room:welcome.room});await g.next('state');
  const closes=[solo.h,h,g].map(c=>{const p=c.closed();c.s.close();return p;});
  await Promise.all(closes);await new Promise(r=>setTimeout(r,50));
  expire(Date.now()+61000);
  assert.equal(rooms.has(solo.welcome.room),false,'host-only room gone after 1 min');
  assert.equal(rooms.has(welcome.room),true,'room that had a guest stays');
  expire(Date.now()+601000);
  assert.equal(rooms.has(welcome.room),false);
});

test('joining an unknown room gives a clear error',async()=>{
  const g=client();await g.open();
  g.send({type:'enter',room:'nope'});
  assert.match((await g.next('error')).message,/ended/);
  g.s.close();
});

test('a message over the size limit closes that connection only; the server keeps running',async()=>{
  const bad=client();await bad.open();
  bad.s.on('error',()=>{});
  const closed=bad.closed();bad.s.send('x'.repeat(300000));
  assert.equal(await closed,1009,'closed as too big');
  const early=client();await early.open();const refused=early.closed();early.send({type:'ping',sent:'x'.repeat(70000)});
  assert.equal(await refused,1009,'before a room, only a restore may be over 64 KB');
  const {h}=await hostRoom(),inRoom=h.closed();h.s.send('x'.repeat(70000));
  assert.equal(await inRoom,1009,'inside a room the limit stays 64 KB');
  (await hostRoom()).h.s.close();
});

test('a phone share link (on.soundcloud.com) is queued as the track it opens',async()=>{
  const real=global.fetch;const asked=[];
  global.fetch=async u=>{asked.push(String(u));return{headers:{get:()=>String(u).endsWith('/good')?'https://soundcloud.com/a/real-track?si=x&utm_source=app':null}};};
  try{
    const {h}=await hostRoom();
    h.send({type:'add',url:'https://on.soundcloud.com/good'});
    const s=await h.next('state');
    assert.equal(s.queue.at(-1).url,'https://soundcloud.com/a/real-track');
    h.send({type:'add',url:'https://on.soundcloud.com/bad'});
    assert.match((await h.next('error')).message,/doesn’t open a track/);
    assert.deepEqual(asked.map(u=>new URL(u).host),['on.soundcloud.com','on.soundcloud.com'],'only the short-link site is asked');
    assert.equal(await resolveShort('https://evil.com/x'),null,'other sites are never fetched');
    assert.equal(asked.length,2);
    h.s.close();
  }finally{global.fetch=real;}
});

test('next follows the selected id after removal and ignores stale selections',async t=>{
  const {h}=await hostRoom();t.after(()=>h.s.close());
  for(const slug of ['a','b','c'])h.send({type:'add',url:'https://soundcloud.com/artist/'+slug});
  await h.next('state');await h.next('state');
  const [a,b,c]=(await h.next('state')).queue;
  h.send({type:'remove',id:a.id});
  h.send({type:'next',id:b.id});
  await h.next('state');
  const selected=await h.next('state');
  assert.equal(selected.track.id,b.id);
  assert.deepEqual(selected.queue,[c]);
  h.send({type:'next',id:b.id,index:0});
  h.send({type:'ping',sent:1});await h.next('pong');
  assert.equal(h.inbox.length,0,'a stale id must not play C');
});

test('a phone link reports a full queue when the last slot fills during lookup',async t=>{
  const {h,welcome}=await hostRoom();t.after(()=>h.s.close());
  const room=rooms.get(welcome.room);
  room.queue=Array.from({length:39},()=>cleanTrack(TRACK));
  let finish;
  t.mock.method(global,'fetch',()=>new Promise(resolve=>{finish=resolve;}));
  h.send({type:'add',url:'https://on.soundcloud.com/slow'});
  h.send({type:'add',url:'https://soundcloud.com/artist/last'});
  assert.equal((await h.next('state')).queue.length,40);
  finish({headers:{get:()=>TRACK.url}});
  assert.equal((await h.next('error')).message,'The queue is full.');
  assert.equal(room.queue.length,40);
});

test('only the host removes queue items, by id',async()=>{
  const {h,welcome}=await hostRoom();
  const g=client();await g.open();
  g.send({type:'enter',room:welcome.room});await g.next('state');await h.next('state');
  g.send({type:'add',url:'https://soundcloud.com/a/one'});
  const added=await h.next('state');await g.next('state');
  g.send({type:'remove',id:added.queue[0].id});
  h.send({type:'remove',id:'not-a-track'});
  h.send({type:'add',url:'https://soundcloud.com/a/two'});
  assert.equal((await h.next('state')).queue.length,2,'guest and unknown-id removes are ignored');
  h.send({type:'remove',id:added.queue[0].id});
  assert.deepEqual((await h.next('state')).queue.map(t=>t.artist+'/'+t.title),['a/two']);
  g.s.close();h.s.close();
});

test('connections silent for 45 s are dropped, which pauses the room',async()=>{
  const {h,welcome}=await hostRoom();
  // A tab whose timers are slowed still answers the server's protocol pings.
  const peer=[...welcomeRoomPeers(welcome)][0];peer.seen=Date.now()-40000;
  sweep();await new Promise(r=>setTimeout(r,150));
  assert.ok(Date.now()-peer.seen<1000,'the protocol pong refreshes it');
  sweep(Date.now()+30000);
  h.send({type:'ping',sent:1});await h.next('pong');
  assert.equal(h.s.readyState,WebSocket.OPEN,'30 s of silence is fine');
  const closed=h.closed();
  sweep(Date.now()+46000);
  await closed;
  await new Promise(r=>setTimeout(r,50));
  const r=rooms.get(welcome.room);
  assert.equal(r.peers.size,0);assert.equal(r.playing,false);
});

test('preview is silent, Join counts, sync announces exactly once',async t=>{
  const {h,welcome,state}=await hostRoom(),g=client();
  t.after(()=>{g.s.close();h.s.close()});await g.open();
  const room=rooms.get(welcome.room);
  g.send({type:'enter',room:room.id,preview:true});
  assert.equal((await g.next('state')).listeners,1);
  assert.equal(room.peak,1);assert.ok(!room.hadGuest);
  const synced={type:'synced',track:state.track.id};
  g.send(synced);
  g.send({type:'join',name:'Ana'});
  const joined=await h.next('state');
  assert.equal(joined.listeners,2);assert.equal(joined.people[1].name,'Ana');
  assert.equal(room.peak,2);assert.ok(room.hadGuest);
  g.send({...synced,track:'previous'});g.send(synced);g.send(synced);
  assert.deepEqual(await h.next('arrival'),{type:'arrival',index:1,name:'Ana',self:false});
  assert.equal((await g.next('arrival')).self,true);
  g.send({type:'ping',sent:1});await g.next('pong');
  assert.ok(!g.inbox.some(m=>m.type==='arrival'));
});

test('an open invitation cannot keep an empty room alive',async t=>{
  const {h,welcome}=await hostRoom(),g=client();
  t.after(()=>g.s.close());await g.open();
  g.send({type:'enter',room:welcome.room,preview:true});await g.next('state');
  h.s.close();assert.equal((await g.next('state')).listeners,0);
  expire(Date.now()+61000);await g.next('ended');
  assert.ok(!rooms.has(welcome.room));
});

test('names: cleaned and shown in the people list',async()=>{
  assert.equal(cleanName('  Ana\u202e\u0007 '),'Ana');
  assert.equal(cleanName('x'.repeat(30)).length,20);
  assert.equal(cleanName(42),'');
  assert.equal(cleanName('a\u2060\ufeffb'),'ab');
  assert.equal(cleanName('e\u0301\u0302\u0303\u0304'),'e\u0301\u0302','at most 2 accent marks in a row');
  const {h,welcome}=await hostRoom({name:'Alex'});
  const g=client();await g.open();
  g.send({type:'enter',room:welcome.room});
  assert.deepEqual(peopleWithoutIds(await g.next('state')),[{name:'Alex',host:true},{name:'Guest',host:false}]);
  g.send({type:'name',name:'Ana'});
  assert.deepEqual((await g.next('state')).people.map(p=>p.name),['Alex','Ana']);
  g.s.close();h.s.close();
});

test('photos belong to the sender and clear on sign-out or disconnect',async t=>{
  const {h,welcome}=await hostRoom();t.after(()=>h.s.close());
  const g=client();t.after(()=>g.s.close());await g.open();
  g.send({type:'enter',room:welcome.room});await h.next('state');await g.next('state');
  const avatar='avatars-123-abcd-t50x50.jpg';
  g.send({type:'avatar',avatar});
  assert.deepEqual(peopleWithoutIds(await h.next('state')),[{name:'Host',host:true},{name:'Guest',host:false,avatar}]);
  g.send({type:'name',name:'Ana'});
  assert.equal((await h.next('state')).people[1].avatar,avatar);
  g.send({type:'avatar',avatar:null});
  assert.equal((await h.next('state')).people[1].avatar,undefined);
  g.send({type:'avatar',avatar:'https://example.org/not-an-avatar.jpg'});
  g.send({type:'avatar',avatar:'default'});
  assert.equal((await h.next('state')).people[1].avatar,'default');
  g.s.close();
  assert.deepEqual(peopleWithoutIds(await h.next('state')),[{name:'Host',host:true}]);
});

test('the host ends the Jam: everyone is told and the room is gone',async()=>{
  const {h,welcome}=await hostRoom();
  const g=client();await g.open();
  g.send({type:'enter',room:welcome.room});await g.next('state');
  g.send({type:'end'});
  g.send({type:'ping',sent:1});await g.next('pong');
  assert.ok(rooms.has(welcome.room),'a guest cannot end it');
  h.send({type:'end'});
  await g.next('ended');
  assert.ok(!rooms.has(welcome.room));
  g.s.close();h.s.close();
});

test('a finished Jam logs one usage line with no room code, name or track',async t=>{
  const lines=[];t.mock.method(console,'log',l=>lines.push(String(l)));
  const {h,welcome}=await hostRoom({name:'Alex'});
  const g=client();await g.open();g.send({type:'enter',room:welcome.room,name:'Ana'});await g.next('state');
  h.send({type:'end'});await g.next('ended');
  assert.equal(lines.length,1);
  assert.match(lines[0],/^stats jam_ended peak=2 minutes=0$/);
  // An empty room that expires counts too, timed to when the last person left.
  const {h:h2,welcome:w2}=await hostRoom();const closed=h2.closed();h2.s.close();await closed;
  await new Promise(r=>setTimeout(r,50));
  const r2=rooms.get(w2.room);r2.created-=5*60000;expire(r2.lastLeft+61000);
  // Rooms left by earlier tests expire in the same sweep; every line still has the same shape and nothing else.
  assert.ok(lines.every(l=>/^stats jam_ended peak=\d+ minutes=\d+$/.test(l)),lines.join('\n'));
  assert.equal(lines.filter(l=>l==='stats jam_ended peak=1 minutes=5').length,1);
  g.s.close();h.s.close();
});

test('one visitor address: at most 3 open Jams, and 10 connections',async()=>{
  const addr='flood-'+Math.random(),hosts=[];
  for(let i=0;i<3;i++)hosts.push((await hostRoom({},addr)).h);
  const h4=client(undefined,addr);await h4.open();
  h4.send({type:'enter',track:TRACK,playing:true,position:0});
  assert.match((await h4.next('error')).message,/3 Jams open/);
  const other=await hostRoom({},'other-'+Math.random()); // someone else is not blocked
  // Ending one frees a slot.
  const ended=hosts[0].closed();hosts[0].send({type:'end'});await hosts[0].next('ended');
  assert.equal(await ended,1000,'an ended Jam lets go of its connections');
  h4.send({type:'enter',track:TRACK,playing:true,position:0});
  assert.ok((await h4.next('welcome')).room);
  // 3 open so far from this address (2 hosts plus h4); fill to 10, the 11th is closed.
  const extra=[];for(let i=0;i<7;i++){const c=client(undefined,addr);await c.open();extra.push(c);}
  const c11=client(undefined,addr);const code=await c11.closed();
  assert.equal(code,1008);
  // Closing one lets a new connection in.
  const left=extra.pop();const gone=left.closed();left.s.close();await gone;await new Promise(r=>setTimeout(r,50));
  const again=client(undefined,addr);await again.open();
  for(const c of [...hosts,h4,other.h,...extra,again])c.s.close();
});

// What a listener's browser sends: ciphertext the server can't read.
const sealed=c=>c.repeat(40);
test('chat: only ciphertext, only since you joined, hidden from previews, cleared by the host',async t=>{
  const {h,welcome}=await hostRoom({name:'Alex',roomAccess:true});
  const early=client();let late;
  t.after(()=>{for(const p of [h,early,late])p?.s.terminate();});
  await early.open();early.send({type:'enter',room:welcome.room,name:'Ana',roomAccess:true});
  await early.next('state');await h.next('state');
  early.send({type:'chat',text:'readable words are refused'});
  early.send({type:'chat',text:sealed('a'),host:true,name:'Alex'});
  const {chat:[line],track}=await h.next('state');
  assert.equal(line.song,track.id.slice(0,8),'each message knows its song');
  assert.equal(line.text,sealed('a'));assert.equal(line.name,'Ana','the server names the sender');assert.equal(line.host,undefined);
  late=client();await late.open();late.send({type:'enter',room:welcome.room,name:'Cy',preview:true,roomAccess:true});
  assert.equal((await late.next('state')).chat,undefined,'a preview sees no chat');
  late.send({type:'join',name:'Cy'});
  assert.deepEqual((await late.next('state')).chat,[],'nothing from before they joined');
  await h.next('state');
  h.send({type:'chat',text:sealed('b')});
  assert.deepEqual((await late.next('state')).chat.map(l=>[l.text,l.host]),[[sealed('b'),true]]);
  assert.equal((await h.next('state')).chat.length,2);
  late.send({type:'deleteChat',n:line.n});
  h.send({type:'removeListener',id:line.from});
  assert.deepEqual((await h.next('state')).chat.map(l=>l.text),[sealed('b')],'a removed listener’s messages go too');
  h.send({type:'clearChat'});
  assert.deepEqual((await h.next('state')).chat,[]);
});

test('chat flood limit holds across tabs from one address',async t=>{
  const {h,welcome}=await hostRoom({},'flood');
  const tabs=[];t.after(()=>{for(const p of [h,...tabs])p.s.terminate();});
  for(let i=0;i<6;i++){const g=client(undefined,'flooder');tabs.push(g);await g.open();g.send({type:'enter',room:welcome.room});await g.next('state');}
  for(const g of tabs)g.send({type:'chat',text:sealed('s')});
  const errors=await Promise.all(tabs.map(g=>g.next('error').then(e=>e.message,()=>null)));
  assert.equal(errors.filter(e=>/Slow down/.test(e)).length,1,'the sixth is refused');
});

test('a flood of names or host controls is thinned out and ends on the latest',async t=>{
  const {h,welcome}=await hostRoom(),g=client();
  await g.open();g.send({type:'enter',room:welcome.room});await g.next('state');await h.next('state');
  t.after(()=>{h.s.terminate();g.s.terminate();});
  const states=c=>c.inbox.filter(m=>m.type==='state');
  const settle=()=>new Promise(r=>setTimeout(r,1300));
  g.send({type:'name',name:'Bea'});
  assert.equal((await h.next('state')).people[1].name,'Bea','one change shows at once');
  await settle();
  h.inbox.length=0;
  for(let i=1;i<=30;i++)g.send({type:'name',name:'n'+i});
  await settle();
  assert.ok(states(h).length<=2,'30 names sent '+states(h).length+' updates');
  assert.equal(states(h).at(-1).people[1].name,'n30');
  g.inbox.length=0;
  for(let i=1;i<=30;i++)h.send({type:'seek',value:i});
  await settle();
  assert.ok(states(g).length<=12,'30 seeks sent '+states(g).length+' updates');
  assert.ok(states(g).at(-1).position>=30);
});

test('several Jams run side by side without mixing',async t=>{
  const jams=await Promise.all(['a','b','c'].map(async song=>{
    const host=await hostRoom({track:{...TRACK,url:'https://soundcloud.com/artist/'+song}}),g=client();
    await g.open();g.send({type:'enter',room:host.welcome.room});
    t.after(()=>{host.h.s.terminate();g.s.terminate();});
    return{song,...host,g,first:await g.next('state')};
  }));
  assert.equal(new Set(jams.map(j=>j.welcome.room)).size,3);
  for(const j of jams){assert.ok(j.first.track.url.endsWith('/'+j.song));assert.equal(j.first.listeners,2);}
  for(const j of jams)j.g.inbox.length=0;
  jams[0].h.send({type:'play',value:false});
  assert.equal((await jams[0].g.next('state')).playing,false);
  await new Promise(r=>setTimeout(r,100));
  for(const j of jams.slice(1))assert.equal(j.g.inbox.length,0,'another Jam heard it');
});
