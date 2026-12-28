const test=require('node:test');
const assert=require('node:assert/strict');
const S=require('../extension/content/sync.js');

const A='https://soundcloud.com/a/one',B='https://soundcloud.com/b/two';
const room=(o={})=>({track:{id:'t1',url:A,duration:200},position:50,playing:true,at:1000,...o});
const player=(o={})=>({url:A,position:50,playing:true,duration:200,...o});

test('expected position follows the room clock and the clock offset',()=>{
  assert.equal(S.expected(room(),1000,0),50);
  assert.equal(S.expected(room(),3000,0),52);
  assert.equal(S.expected(room(),3000,-1000),51,'this computer is 1 s ahead of the server');
  assert.equal(S.expected(room({playing:false}),9000,0),50,'paused rooms stand still');
  assert.equal(S.expected(room({position:199}),9000,0),200,'never past the end');
  assert.equal(S.expected(room({track:{url:A,duration:0}}),3000,0),52,'unknown duration is not a cap');
});

test('clock offset comes from the fastest recent ping',()=>{
  assert.equal(S.clockOffset([{rtt:50,offset:100}]),100);
  assert.equal(S.clockOffset([{rtt:50,offset:100},{rtt:1400,offset:-550},{rtt:60,offset:95}]),100,'one slow ping does not move it');
});

test('guest: loads the room track when on another one',()=>{
  assert.deepEqual(S.guestPlan(room(),player({url:B}),1000,0),{load:A});
  assert.deepEqual(S.guestPlan(room(),null,1000,0),{load:A});
});

test('guest: small drift is left alone, big drift seeks',()=>{
  assert.deepEqual(S.guestPlan(room(),player({position:50.3}),1000,0),{});
  assert.deepEqual(S.guestPlan(room(),player({position:50.8}),1000,0),{seek:50},'0.8 s apart is audible: seek');
  assert.deepEqual(S.guestPlan(room(),player({position:40}),1000,0),{seek:50});
});

test('guest: follows play and pause',()=>{
  assert.deepEqual(S.guestPlan(room({playing:false}),player(),1000,0),{play:false});
  assert.deepEqual(S.guestPlan(room(),player({playing:false}),1000,0),{play:true});
});

test('host: corrects the room clock only past the drift limit',()=>{
  assert.equal(S.hostCorrection(room(),player({position:50.3}),1000,0),null);
  assert.equal(S.hostCorrection(room(),player({position:60}),1000,0),60);
  assert.equal(S.hostCorrection(room(),player({url:B}),1000,0),null);
});

test('host: tells apart "room moved", "host moved" and "waiting for echo"',()=>{
  assert.equal(S.hostTrackAction(room(),player(),A,null),null);
  assert.equal(S.hostTrackAction(room({track:{url:B}}),player(),A,null),'load','queue moved the room to B');
  assert.equal(S.hostTrackAction(room(),player({url:B}),A,null),'share','host opened B on SoundCloud');
  assert.equal(S.hostTrackAction(room(),player({url:B}),B,B),'wait','B was sent, server not answered yet');
  assert.equal(S.hostTrackAction(room({track:{url:B}}),player({url:'https://soundcloud.com/c/autoplay'}),A,null),'load','queue wins over SoundCloud autoplay');
});

test('a track that played to its end is told apart from a pause',()=>{
  assert.equal(S.justFinished(player({position:198}),A),true,'last seen 2 s before the end');
  assert.equal(S.justFinished(player({position:120}),A),false,'paused mid-track');
  assert.equal(S.justFinished(player({position:198}),B),false,'that was another track');
  assert.equal(S.justFinished(null,A),false);
  assert.equal(S.justFinished(player({position:5,duration:0}),A),false,'duration unknown');
});

test('host: SoundCloud autoplay right after a queued track opened is undone, later it is shared',()=>{
  assert.equal(S.hostTrackAction(room({track:{url:B}}),player({url:'https://soundcloud.com/c/autoplay'}),B,null,true),'load','within seconds of opening B');
  assert.equal(S.hostTrackAction(room({track:{url:B}}),player({url:'https://soundcloud.com/c/picked'}),B,null,false),'share','host picked a track later');
});

const calm={ending:false,ownChange:false,justLoaded:false,detached:false,waiting:false};
const change=(reason,url=A)=>({reason,state:player({url})});

