// Real panel and sync loop in Edge. Control socket and player replies to reproduce races.
const {chromium}=require('playwright-core');
const assert=require('node:assert/strict');
const path=require('node:path');
const content=name=>path.resolve(__dirname,'../../extension/content',name+'.js');
const EDGE=process.env.EDGE||'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';

async function panel(browser,host,errors,inviteOnly=false){
  const page=await browser.newPage();
  page.setDefaultTimeout(5000);
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/*',route=>route.fulfill({contentType:'text/html',body:'<body></body>'}));
  await page.goto('https://soundcloud.com/a/one#jam=original');
  await page.evaluate(host=>{
    window.chrome.runtime={id:'fixture',getManifest:()=>({version:'test'})};
    window.sent=[];window.commands=[];
    window.track=id=>({id,url:'https://soundcloud.com/a/'+id,title:id,artist:'a',duration:200});
    window.local={...track('one'),position:45,playing:true};
    window.receive=m=>socket.onmessage({data:JSON.stringify(m)});
    window.state=(id,changes={})=>receive({type:'state',track:track(id),playing:true,position:45,
      at:Date.now(),queue:[track('two'),track('three')],listeners:2,hostOnline:true,
      people:[{name:'Alex',host:true},{name:'Bea',host:false}],...changes});
    window.WebSocket=class{
      constructor(){window.socket=this;(window.sockets||=[]).push(this);this.readyState=1;queueMicrotask(()=>this.onopen());}
      close(){this.readyState=3;this.onclose();}
      send(data){
        const m=JSON.parse(data);sent.push(m);
        if(m.type==='enter'){
          const restore=()=>{receive({type:'welcome',room:m.room,host});state('one');};
          if(window.holdReconnect&&window.sockets.length>1)window.releaseReconnect=restore;
          else restore();
        }
      }
    };
    window.requests=[];
    window.fetch=url=>{requests.push(url);return url.includes('delayed')?new Promise(resolve=>{
      window.finishLookup=()=>resolve({ok:false});
    }):Promise.resolve({ok:false});};
    addEventListener('jam:cmd',e=>{
      const {id,fn,args}=JSON.parse(e.detail);
      commands.push([fn,...args]);
      const reply=result=>dispatchEvent(new CustomEvent('jam:reply',{detail:JSON.stringify({id,result})}));
      if(fn==='getAvatar')return reply(window.avatar||null);
      if(fn==='loadTrack'){
        if(args[0].endsWith('/two')){window.finishLoad=()=>reply(false);return;}
        local.url=args[0];
      }
      if(fn==='seek')local.position=args[0];
      if(fn==='play'||fn==='pause')local.playing=fn==='play';
      reply(fn==='getState'?local:true);
    });
  },host);
  for(const name of ['sync','room-access','jam'])await page.addScriptTag({path:content(name)});
  if(!host&&!inviteOnly)await page.locator('#join').click();
  return page;
}

async function directChecks(browser,errors){
  const p=await panel(browser,true,errors);
  await p.evaluate(()=>Object.defineProperty(navigator,'clipboard',{
    configurable:true,value:{writeText:async url=>{window.copiedInvite=url;}}
  }));
  await p.locator('#copy').click();
  assert.equal(new URL(await p.evaluate(()=>window.copiedInvite)).pathname,'/join/original');
  await p.evaluate(()=>state('one',{queue:[{...track('credit'),addedBy:'Bea & Alex'},track('legacy')]}));
  assert.equal(await p.locator('#queue li').first().locator('small').last().textContent(),'Added by Bea & Alex');
  assert.equal(await p.locator('#queue li').last().locator('small').count(),1);
  await p.evaluate(()=>document.body.insertAdjacentHTML('beforeend',
    '<div class="fullHero"></div><div class="soundActions listenEngagement__actions"><div class="sc-button-group"></div></div>'));
  const button=p.locator('.soundjams-add');
  await button.click();
  await p.evaluate(()=>document.querySelector('.soundjams-add').click());
  assert.deepEqual(await p.evaluate(()=>sent.filter(m=>m.type==='add')),[{type:'add',url:'https://soundcloud.com/a/one',direct:true}]);
  await p.evaluate(()=>receive({type:'full',url:local.url}));
  assert.equal(await button.textContent(),'Queue full');
  await p.evaluate(()=>receive({type:'ended'}));
  assert.equal(await button.count(),0);
  await p.close();
  console.log('PASS track page direct add, duplicate click, full queue and exit');
}

async function roomControlChecks(browser,errors){
  const p=await panel(browser,false,errors);
  await p.evaluate(()=>state('one',{guestQueueOpen:false}));
  assert.ok(await p.locator('#url').isDisabled());
  assert.ok(await p.locator('#roomControls').isHidden());
  await p.evaluate(()=>{
    receive({type:'role',host:true,key:'transferred-key'});
    state('one',{guestQueueOpen:false,people:[
      {name:'Guest',id:'first',listenerId:'first',host:false},{name:'Guest',id:'second',listenerId:'second',host:false},{name:'Bea',host:true}
    ]});
  });
  assert.equal(await p.evaluate(()=>sessionStorage.getItem('jam-key-original')),'transferred-key');
  assert.ok(await p.locator('#url').isEnabled());
  await p.locator('#peopleToggle').click();
  assert.match(await p.locator('#people').textContent(),/Guest \(1\).*Guest \(2\)/);
  await p.locator('#removeTarget').selectOption({label:'Guest (2)'});
  let confirmation;
  p.once('dialog',d=>{confirmation=d.message();return d.accept();});
  await p.locator('#removeListener').click();
  assert.match(confirmation,/Remove Guest \(2\)/);
  assert.ok(await p.evaluate(()=>sent.some(m=>m.type==='removeListener'&&m.id==='second')));
  await p.locator('#hostTarget').selectOption('first');
  p.once('dialog',d=>d.accept());
  await p.locator('#transferHost').click();
  assert.ok(await p.evaluate(()=>sent.some(m=>m.type==='transfer'&&m.id==='first')));
  await p.locator('#settingsToggle').click();
  await p.locator('#lockJam').check();
  assert.ok(await p.evaluate(()=>sent.some(m=>m.type==='lock'&&m.locked)));
  await p.evaluate(()=>{
    receive({type:'role',host:false,name:'Alex'});
    state('one',{guestQueueOpen:false});
  });
  assert.ok(await p.locator('#roomControls').isHidden());
  assert.equal(await p.evaluate(()=>sessionStorage.getItem('jam-key-original')),null);
  await p.close();
  console.log('PASS room controls follow the host role and guest queue setting');
}

async function confirmedJoinChecks(browser,errors){
  const p=await panel(browser,false,errors,true);
  await p.evaluate(()=>{
    receive({type:'welcome',room:'original',host:false,roomAccess:true});
    local.playing=false;
    commands.length=0;
  });
  await p.locator('#join').click();
  await p.evaluate(()=>state('one'));
  assert.ok(await p.locator('#join').isDisabled());
  assert.equal(await p.evaluate(()=>commands.some(([fn])=>['loadTrack','play','seek'].includes(fn))),false);
  await p.evaluate(()=>receive({type:'error',message:'This Jam is locked.',code:'locked'}));
  await p.locator('#start').waitFor();
  assert.match(await p.locator('#toast').textContent(),/locked/);
  await p.close();
  console.log('PASS a locked preview waits for server acceptance before starting playback');
}

async function dockingChecks(browser,errors){
  const p=await panel(browser,true,errors);
  await p.emulateMedia({reducedMotion:'reduce'});
  await p.locator('#min').click();
  const handle=p.locator('#open');
  for(const left of [true,false]){
    const rect=await handle.boundingBox();
    await p.mouse.move(rect.x+rect.width/2,rect.y+rect.height/2);
    await p.mouse.down();
    await p.mouse.move(left?90:900,200,{steps:8});
    await p.mouse.up();
    assert.ok(await p.locator('#panel').isHidden());
    assert.equal(await p.evaluate(()=>localStorage.getItem('jam-dock-side')),left?'left':'right');
  }
  await handle.click();
  assert.ok(await p.locator('#panel').isVisible());
  await p.locator('#settingsToggle').click();
  await p.locator('#moveDock').click();
  assert.equal(await p.locator('#dock.left').count(),1);
  await p.evaluate(()=>state('one'));
  const panelBox=await p.locator('#panel').boundingBox();
  const pillBox=await p.locator('#pill').boundingBox();
  assert.equal(panelBox.x,pillBox.x);
  assert.equal(panelBox.width,pillBox.width);
  await p.close();
  console.log('PASS drag snaps to both corners and the panel follows its dock');
}

async function chargedHypeChecks(browser,errors){
  const p=await panel(browser,true,errors);
  await p.emulateMedia({reducedMotion:'reduce'});
  const button=p.locator('#hype');
  await button.click();
  const rect=await button.boundingBox();
  await p.mouse.move(rect.x+rect.width/2,rect.y+rect.height/2);
  await p.mouse.down();
  await p.waitForTimeout(1050);
  await p.mouse.up();
  await button.focus();
  await p.keyboard.down('Space');
  await p.waitForTimeout(1050);
  await p.keyboard.up('Space');
  await p.mouse.move(rect.x+rect.width/2,rect.y+rect.height/2);
  await p.mouse.down();
  await p.mouse.move(20,20);
  await p.mouse.up();
  assert.deepEqual(await p.evaluate(()=>sent.filter(m=>m.type==='hype')),
    [{type:'hype'},{type:'hype',big:true},{type:'hype',big:true}]);
  await p.evaluate(()=>receive({type:'hype',big:true}));
  assert.equal(await p.locator('#info').textContent(),'Big Hype!');
  await p.evaluate(()=>state('one',{track:{...track('one'),addedBy:'Bea'}}));
  assert.equal(await p.locator('#trackCredit').textContent(),'Added by Bea');
  await p.evaluate(()=>state('one'));
  assert.ok(await p.locator('#trackCredit').isHidden());
  await p.close();
  console.log('PASS tap, charged pointer and keyboard Hype, cancellation and Now Playing credits');
}

async function arrivalChecks(browser,errors){
  const p=await panel(browser,false,errors,true);
  assert.ok(await p.evaluate(()=>sent.find(m=>m.type==='enter').preview));
  await p.evaluate(()=>{local.playing=false;state('one',{playing:false});});
  await p.locator('#join').click();
  assert.equal(await p.evaluate(()=>sent.filter(m=>m.type==='join').length),1);
  await p.evaluate(()=>{local.playing=true;state('one');});
  await p.evaluate(()=>state('one'));
  const count=()=>p.evaluate(()=>sent.filter(m=>m.type==='synced').length);
  assert.equal(await count(),0);
  await p.evaluate(()=>{local.position=45.2;state('one');});
  assert.equal(await count(),1);
  await p.evaluate(()=>receive({type:'arrival',self:true,name:'Bea',index:1}));
  assert.equal(await p.locator('#arrival').textContent(),'You’re in sync');
  await p.evaluate(()=>socket.close());
  await p.waitForFunction(()=>sent.filter(m=>m.type==='enter').length===2);
  assert.equal(await p.evaluate(()=>sent.filter(m=>m.type==='enter').at(-1).preview),false);
  await p.evaluate(()=>{local.position=45.3;state('one');});
  assert.equal(await count(),1);
  await p.emulateMedia({reducedMotion:'reduce'});
  await p.evaluate(()=>receive({type:'arrival',name:'Ana',index:0}));
  assert.equal(await p.locator('#arrival').textContent(),'Ana is in sync');
  assert.equal(await p.locator('#pill').evaluate(el=>el.getAnimations().length),0);
  await p.close();
  console.log('PASS preview, paused join, first advancing sync, reconnect and quiet arrivals');
}

async function photoChecks(browser,errors){
  const p=await panel(browser,false,errors,true);
  const avatar='avatars-123-test-t50x50.jpg';
  await p.route('https://i1.sndcdn.com/**',route=>route.request().url().endsWith(avatar)?
    route.fulfill({path:path.resolve(__dirname,'../../extension/icons/icon48.png'),contentType:'image/png'}):route.abort());
  await p.evaluate(value=>{window.avatar=value;dispatchEvent(new Event('focus'));},avatar);
  assert.equal(await p.evaluate(()=>commands.some(([fn])=>fn==='getAvatar')),false);
  await p.locator('#join').click();
  assert.equal(await p.evaluate(()=>sent.find(m=>m.type==='avatar').avatar),avatar);
  await p.evaluate(()=>state('one',{people:[{name:'Host',host:true},{name:'Bea',avatar}]}));
  await p.locator('#faces img').waitFor();
  assert.equal(await p.locator('#faces').textContent(),'H');
  await p.evaluate(()=>state('one',{people:[{name:'Host',avatar:'default'},{name:'Bea',avatar:'avatars-missing.jpg'}]}));
  assert.equal(await p.locator('#faces svg').count(),2);
  await p.evaluate(()=>{window.avatar=null;dispatchEvent(new Event('focus'));});
  assert.equal(await p.evaluate(()=>sent.filter(m=>m.type==='avatar').at(-1).avatar),null);
  await p.evaluate(()=>state('one'));
  assert.equal(await p.locator('#faces').textContent(),'AB');
  await p.close();
  console.log('PASS photos only after Join, mixed listeners, missing image and sign-out');
}

// Start Jam while already in a room (only reachable from a script) must not leave the old room's connection open.
async function startTwice(browser,errors){
  const p=await panel(browser,true,errors);
  await p.waitForFunction(()=>sent.some(m=>m.type==='enter'));
  await p.evaluate(()=>document.getElementById('jam-extension-root').shadowRoot.getElementById('start').click());
  await p.waitForFunction(()=>sockets.length===2);
  assert.equal(await p.evaluate(()=>sockets.filter(s=>s.readyState===1).length),1,'one open connection');
  await p.close();
  console.log('PASS Start Jam while in a room closes the old connection');
}

async function panelChecks(browser,errors){
  const host=await panel(browser,true,errors);
  await host.locator('#min').click();
  assert.equal(await host.evaluate(()=>requests.filter(url=>url.endsWith('/health')).length),0);
  await host.locator('#open').press('Enter');
  assert.equal(await host.evaluate(()=>requests.filter(url=>url.endsWith('/health')).length),1);
  assert.ok(await host.locator('#min').evaluate(b=>b.matches(':focus')),'keyboard open focuses the fold button');
  await host.keyboard.press('Escape');
  assert.ok(await host.locator('#panel').isHidden());
  assert.ok(await host.locator('#open').evaluate(b=>b.matches(':focus')),'Escape returns focus to the pill');
  await host.keyboard.press('Enter');
  await host.setViewportSize({width:320,height:480});
  await host.evaluate(()=>receive({type:'error',message:'That SoundCloud link doesn’t open a track. Please choose another song.'}));
  for(const id of ['panel','toast']){
    const box=await host.locator('#'+id).boundingBox();
    assert.ok(box&&box.width>0&&box.height>0&&box.x>=0&&box.y>=0&&box.x+box.width<=320&&box.y+box.height<=480,
      id+' outside 320x480: '+JSON.stringify(box));
  }
  assert.ok(await host.locator('#faces').isVisible(),'listener avatars visible');
  // A strong onset should lift the top crest well past the old 9px edge.
  await host.emulateMedia({reducedMotion:'no-preference'});
  await host.evaluate(()=>dispatchEvent(new CustomEvent('jam:level',{detail:1})));
  await host.waitForFunction(()=>document.querySelector('#jam-extension-root').shadowRoot.getElementById('edge').getBBox().y < -12);
  const bounds=await host.locator('#edge').boundingBox();
  const box=await host.locator('#pill').boundingBox();
  assert.ok(bounds.x>=0&&bounds.x+bounds.width<=320&&bounds.y>=box.y-17);
  assert.ok(bounds.y+bounds.height<=box.y+box.height+17);
  await host.emulateMedia({reducedMotion:'reduce'});
  await host.waitForFunction(()=>document.querySelector('#jam-extension-root').shadowRoot.getElementById('edge').getBBox().y>=0);
  assert.equal(await host.locator('.dot').first().evaluate(dot=>getComputedStyle(dot,'::after').animationName),'none');
  await host.setViewportSize({width:1280,height:720});
  await host.evaluate(()=>{local.playing=false;state('one',{playing:false});});
  assert.equal(await host.locator('#info').textContent(),'Paused');
  console.log('PASS panel keyboard focus, small viewport, listener avatars and reduced motion');

  const guest=await panel(browser,false,errors);
  await guest.evaluate(()=>dispatchEvent(new CustomEvent('jam:change',{detail:JSON.stringify({reason:'pause',state:{...local,playing:false}})})));
  assert.equal(await guest.locator('#info').textContent(),'Out of sync');
  await guest.locator('#resync').click();
  await guest.evaluate(()=>state('one',{playing:false}));
  assert.equal(await guest.locator('#info').textContent(),'Host paused');
  await guest.evaluate(()=>state('one'));
  await guest.evaluate(()=>socket.close());
  assert.equal(await guest.locator('#info').textContent(),'2 listening');
  // A pause while reconnecting (theirs, or SoundCloud's other-device pause) still counts: Jam must not restart them.
  await guest.evaluate(()=>{local.playing=false;commands.length=0;
    dispatchEvent(new CustomEvent('jam:change',{detail:JSON.stringify({reason:'pause',state:{...local}})}));});
  await guest.waitForFunction(()=>sent.filter(m=>m.type==='enter').length===2);
  await guest.waitForTimeout(1500);
  assert.equal(await guest.locator('#info').textContent(),'Out of sync');
  assert.equal(await guest.evaluate(()=>commands.some(([fn])=>fn==='play')),false,'no play after reconnect');
  await guest.close();
  console.log('PASS detached guest and host pause have distinct status; a pause while reconnecting is kept');

  const leave=host.locator('#leave');
  await host.locator('#settingsToggle').click();
  async function requestEnd(count){
    await leave.click();
    await leave.click();
    assert.equal(await host.evaluate(()=>sent.filter(m=>m.type==='end').length),count);
    assert.ok(await host.locator('#start').isHidden(),'wait for server acknowledgement');
    assert.match(host.url(),/#jam=original/);
  }
  await requestEnd(1);
  await host.evaluate(()=>{window.holdReconnect=true;socket.close();});
  assert.notEqual(await host.locator('#info').textContent(),'Reconnecting…');
  assert.ok(await leave.isDisabled(),'host cannot end while disconnected');
  assert.match(host.url(),/#jam=original/);
  await host.waitForFunction(()=>sent.filter(m=>m.type==='enter').length===2);
  await host.waitForFunction(()=>document.querySelector('#jam-extension-root').shadowRoot.querySelector('#info').textContent==='Reconnecting…');
  await host.evaluate(()=>releaseReconnect());
  assert.equal(await leave.textContent(),'End Jam');
  assert.ok(await leave.isEnabled());
  await requestEnd(2);
  await host.evaluate(()=>receive({type:'ended'}));
  await host.locator('#start').waitFor();
  assert.doesNotMatch(host.url(),/#jam=/);
  await host.close();
  console.log('PASS disconnect during End Jam retains the room until acknowledged');
}

(async()=>{
  const browser=await chromium.launch({executablePath:EDGE});
  const errors=[];
  try{
    await panelChecks(browser,errors);
    await arrivalChecks(browser,errors);
    await directChecks(browser,errors);
    await roomControlChecks(browser,errors);
    await confirmedJoinChecks(browser,errors);
    await dockingChecks(browser,errors);
    await chargedHypeChecks(browser,errors);
    await photoChecks(browser,errors);
    await startTwice(browser,errors);
    const page=await panel(browser,true,errors);
    for(const motion of ['reduce','no-preference']){
      await page.emulateMedia({reducedMotion:motion});
      const remove=page.getByRole('button',{name:'Remove two from the queue'});
      await remove.focus();
      await page.evaluate(()=>receive({type:'hype'}));
      assert.equal(await page.locator('#say').textContent(),'Hype!');
      assert.equal(await page.locator('#info').textContent(),motion==='reduce'?'Hype!':'2 listening');
      assert.ok(await remove.evaluate(b=>b.matches(':focus')));
      await page.waitForFunction(()=>document.querySelector('#jam-extension-root').shadowRoot.querySelector('#say').textContent!=='Hype!');
      assert.ok(await remove.evaluate(b=>b.matches(':focus')));
    }
    console.log('PASS Hype feedback and keyboard focus in both motion modes');
    await page.getByRole('button',{name:'Play three now'}).click();
    assert.equal(await page.evaluate(()=>sent.find(m=>m.type==='next').id),'three');
    await page.evaluate(()=>state('one',{track:{...track('one'),id:'copy'},position:0}));
    assert.equal(await page.evaluate(()=>local.position),0);
    // Room clock must be near the end to accept an ended event.
    await page.evaluate(()=>{
      local.position=199;local.playing=false;
      state('copy',{track:{...track('one'),id:'copy'},position:199,queue:[track('one')]});
      dispatchEvent(new CustomEvent('jam:change',{detail:JSON.stringify({reason:'ended'})}));
    });
    assert.equal(await page.evaluate(()=>sent.filter(m=>m.type==='next').at(-1).id),'one');
    await page.evaluate(()=>state('one',{position:0}));
    assert.ok(await page.evaluate(()=>local.playing&&local.position===0));
    console.log('PASS queue IDs and manual and automatic replay');

    await page.locator('#addToggle').click();
    await page.locator('#url').fill('https://soundcloud.com/a/delayed');
    await page.locator('#url').press('Enter');
    await page.waitForFunction(()=>!!window.finishLookup);
    await page.evaluate(()=>{location.hash='jam=otherroom';});
    await page.waitForFunction(()=>sent.some(m=>m.room==='otherroom'));
    await page.evaluate(()=>finishLookup());
    assert.equal(await page.evaluate(()=>sent.some(m=>m.type==='add')),false);
    console.log('PASS delayed link cannot cross rooms');

    for(const p of [page,await panel(browser,false,errors)]){
      await p.evaluate(()=>{sent.length=0;state('two');});
      await p.waitForFunction(()=>!!window.finishLoad);
      await p.evaluate(()=>state('three'));
      await p.waitForFunction(()=>local.url.endsWith('/three'));
      await p.evaluate(()=>finishLoad());
      assert.equal(await p.evaluate(()=>sent.some(m=>m.type==='play'&&!m.value)),false);
      assert.equal(await p.locator('#resync').isVisible(),false);
      assert.ok(await p.evaluate(()=>commands.some(([fn])=>fn==='cancelLoad')));
      await p.evaluate(()=>{window.finishLoad=null;state('two');});
      await p.waitForFunction(()=>!!window.finishLoad);
      await p.evaluate(()=>receive({type:'ended'}));
      await p.evaluate(()=>finishLoad());
      await p.locator('#start').waitFor();
    }
    console.log('PASS delayed host and guest failures after skip or leave');
    // Exercise the actual page adapter too, without opening SoundCloud or waiting for a load timeout.
    const adapter=await browser.newPage();
    adapter.on('pageerror',e=>errors.push(e.message));
    await adapter.route('**/*',route=>route.fulfill({contentType:'text/html',body:'<body></body>'}));
    await adapter.goto('https://soundcloud.com/a/one');
    await adapter.addScriptTag({path:content('player')});
    await adapter.evaluate(()=>{
      window.replies={};
      addEventListener('jam:reply',e=>{
        const {id,result}=JSON.parse(e.detail);replies[id]=result;
      });
      const call=(id,fn,...args)=>dispatchEvent(new CustomEvent('jam:cmd',{detail:JSON.stringify({id,fn,args})}));
      call(1,'loadTrack',location.href);
      call(2,'loadTrack',location.href);
      call(3,'cancelLoad');
    });
    await adapter.waitForFunction(()=>Object.keys(replies).length===3,null,{timeout:2000});
    assert.deepEqual(await adapter.evaluate(()=>replies),{1:false,2:false,3:true});
    console.log('PASS page adapter cancels pending loads on replacement and leave');
    const photos=await adapter.evaluate(async()=>{
      const read=()=>new Promise(resolve=>{
        addEventListener('jam:reply',e=>resolve(JSON.parse(e.detail).result),{once:true});
        dispatchEvent(new CustomEvent('jam:cmd',{detail:JSON.stringify({id:4,fn:'getAvatar'})}));
      });
      document.body.innerHTML='<header><button>Sign in</button></header><main><button><img src="https://i1.sndcdn.com/avatars-artist.jpg"></button></main>';
      const header=document.querySelector('header'),results=[await read()];
      header.innerHTML='<button><span aria-label="Ana’s avatar" style="display:block;width:32px;height:32px;background-image:url(https://i1.sndcdn.com/avatars-ana-t50x50.jpg?size=2)"></span></button>';
      results.push(await read());
      header.innerHTML='<button aria-label="Profile menu"><img width="30" height="30" src="https://i1.sndcdn.com/avatars-new-large.png"></button>';
      results.push(await read());
      header.innerHTML='<button aria-label="Profile menu">No photo</button>';
      results.push(await read());
      return results;
    });
    assert.deepEqual(photos,[null,'avatars-ana-t50x50.jpg','avatars-new-large.png','default']);
    console.log('PASS account avatar backgrounds, image elements and artist exclusion');
    assert.deepEqual(errors,[]);
  }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
