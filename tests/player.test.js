// player.js in a sandbox with stand-in SoundCloud objects and a fake clock.
const test=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const source=require('node:fs').readFileSync(require('node:path').join(__dirname,'../extension/content/player.js'),'utf8');

function sandbox(extra={}){
  let clock=0,id=0;const waiting=new Map(),events=new EventTarget();
  const context={URL,Event,EventTarget,CustomEvent,console,
    addEventListener:events.addEventListener.bind(events),dispatchEvent:events.dispatchEvent.bind(events),
    Date:{now:()=>clock},setInterval:()=>0,clearInterval(){},
    setTimeout:(fn,ms=0)=>{if(ms>=1000)return 0;// safety timers stay pending, so only the polling sleeps move the clock
      waiting.set(++id,true);const own=id;setImmediate(()=>{if(waiting.delete(own)){clock+=ms;fn();}});return own;},
    clearTimeout:t=>waiting.delete(t),
    HTMLMediaElement:class{play(){}},HTMLAudioElement:class{},HTMLInputElement:class{},
    location:{href:'https://soundcloud.com/a/one',pathname:'/a/one',search:'',origin:'https://soundcloud.com'},
    document:{querySelector:()=>null,querySelectorAll:()=>[]},...extra};
  context.window=context;context.document.location=context.location;
  vm.runInNewContext(source,context);
  return(fn,...args)=>new Promise(resolve=>{
    events.addEventListener('jam:reply',e=>resolve(JSON.parse(e.detail).result),{once:true});
    events.dispatchEvent(new CustomEvent('jam:cmd',{detail:JSON.stringify({id:1,fn,args})}));
  });
}

test('play reports failure when there is no play control',async()=>{
  assert.equal(await sandbox()('play'),false);
});

test('a sign-up gate that never answers times out, and a late answer plays nothing',async()=>{
  let late,played=0;
  const sound=function(){};sound.prototype.resource_type='sound';
  sound.resolve=async()=>({hold(){},release(){}});
  const modules={
    manager:{exports:{playSource:()=>played++,getCurrentSound(){},restoreSoundStore:{}}},
    sound:{exports:sound},
    gate:{exports:{playWithSignupWall:fn=>{late=fn;return new Promise(()=>{});}}},
    ads:{exports:{isAdBreakActive:()=>false,getCurrentAdSound(){}}},
  };
  const call=sandbox({webpackJsonp:Object.assign([],{push:chunk=>Object.values(chunk[1])[0]({},{},{c:{...modules},m:{}})})});
  assert.equal(await call('loadTrack','https://soundcloud.com/b/two'),'SoundCloud did not start the selected track');
  late();
  assert.equal(played,0);
});

test('stops probing a chunk list that never hands over its loader',async()=>{
  let probes=0;
  const call=sandbox({webpackJsonp:Object.assign([],{push:()=>probes++})});
  await call('loadTrack','https://soundcloud.com/b/two');
  assert.equal(probes,20);
});