test('guest follows a pause and resume in the last three seconds',()=>{
  const paused=room({position:198,playing:false});
  const g={...calm,ownChange:true,ending:S.roomEnding(paused,1000,0)};
  assert.equal(g.ending,true);
  for(const event of ['pause','seeked','play'])assert.equal(S.guestChange(paused,change(event),g),null);
  assert.deepEqual(S.guestPlan({...paused,playing:true},player({position:198,playing:false}),1000,0),{play:true});
  assert.equal(S.guestChange(paused,change('ended'),g),'wait');
});

test('guest sequence: pausing or seeking with SoundCloud\'s buttons detaches, picking a track too',()=>{
  assert.equal(S.guestChange(room(),change('pause'),calm),'detach');
  assert.equal(S.guestChange(room(),change('seeked'),calm),'detach');
  assert.equal(S.guestChange(room(),change('track',B),calm),'detach');
  assert.equal(S.guestChange(room({playing:false}),change('pause'),calm),null,'room is paused anyway');
  assert.equal(S.guestPaused(room(),player({playing:false}),true,calm),true,'tick sees the pause before the event');
  assert.equal(S.guestPaused(room(),player({playing:false}),false,calm),false,'was not playing before');
});

test('guest sequence: track end waits for the host instead of detaching',()=>{
  const end={...calm,ending:true};
  for(const r of ['ended','pause','seeked','track'])assert.equal(S.guestChange(room(),change(r,B),end),'wait',r);
  assert.equal(S.guestChange(room(),change('durationchange'),end),null);
  assert.equal(S.guestPaused(room(),player({playing:false}),true,end),false);
  assert.equal(S.guestChange(room(),change('ended'),calm),null,'"ended" mid-track is SoundCloud switching, not the end');
  assert.equal(S.roomEnding(room({position:197}),1000,0),true);
  assert.equal(S.roomEnding(room({position:196}),1000,0),false);
  assert.equal(S.roomEnding(room({track:{url:A,duration:0},position:500}),1000,0),false,'unknown duration never ends');
});

test('guest sequence: the room switching track is not the guest leaving',()=>{
  // our own command / room switch in flight
  for(const r of ['pause','seeked','track'])assert.equal(S.guestChange(room(),change(r,B),{...calm,ownChange:true}),null,r);
  assert.equal(S.guestPaused(room(),player({playing:false}),true,{...calm,ownChange:true}),false);
  // SoundCloud's autoplay replaces the room's track just after it opened
  assert.equal(S.guestChange(room(),change('track',B),{...calm,justLoaded:true}),null);
  assert.equal(S.guestChange(room(),change('pause'),{...calm,justLoaded:true}),'detach','a real pause still counts');
  // already detached or waiting: nothing new
  assert.equal(S.guestChange(room(),change('pause'),{...calm,detached:true}),null);
  assert.equal(S.guestChange(room(),change('pause'),{...calm,waiting:true}),null);
});

test('SoundCloud interruption waits without seeking, detaching or replacing the room track',()=>{
  const r=room(),p=player({waiting:true,position:10,duration:30});
  assert.deepEqual(S.guestPlan(r,p,2000,0),{});
  assert.deepEqual(S.guestPlan(r,{...p,url:B},2000,0),{},'a replacement stream is not loaded over');
  const paused=room({playing:false});
  assert.deepEqual(S.guestPlan(paused,p,2000,0),{play:false},'a host pause still stops an interrupted guest');
  assert.deepEqual(S.guestPlan(paused,{...p,waiting:false,playing:false},2000,0),{},'and does not seek inside the ad');
  assert.deepEqual(S.guestPlan(r,{...p,waiting:false,playing:false},2000,0),{play:true},'nor when the room resumes');
  const g={ownChange:false,ending:false,justLoaded:false,detached:false,waiting:false};
  for(const reason of ['pause','ended','durationchange','track'])assert.equal(S.guestChange(r,{reason,state:p},g),null);
  for(const reason of ['waiting','playing'])assert.equal(S.guestChange(r,{reason,state:p},{...g,ending:true}),null,'media readiness is not a track end');
  assert.equal(S.guestPaused(r,{...p,playing:false},true,g),false);
  assert.deepEqual(S.guestPlan(r,{...p,waiting:false,duration:200},2000,0),{seek:51},'catch up when SoundCloud is ready');
  assert.equal(S.guestChange(r,{reason:'pause',state:player({playing:false})},g),'detach','a deliberate pause still belongs to the guest');
});
