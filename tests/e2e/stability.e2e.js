// Real panel and sync loop in Edge. Control socket and player replies to reproduce races.
const {chromium}=require('playwright-core');
const assert=require('node:assert/strict');
const path=require('node:path');
const content=name=>path.resolve(__dirname,'../../extension/content',name+'.js');
const EDGE=process.env.EDGE||'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';

async function panel(browser,host,errors,inviteOnly=false,hash=''){
  const page=await browser.newPage();
  page.setDefaultTimeout(5000);
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/*',route=>route.fulfill({contentType:'text/html',body:'<body></body>'}));
  await page.goto('https://soundcloud.com/a/one#jam=original'+(hash||''));
  await page.evaluate(host=>{
    // Stands in for background.js: passes a message to this person's other tabs.
    const tabs=new BroadcastChannel('test-tabs'),heard=[];tabs.onmessage=e=>heard.forEach(fn=>fn(e.data,{},()=>{}));
    window.chrome.runtime={id:'fixture',getManifest:()=>({version:'test'}),onMessage:{addListener:fn=>heard.push(fn)},sendMessage:async m=>tabs.postMessage(m)};
    window.sent=[];window.commands=[];
    window.track=id=>({id,url:'https://soundcloud.com/a/'+id,title:id,artist:'a',duration:200});
    window.local={...track('one'),position:45,playing:true};
    window.receive=m=>socket.onmessage({data:JSON.stringify(m)});
    window.state=(id,changes={})=>receive({type:'state',track:track(id),playing:true,position:45,
      at:Date.now(),queue:[track('two'),track('three')],listeners:2,hostOnline:true,
      people:[{name:'Alex',host:true},{name:'Bea',host:false}],...changes});
    window.WebSocket=class{
      constructor(){window.socket=this;(window.sockets||=[]).push(this);this.readyState=1;queueMicrotask(()=>this.onopen());}
      close(){this.readyState=3;this.onclose?.();}
      send(data){
        const m=JSON.parse(data);sent.push(m);
        if(m.type==='enter'){
          if(window.gone&&!m.restore)return receive({type:'error',code:'gone',message:'This Jam has ended.'});
          const restore=()=>{receive({type:'welcome',room:m.room,host,key:host?'host-key':undefined,restore:host?'secret':undefined});state('one');};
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
  for(const name of ['sync','room-access','track-actions','jam'])await page.addScriptTag({path:content(name)});
  if(!host&&!inviteOnly)await page.locator('#join').click();
  return page;
}

async function chatChecks(browser,errors){
  const KEY='AAAAAAAAAAAAAAAAAAAAAA';
  // The room server only ever holds ciphertext: make and read it here the way another listener's browser would.
  const helpers=page=>page.evaluate(KEY=>{
    const raw=s=>Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0));
    const key=()=>crypto.subtle.importKey('raw',raw(KEY),'AES-GCM',false,['encrypt','decrypt']);
    window.line=async(n,text,more={})=>{
      const iv=crypto.getRandomValues(new Uint8Array(12));
      const body=new Uint8Array(await crypto.subtle.encrypt({name:'AES-GCM',iv},await key(),new TextEncoder().encode(text)));
      return{n,name:'Bea',text:btoa(String.fromCharCode(...iv,...body)).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,''),...more};
    };
    window.read=async data=>new TextDecoder().decode(await crypto.subtle.decrypt({name:'AES-GCM',iv:raw(data).slice(0,12)},await key(),raw(data).slice(12)));
  },KEY);
  const show=(page,lines)=>page.evaluate(async lines=>state('one',{chat:await Promise.all(lines.map(l=>line(...l)))}),lines);
  const texts=(page,want)=>page.waitForFunction(want=>[...document.querySelector('#jam-extension-root').shadowRoot.querySelectorAll('#messages li p')].map(p=>p.textContent).join('|')===want,want);
  const enter=async(host,key)=>{
    const page=await panel(browser,host,errors,false,key&&'&k='+key);await helpers(page);return page;
  };

  const locked=await enter(false);
  await show(locked,[[1,'secret']]);
  await locked.locator('#tabChat').click();
  await texts(locked,'Can’t read this message.');
  assert.ok(await locked.locator('#chatText').isDisabled(),'no key, no sending');
  await locked.close();

  const p=await enter(false,KEY);
  assert.ok(await p.evaluate(()=>!location.hash.includes('k=')),'the key leaves the address bar');
  // Joined from a preview, which has no chat, into an empty chat: the first message ever is still new.
  await show(p,[]);await show(p,[[1,'first']]);await p.locator('#unread').waitFor();
  await p.locator('#tabChat').click();assert.ok(await p.locator('#unread').isHidden());await p.locator('#tabMusic').click();
  await show(p,[[1,'<b>hi</b>\u202e']]);
  assert.ok(await p.locator('#chat').isHidden(),'chat stays in its own tab');
  await p.locator('#tabChat').click();
  assert.ok(await p.locator('#music').isHidden());
  await texts(p,'<b>hi</b>');
  await p.locator('#chatText').fill('yo');await p.locator('#chatText').press('Enter');
  await p.waitForFunction(()=>window.sent.some(m=>m.type==='chat'));
  const sent=await p.evaluate(()=>window.sent.find(m=>m.type==='chat').text);
  assert.ok(!sent.includes('yo')||sent.length>30,'sent sealed');
  assert.equal(await p.evaluate(d=>read(d),sent),'yo');
  await p.evaluate(text=>state('one',{chat:[{n:2,name:'Bea',text}]}),sent);await texts(p,'yo');
  await p.locator('#chatText').fill('too soon');await p.locator('#chatText').press('Enter');
  assert.equal(await p.locator('#chatText').inputValue(),'too soon','a second message within a second is kept, not lost');
  // Offline: it can't be sent, and it stays. Refused, or lost with the connection: it comes back.
  await p.evaluate(()=>{socket.readyState=3;state('one',{chat:[]});});
  assert.ok(await p.locator('#chatSend').isDisabled());await p.locator('#chatText').press('Enter');
  assert.equal(await p.locator('#chatText').inputValue(),'too soon');
  await p.evaluate(()=>{socket.readyState=1;state('one',{chat:[]});});
  await p.waitForTimeout(1100);
  const sendAgain=async()=>{const n=await p.evaluate(()=>sent.filter(m=>m.type==='chat').length);await p.locator('#chatText').press('Enter');
    await p.waitForFunction(n=>sent.filter(m=>m.type==='chat').length>n,n);assert.equal(await p.locator('#chatText').inputValue(),'');};
  await sendAgain();
  await p.evaluate(()=>receive({type:'error',code:'slow',message:'Slow down'}));
  assert.equal(await p.locator('#chatText').inputValue(),'too soon','a refused message comes back');
  // Typing the next one meanwhile: neither is lost. The next is sent first, then the failed one is back.
  const lost=async(fail,want)=>{
    await p.waitForTimeout(1100);await sendAgain();
    await p.locator('#chatText').fill('typing this');await p.locator('#chatText').press('Enter');
    assert.equal(await p.locator('#chatText').inputValue(),'typing this','one message at a time');
    await p.evaluate(fail);await p.waitForFunction(()=>socket.readyState===1);await p.waitForTimeout(300);
    await p.evaluate(()=>state('one',{chat:[]}));
    assert.equal(await p.locator('#chatText').inputValue(),'typing this');
    await p.waitForTimeout(1100);await sendAgain();
    await p.evaluate(()=>state('one',{chat:[{n:8,name:'Bea',text:sent.findLast(m=>m.type==='chat').text}]}));
    await texts(p,'typing this');assert.equal(await p.locator('#chatText').inputValue(),'too soon');
    await p.evaluate(()=>state('one',{chat:[]}));
  };
  await lost(()=>receive({type:'error',code:'slow',message:'Slow down'}));
  await lost(()=>new Promise(r=>{const old=socket;socket.close();const t=setInterval(()=>{if(socket!==old){clearInterval(t);r();}},50);}));
  await p.waitForTimeout(1100);await sendAgain();
  await p.evaluate(()=>socket.close());
  await p.waitForFunction(()=>document.querySelector('#jam-extension-root').shadowRoot.getElementById('chatText').value==='too soon');
  await p.evaluate(()=>state('one',{chat:[]}));
  await p.waitForTimeout(1100);await sendAgain();
  await p.evaluate(()=>state('one',{chat:[{n:9,name:'Bea',text:sent.findLast(m=>m.type==='chat').text}]}));
  await texts(p,'too soon');await p.evaluate(()=>socket.close());await p.waitForFunction(()=>socket.readyState===1);await p.waitForTimeout(200);
  assert.equal(await p.locator('#chatText').inputValue(),'','a delivered message does not');
  await p.evaluate(()=>state('one',{chat:[]}));
  for(const [width,height] of [[1366,650],[1280,600]]){
    await p.setViewportSize({width,height});
    assert.ok(await p.evaluate(()=>{
      const s=document.querySelector('#jam-extension-root').shadowRoot,body=s.querySelector('.body');
      return s.getElementById('chatText').getBoundingClientRect().bottom<=body.getBoundingClientRect().bottom;
    }),'message field visible without scrolling at '+width+'x'+height);
  }
  await p.locator('#tabMusic').click();
  await show(p,[[1,'a'],[2,'and again']]);
  await p.locator('#unread').waitFor();
  assert.equal(await p.locator('#unread').textContent(),'2','the Chat tab counts new messages');
  await p.locator('#tabChat').click();
  assert.ok(await p.locator('#unread').isHidden());
  await p.locator('#min').click();
  await show(p,[[3,'a'],[4,'over here']]);
  await p.waitForFunction(()=>document.querySelector('#jam-extension-root').shadowRoot.getElementById('arrival').textContent==='Bea: over here');
  // Folded, the notice goes after 5 s; the ring on the pill stays until the messages are seen.
  const marked=()=>p.evaluate(()=>document.querySelector('#jam-extension-root').shadowRoot.getElementById('dock').classList.contains('unread'));
  assert.ok(await marked());assert.match(await p.locator('#open').getAttribute('aria-label'),/new messages/);
  await p.locator('#open').click();assert.equal(await marked(),false,'opening the chat clears the mark');
  assert.equal(await p.locator('#messages .del').count(),0,'a guest cannot delete messages');
  await p.close();

  const h=await enter(true,KEY);
  await show(h,[[7,'<img src=x onerror=window.pwned=1>',{name:'Bea · Host',avatar:'"><img src=x onerror=window.pwned=1>'}]]);
  await h.locator('#tabChat').click();
  await texts(h,'<img src=x onerror=window.pwned=1>');
  assert.equal(await h.locator('#messages img').count(),0,'message text and a bad avatar stay text');
  assert.equal(await h.locator('#messages .host-label').count(),0,'a name cannot fake the host badge');
  await h.locator('#messages li').hover();await h.locator('#messages .del').click();
  assert.equal(await h.evaluate(()=>window.sent.find(m=>m.type==='deleteChat').n),7);
  assert.equal(await h.evaluate(()=>window.pwned),undefined);
  await h.close();console.log('PASS encrypted chat: keys, newcomers without one, hostile text, folded notice');
}

async function chatTimeChecks(browser,errors){
  const KEY='AAAAAAAAAAAAAAAAAAAAAA';
  for(const host of [false,true]){
    const p=await panel(browser,host,errors,false,'&k='+KEY);
    await p.evaluate(async KEY=>{
      const key=await crypto.subtle.importKey('raw',Uint8Array.from(atob(KEY+'=='),c=>c.charCodeAt(0)),'AES-GCM',false,['encrypt']);
      window.line=async(n,text,song)=>{const iv=crypto.getRandomValues(new Uint8Array(12)),c=new Uint8Array(await crypto.subtle.encrypt({name:'AES-GCM',iv},key,new TextEncoder().encode(text)));
        return{n,name:'Bea',song,text:btoa(String.fromCharCode(...iv,...c)).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'')};};
      window.lines=[await line(1,'1:18 the drop, not 9:99 or 1:2:3:4 or 59:59','one'),await line(2,'0:30 was better','before')];
      state('one',{chat:lines});
    },KEY);
    await p.locator('#tabChat').click();
    const times=p.locator('#messages .at');
    await times.first().waitFor();
    assert.deepEqual(await times.allTextContents(),['1:18'],'only a time inside the current song counts');
    assert.equal(await p.locator('#messages button.at').count(),host?1:0,'only the host can press it');
    if(host){
      await p.evaluate(()=>{sent.length=0;commands.length=0;});
      await times.first().click();
      await p.waitForFunction(()=>sent.some(m=>m.type==='seek'));
      assert.ok(await p.evaluate(()=>commands.some(([fn,at])=>fn==='seek'&&at===78)&&Math.abs(sent.find(m=>m.type==='seek').value-78)<1),'player and room both jump');
      await p.evaluate(()=>{local.waiting=true;commands.length=0;state('one',{chat:lines});});
      await times.first().click();
      await p.waitForFunction(()=>/Can’t jump/.test(document.querySelector('#jam-extension-root').shadowRoot.getElementById('toast').textContent));
      assert.equal(await p.evaluate(()=>commands.some(([fn])=>fn==='seek')),false,'no jump inside an ad');
      await p.evaluate(()=>{local.waiting=false;local.url=track('three').url;state('three',{chat:lines});});
      await times.first().waitFor({state:'detached'});
    }else{
      for(const width of [1920,1280]){
        await p.setViewportSize({width,height:650});
        const [field,add,body,form]=await Promise.all(['#chatText','#chatTime','.body','#chatForm'].map(q=>p.locator(q).boundingBox()));
        assert.ok(add.y>=field.y+field.height&&add.y+add.height<=body.y+body.height&&field.width===form.width,'Add timestamp sits under the field at '+width);
      }
      await p.locator('#chatText').fill('love');
      await p.locator('#chatTime').click();
      assert.match(await p.locator('#chatText').inputValue(),/^love 0:4\d $/,'the song’s time goes into the message');
      assert.ok(await p.locator('#chatText').evaluate(f=>f.matches(':focus')));
    }
    await p.close();
  }
  console.log('PASS times in chat: added from the song, pressed by the host only, ignored in ads and after the song');
}

async function welcomeChecks(browser,errors){
  const page=await browser.newPage();
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/*',route=>route.fulfill({contentType:'text/html',body:'<body></body>'}));
  const load=async()=>{
    await page.goto('https://soundcloud.com/discover');
    await page.evaluate(()=>{window.chrome.runtime={id:'fixture',getManifest:()=>({version:'test'})};});
    for(const name of ['sync','room-access','track-actions','jam'])await page.addScriptTag({path:content(name)});
  };
  await load();
  await page.getByRole('button',{name:'Got it'}).click();
  assert.ok(await page.locator('#panel').isHidden());
  await load();
  assert.ok(await page.locator('#panel').isHidden(),'welcome shows once');
  // The Jam stays beside SoundCloud's centred 1240px column when the margin allows, folded or open.
  const box=id=>page.evaluate(id=>{const r=document.querySelector('#jam-extension-root').shadowRoot.getElementById(id).getBoundingClientRect();return{left:r.left,width:r.width};},id);
  // Narrow windows fold to a 48px corner button; wide ones are unchanged.
  for(const [width,expected] of [[2560,340],[1905,300.5],[1366,260]]){
    await page.setViewportSize({width,height:800});
    for(const open of [false,true]){
      if(await page.locator('#panel').isVisible()!==open)await page.locator('#open').click();
      for(const id of open?['pill','panel']:['pill']){
        await page.waitForTimeout(300); // the panel's opening animation
        const b=await box(id),want=width<1839&&!open?48:expected;
        assert.ok(Math.abs(b.width-want)<1,`${id} at ${width}: ${b.width}`);
        if(width>=1905)assert.ok(b.left>=(width+1240)/2,`${id} covers the column at ${width}`);
      }
    }
  }
  // A crowd must not push the header's buttons out of the panel or squash them.
  await page.evaluate(()=>{
    const s=document.querySelector('#jam-extension-root').shadowRoot,get=id=>s.getElementById(id);
    if(get('panel').hidden)get('open').click();
    for(const id of ['peopleToggle','copy','settingsToggle'])get(id).hidden=false;
    get('faces').replaceChildren(...'ABCD'.split('').map(t=>Object.assign(document.createElement('span'),{textContent:t})));
  });
  for(const width of [2560,1905,1366,320]){
    await page.setViewportSize({width,height:800});
    const bad=await page.evaluate(()=>{
      const s=document.querySelector('#jam-extension-root').shadowRoot,box=id=>s.getElementById(id).getBoundingClientRect(),panel=box('panel');
      return['peopleToggle','copy','settingsToggle','min'].filter(id=>{const b=box(id);return b.width<28||b.left<panel.left||b.right>panel.right;});
    });
    assert.deepEqual(bad,[],'header buttons cut off or squashed at '+width);
  }
  await page.setViewportSize({width:1366,height:800});
  // The empty strip beside the folded button must not swallow clicks meant for SoundCloud.
  await page.locator('#open').click();
  await page.waitForTimeout(300);
  const b=await box('pill');
  assert.ok(await page.evaluate(x=>document.elementFromPoint(x,800-100)?.id!=='jam-extension-root',b.left-60),'folded Jam blocks the page');
  await page.close();console.log('PASS first-visit welcome in the panel, once');
}

async function directChecks(browser,errors){
  const p=await panel(browser,true,errors);
  await p.evaluate(()=>Object.defineProperty(navigator,'clipboard',{
    configurable:true,value:{writeText:async url=>{window.copiedInvite=url;}}
  }));
  // Song and artist names use SoundCloud's own link when the page has one, else a new tab.
  await p.evaluate(()=>{
    window.opened=[];window.open=url=>window.opened.push(url);
    document.body.insertAdjacentHTML('beforeend','<a id="native" href="/a">a</a>');
    document.getElementById('native').onclick=e=>{e.preventDefault();window.nativeClicked=true;};
  });
  await p.locator('#artist').click();
  await p.locator('#title').click();
  assert.deepEqual(await p.evaluate(()=>[window.nativeClicked,window.opened]),[true,['https://soundcloud.com/a/one']]);
  await p.locator('#copy').click();
  assert.match(await p.evaluate(()=>window.copiedInvite),/^https:\/\/soundcloud-jam-server\.onrender\.com\/join\/original#k=[\w-]{22}$/);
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

// The queue shows whole rows, long titles take two lines, any artwork leaves the pill readable, and nothing moves by itself.
async function panelLookChecks(browser,errors){
  const p=await panel(browser,true,errors);
  await p.evaluate(()=>{
    const canvas=document.createElement('canvas');canvas.width=canvas.height=8;
    const x=canvas.getContext('2d');x.fillStyle='#fff';x.fillRect(0,0,8,8);const white=canvas.toDataURL();
    window.fetch=async url=>String(url).includes('oembed')?{ok:true,json:async()=>({thumbnail_url:white})}:{ok:false};
    local.url=track('white').url;
    state('white',{track:{...track('white'),title:'A very long track title that cannot fit on a single line (Extended Instrumental Mix)'},
      queue:Array.from({length:9},(_,i)=>({...track('q'+i),artist:'An artist with quite a long name',addedBy:i%2?undefined:'Somebody Longname'}))});
  });
  for(const [width,height,rows] of [[1366,650,2],[1366,800,3],[1920,900,4],[2560,1100,5]]){
    await p.setViewportSize({width,height});await p.waitForTimeout(50);
    for(const top of [0,70,9999]){
      const cut=await p.evaluate(async top=>{
        const list=document.querySelector('#jam-extension-root').shadowRoot.getElementById('queue');
        list.scrollTop=top;await new Promise(done=>setTimeout(done,250));
        const box=list.getBoundingClientRect(),seen=[...list.children].map(li=>li.getBoundingClientRect()).filter(r=>r.bottom>box.top+1&&r.top<box.bottom-1);
        return{rows:seen.length,cut:seen.filter(r=>r.top<box.top-1||r.bottom>box.bottom+1).length};
      },top);
      assert.deepEqual(cut,{rows,cut:0},'partly hidden queue rows at '+width+'x'+height+' scrolled '+top);
    }
  }
  const look=await p.evaluate(()=>{
    const s=document.querySelector('#jam-extension-root').shadowRoot,title=s.querySelector('.title');
    return{lines:Math.round(title.clientHeight/parseFloat(getComputedStyle(title).lineHeight)),
      credit:[...s.querySelectorAll('#queue li:first-child small')].at(-1).scrollWidth>0,
      body:s.querySelector('#pillTint stop').getAttribute('stop-color').match(/\d+/g).map(Number),
      moving:s.getAnimations?.().filter(a=>a.playState==='running'&&a.effect.getTiming().iterations===Infinity).length||0};
  });
  assert.equal(look.lines,2);assert.ok(look.credit);
  assert.ok(Math.max(...look.body)<=70,'white artwork leaves the pill too light for its text: '+look.body);
  assert.equal(look.moving,0,'something animates on its own');
  await p.close();console.log('PASS whole queue rows at four sizes, two-line titles, readable pill on white artwork, no idle animation');
}

async function visibleLeaveChecks(browser,errors){
  const p=await panel(browser,false,errors),h=await panel(browser,true,errors);
  // Leave sits in the pill whether the panel is open or folded, and still fits beside Resync and in the host's question.
  const fits=page=>page.evaluate(()=>{
    const s=document.querySelector('#jam-extension-root').shadowRoot,box=id=>s.getElementById(id).getBoundingClientRect(),pill=box('pill'),b=box('leave'),open=box('open');
    return b.width>0&&b.right<=pill.right-4&&b.left>=open.right&&s.querySelector('#open b').getBoundingClientRect().right<=open.right;
  });
  await p.evaluate(()=>{local.playing=false;dispatchEvent(new CustomEvent('jam:change',{detail:JSON.stringify({reason:'pause',state:local})}));});
  await h.waitForTimeout(600); // clicks right after the buttons swap are ignored
  await h.locator('#leave').click();
  assert.equal(await h.locator('#leave').textContent(),'End for everyone?');
  for(const [page,width] of [[p,1920],[p,1280],[h,1920],[h,1280]]){
    await page.setViewportSize({width,height:800});await page.waitForTimeout(50);
    assert.ok(await fits(page),'Leave does not fit at '+width);
  }
  await p.locator('#resync').click();
  await h.waitForFunction(()=>document.querySelector('#jam-extension-root').shadowRoot.querySelector('#leave').textContent==='End Jam',null,{timeout:4000});
  await h.locator('#leave').dblclick();
  assert.equal(await h.evaluate(()=>sent.some(m=>m.type==='end')),false,'a double-click does not end the Jam');
  // Older versions can still send a Hype: nothing happens here.
  await h.evaluate(()=>receive({type:'hype',big:true}));
  await h.evaluate(()=>state('one',{track:{...track('one'),addedBy:'Bea'}}));
  assert.equal(await h.locator('#trackCredit').textContent(),'Added by Bea');
  await h.evaluate(()=>state('one'));
  assert.ok(await h.locator('#trackCredit').isHidden());
  await h.close();
  await p.setViewportSize({width:1920,height:800});
  // The edge spikes with the music only while folded; opening the panel settles it back to the plain capsule.
  await p.emulateMedia({reducedMotion:'no-preference'});
  await p.evaluate(()=>{setInterval(()=>dispatchEvent(new CustomEvent('jam:level',{detail:(window.beat=!window.beat)?'.9,.5,.3,1,0,0,0':'.5,.3,.2,0,0,0,0'})),90);});
  const reach=()=>p.evaluate(async()=>{
    const s=document.querySelector('#jam-extension-root').shadowRoot;let most=0;
    for(let i=0;i<20;i++){await new Promise(r=>setTimeout(r,30));const e=s.getElementById('edge').getBBox();most=Math.max(most,e.height-s.getElementById('pill').offsetHeight);}
    return most;
  });
  await p.waitForTimeout(600);
  assert.ok(await reach()<1,'spikes while the panel is open');
  await p.locator('#min').click();
  assert.ok(await p.locator('#panel').isHidden());
  assert.ok(await reach()>4,'no spikes on the folded pill');
  await p.locator('#open').click();await p.waitForTimeout(700);
  assert.ok(await reach()<1,'opening the panel does not settle the edge');
  await p.locator('#min').click();
  await p.getByRole('button',{name:'Leave',exact:true}).click();
  await p.locator('#start').waitFor();
  assert.equal(await p.evaluate(()=>sent.some(m=>m.type==='end')),false,'guest leave never ends the room');
  assert.ok(await p.locator('#leave').isHidden());
  await p.close();
  const d=await panel(browser,false,errors,true);
  await d.locator('#join').dblclick();
  assert.ok(await d.locator('#leave').isVisible(),'double-clicking Join does not leave again');
  await d.waitForTimeout(600);
  await d.evaluate(()=>{sent.length=0;});
  await d.locator('#leave').dblclick();
  await d.waitForTimeout(100);
  assert.ok(await d.locator('#start').isVisible(),'double-clicking Leave does not start a new Jam');
  assert.equal(await d.evaluate(()=>sent.some(m=>m.type==='enter')),false);
  await d.close();console.log('PASS Leave in the pill: folded, beside Resync, host question, double-clicks; edge spikes only while folded');
}

async function oneJamChecks(browser,errors){
  const ctx=await browser.newContext(); // tabs of one person share a profile
  const mine=await panel(ctx,true,errors),other=await panel(ctx,false,errors,false,'-other');
  await mine.locator('#start').waitFor();
  await mine.waitForFunction(()=>sent.some(m=>m.type==='end'));
  assert.ok(await mine.evaluate(()=>sent.some(m=>m.type==='end')),'joining a friend ends your own Jam in another tab');
  assert.match(await mine.locator('#toast').textContent(),/Your Jam ended/);
  assert.ok(await other.locator('#leave').isVisible(),'the joined Jam stays');
  const third=await panel(ctx,false,errors,true,'-third');
  await third.waitForTimeout(200);
  assert.ok(await other.locator('#leave').isVisible(),'only looking at an invite ends nothing');
  // The invite opened in the tab that was hosting: its old Jam is ended through the key left behind.
  await third.evaluate(()=>sessionStorage.setItem('jam-key-my-old-jam','k'));
  await third.locator('#join').click();
  await other.locator('#start').waitFor();
  assert.equal(await other.evaluate(()=>sent.some(m=>m.type==='end')),false,'a guest only leaves');
  await third.waitForFunction(()=>sent.some(m=>m.type==='enter'&&m.room==='my-old-jam'&&m.key==='k'));
  assert.equal(await third.evaluate(()=>sessionStorage.getItem('jam-key-my-old-jam')),null);
  await ctx.close();
  // Trying your own invite in another tab must not end the Jam.
  const own=await browser.newContext(),host=await panel(own,true,errors);await panel(own,false,errors);
  await host.waitForTimeout(200);
  assert.ok(await host.locator('#leave').isVisible());assert.equal(await host.evaluate(()=>sent.some(m=>m.type==='end')),false);
  await own.close();console.log('PASS one Jam at a time: joining a friend ends your own, in this tab or another');
}

async function roomControlChecks(browser,errors){
  const p=await panel(browser,false,errors);
  assert.ok(await p.getByRole('button',{name:'Leave',exact:true}).isVisible());
  assert.ok(await p.locator('#roomSettings').isHidden());
  await p.evaluate(()=>state('one',{guestQueueOpen:false}));
  assert.ok(await p.locator('#url').isDisabled());
  assert.ok(await p.locator('.person-actions').count()===0);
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
  const second=p.locator('.listener').filter({has:p.locator('.listener-name',{hasText:'Guest (2)'})});
  await second.locator('summary').click();
  let confirmation;
  p.once('dialog',d=>{confirmation=d.message();return d.accept();});
  await second.getByRole('button',{name:'Remove from Jam'}).click();
  assert.match(confirmation,/Remove Guest \(2\)/);
  assert.ok(await p.evaluate(()=>sent.some(m=>m.type==='removeListener'&&m.id==='second')));
  const first=p.locator('.listener').filter({has:p.locator('.listener-name',{hasText:'Guest (1)'})});
  await first.locator('summary').click();
  p.once('dialog',d=>d.accept());
  await first.getByRole('button',{name:'Make host',exact:true}).click();
  assert.ok(await p.evaluate(()=>sent.some(m=>m.type==='transfer'&&m.id==='first')));
  await p.locator('#settingsToggle').click();
  await p.locator('#lockJam').check();
  assert.ok(await p.evaluate(()=>sent.some(m=>m.type==='lock'&&m.locked)));
  await p.evaluate(()=>{
    receive({type:'role',host:false,name:'Alex'});
    state('one',{guestQueueOpen:false});
  });
  assert.ok(await p.locator('.person-actions').count()===0);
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
  // A strong hit lifts the folded pill's edge well past 9px, above or below.
  await host.setViewportSize({width:1920,height:800});
  await host.locator('#min').click();
  await host.emulateMedia({reducedMotion:'no-preference'});
  await host.evaluate(()=>dispatchEvent(new CustomEvent('jam:level',{detail:'1,.5,.3,1,0,0,1'})));
  await host.waitForFunction(()=>{const b=document.querySelector('#jam-extension-root').shadowRoot.getElementById('edge').getBBox();return Math.max(-b.y,b.y+b.height-48)>9;});
  const bounds=await host.locator('#edge').boundingBox();
  const box=await host.locator('#pill').boundingBox();
  assert.ok(bounds.x>=0&&bounds.x+bounds.width<=1920&&bounds.y>=box.y-26);
  assert.ok(bounds.y+bounds.height<=box.y+box.height+26);
  await host.emulateMedia({reducedMotion:'reduce'});
  await host.waitForFunction(()=>document.querySelector('#jam-extension-root').shadowRoot.getElementById('edge').getBBox().y>=0);
  assert.equal(await host.locator('.dot').first().evaluate(dot=>getComputedStyle(dot,'::after').animationName),'none');
  await host.locator('#open').click();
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




async function transitionAudioChecks(browser,errors){
  const p=await browser.newPage();p.on('pageerror',e=>errors.push(e.message));
  await p.route('**/*',route=>route.fulfill({contentType:'text/html',body:'<body><a class="playbackSoundBadge__titleLink" href="/a/one" title="One"></a><a class="playbackSoundBadge__lightLink" title="Artist"></a><div class="playbackTimeline__progressWrapper" aria-valuemax="100"></div><button class="playControl playing"></button></body>'}));
  await p.goto('https://soundcloud.com/a/one');
  await p.evaluate(()=>{
    window.starts=[];
    HTMLMediaElement.prototype.play=function(){if(Object.hasOwn(this,'paused'))this.paused=false;starts.push({path:document.querySelector('.playbackSoundBadge__titleLink').getAttribute('href'),muted:this.muted});return Promise.resolve();};
    HTMLMediaElement.prototype.pause=function(){if(Object.hasOwn(this,'paused'))this.paused=true;};
    window.stream=new Audio();
    for(const [key,value] of Object.entries({duration:100,currentTime:99.95,readyState:4,paused:false,src:'blob:original'}))Object.defineProperty(stream,key,{value,writable:true,configurable:true});
    // SoundCloud registered its ended handler before Jam captured the audio element.
    stream.addEventListener('ended',()=>{
      document.querySelector('.playbackSoundBadge__titleLink').href='/a/unrelated';
      stream.currentTime=0;stream.duration=150;stream.src='blob:unrelated';stream.play();
    });
  });
  await p.addScriptTag({path:content('player')});
  const result=await p.evaluate(async()=>{
    let id=0;const call=(fn,...args)=>new Promise(resolve=>{
      const request='transition-'+(++id),reply=e=>{const m=JSON.parse(e.detail);if(m.id===request){removeEventListener('jam:reply',reply);resolve(m.result);}};
      addEventListener('jam:reply',reply);dispatchEvent(new CustomEvent('jam:cmd',{detail:JSON.stringify({id:request,fn,args})}));
    });
    await stream.play();
    await call('setEndPlan',{token:'one',current:'https://soundcloud.com/a/one',next:'https://soundcloud.com/a/queued',duration:100,enabled:true});
    stream.dispatchEvent(new Event('timeupdate'));stream.dispatchEvent(new Event('ended'));
    const firstMuted=stream.muted;
    await call('cancelLoad',true);const keptAcrossState=stream.muted;
    document.querySelector('.playbackSoundBadge__titleLink').href='/a/queued';
    document.querySelector('.playbackTimeline__progressWrapper').setAttribute('aria-valuemax','200');
    stream.src='blob:queued';stream.duration=200;stream.currentTime=.1;
    const loaded=await call('loadTrack','https://soundcloud.com/a/queued');
    const restored=stream.muted;
    await call('loadTrack','https://soundcloud.com/a/queued'); // opening it again keeps the guard against a late autoplay
    await call('setEndPlan',{token:'queued',current:'https://soundcloud.com/a/queued',next:null,duration:200,enabled:false});
    // A second autoplay attempt after the queue track starts is also silent before native play.
    document.querySelector('.playbackSoundBadge__titleLink').href='/a/unrelated-again';stream.src='blob:unrelated-again';
    await stream.play();const lateMuted=stream.muted;
    await call('setEndPlan',null);const restoredOnLeave=stream.muted;
    stream.muted=true;await call('holdTrack','https://soundcloud.com/a/queued',false);await call('cancelLoad');const userMute=stream.muted;
    stream.muted=false;stream.volume=.37;await call('holdTrack','https://soundcloud.com/a/queued',false);await call('cancelLoad');
    await call('holdTrack','https://soundcloud.com/a/queued',false,500);
    await new Promise(r=>setTimeout(r,600));const releasedLease=stream.muted;
    await call('holdTrack','https://soundcloud.com/a/queued',false);
    const replacement=new Audio();
    for(const [key,value] of Object.entries({duration:200,currentTime:.1,readyState:4,paused:false,src:'blob:replacement'}))Object.defineProperty(replacement,key,{value,writable:true,configurable:true});
    await replacement.play();const replacementHeld=replacement.muted;
    document.querySelector('.playbackSoundBadge__titleLink').href='/a/queued';document.querySelector('.playbackTimeline__progressWrapper').setAttribute('aria-valuemax','200');
    await call('loadTrack','https://soundcloud.com/a/queued');const replacementReleased=!replacement.muted,oldPaused=stream.paused;
    replacement.src='blob:quality-refresh';await replacement.play();
    replacement.currentTime=.2;replacement.dispatchEvent(new Event('timeupdate'));
    await new Promise(r=>setTimeout(r,1600));replacement.currentTime=.5;replacement.dispatchEvent(new Event('timeupdate'));
    const qualityRecovered=!replacement.muted;
    await call('setEndPlan',null);
    document.querySelector('.playbackSoundBadge__titleLink').href='/a/unrelated';
    document.querySelector('.playbackTimeline__progressWrapper').setAttribute('aria-valuemax','150');
    replacement.duration=150;replacement.src='blob:cached-source';
    const cachedSource=replacement.src;
    const FakeSound=function(){};FakeSound.prototype.resource_type='sound';
    FakeSound.resolve=async()=>({hold(){},release(){}});
    let gateInitialized=false;
    window.webpackJsonp=[];window.webpackJsonp.push=payload=>{
      const r={c:{sound:{exports:FakeSound},manager:{exports:{restoreSoundStore:{},getCurrentSound(){},playSource(){
        document.querySelector('.playbackSoundBadge__titleLink').href='/a/queued';document.querySelector('.playbackTimeline__progressWrapper').setAttribute('aria-valuemax','200');replacement.duration=200;replacement.currentTime=.1;
      }}},ads:{exports:{isAdBreakActive:()=>false,getCurrentAdSound(){}}},layout:{exports:{getCurrentLayoutInfo:()=>{throw new Error("Layout not mounted yet");}}}},m:{signup:(module)=>{module.exports={playbackSignUpWallStore:{},playWithSignupWall:async fn=>{gateInitialized=true;fn();}};}}};
      const require=id=>{const module={exports:{}};r.m[id](module);r.c[id]=module;return module.exports;};
      Object.values(payload[1])[0]({}, {}, Object.assign(require,r));
    };
    const pageBefore=location.href;
    const cachedRecovered=await call('loadTrack','https://soundcloud.com/a/queued');
    if(location.href!==pageBefore)throw new Error('Native loading navigated the page');
    const cachedRestored=!replacement.muted&&replacement.src===cachedSource;
    if(!gateInitialized)throw new Error('Restored sessions must initialize and use the native signup gate');
    await call('setEndPlan',null);
    await call('setEndPlan',{current:'https://soundcloud.com/a/one',next:null,duration:100,enabled:false});
    document.querySelector('.playbackSoundBadge__titleLink').href='/a/one';stream.currentTime=99.95;stream.duration=100;stream.src='blob:original';
    stream.dispatchEvent(new Event('timeupdate'));stream.dispatchEvent(new Event('ended'));const emptyQueueMuted=stream.muted;
    return{starts,firstMuted,keptAcrossState,loaded,restored,lateMuted,restoredOnLeave,userMute,releasedLease,replacementHeld,replacementReleased,oldPaused,qualityRecovered,cachedRecovered,cachedRestored,emptyQueueMuted,volume:stream.volume};
  });
  assert.equal(result.firstMuted,true,'silence precedes the native autoplay even when its ended listener runs first');
  assert.equal(result.keptAcrossState,true,'room track changes cannot release the guard');
  assert.equal(result.loaded,true);assert.equal(result.restored,false,'queued playback restores initial mute state');
  assert.equal(result.lateMuted,true);assert.equal(result.restoredOnLeave,false);
  assert.equal(result.replacementHeld,true);assert.equal(result.replacementReleased,true);assert.equal(result.oldPaused,true,'a replaced stream cannot become audible alongside the selected stream');assert.equal(result.qualityRecovered,true,'a same-track quality refresh cannot leave playback muted');assert.equal(result.cachedRecovered,true,'a cached target can resume without a new source or metadata event');assert.equal(result.cachedRestored,true);
  assert.equal(result.userMute,true);assert.equal(result.releasedLease,false,'an unacknowledged next request has a bounded mute lease');assert.equal(result.emptyQueueMuted,false,'the host still gets native autoplay with no shared queue');assert.ok(Math.abs(result.volume-.37)<.001);
  assert.ok(result.starts.slice(0,-1).filter(s=>s.path.includes('unrelated')).every(s=>s.muted),'no wrong track starts audibly');
  await p.close();console.log('PASS autoplay is silent before the queue handoff and on late overrides; mute settings survive cancellation and leave');
}

async function mediaAdapterChecks(browser,errors){
  const p=await browser.newPage();p.on('pageerror',e=>errors.push(e.message));
  await p.route('**/*',route=>route.fulfill({contentType:'text/html',body:'<body><a class="playbackSoundBadge__titleLink" href="/a/one" title="One"></a><a class="playbackSoundBadge__lightLink" title="Artist"></a><div class="playbackTimeline__progressWrapper" aria-valuemax="200"></div><button class="playControl playing"></button></body>'}));
  await p.goto('https://soundcloud.com/a/one');
  await p.evaluate(()=>{HTMLMediaElement.prototype.play=function(){return Promise.resolve();};});
  await p.addScriptTag({path:content('player')});
  const states=await p.evaluate(async()=>{
    const audio=new Audio();
    for(const [key,value] of Object.entries({duration:200,currentTime:40,readyState:4,paused:false}))Object.defineProperty(audio,key,{value,writable:true,configurable:true});
    await audio.play();
    let id=0;
    const read=()=>new Promise(resolve=>{
      const request='media-'+(++id);const reply=e=>{const m=JSON.parse(e.detail);if(m.id===request){removeEventListener('jam:reply',reply);resolve(m.result);}};
      addEventListener('jam:reply',reply);dispatchEvent(new CustomEvent('jam:cmd',{detail:JSON.stringify({id:request,fn:'getState',args:[]})}));
    });
    const values=[(await read()).waiting];
    audio.dispatchEvent(new Event('waiting'));values.push((await read()).waiting);
    audio.currentTime=41;audio.dispatchEvent(new Event('timeupdate'));values.push((await read()).waiting);
    audio.readyState=1;values.push((await read()).waiting);
    audio.readyState=4;audio.duration=30;values.push((await read()).waiting);
    audio.duration=200;values.push((await read()).waiting);
    audio.dispatchEvent(new Event('stalled'));document.querySelector('.playControl').classList.remove('playing');
    values.push((await read()).waiting);
    return values;
  });
  assert.deepEqual(states,[false,true,false,true,true,false,false]);
  const unsupported=await p.evaluate(async()=>{
    window.webpackJsonp=[];
    const original=Date.now;let time=0;Date.now=()=>time+=20000;
    try{return await new Promise(resolve=>{
      const id='unsupported';const reply=e=>{const m=JSON.parse(e.detail);if(m.id===id){removeEventListener('jam:reply',reply);resolve({result:m.result,url:location.href,queued:window.webpackJsonp.length});}};
      addEventListener('jam:reply',reply);dispatchEvent(new CustomEvent('jam:cmd',{detail:JSON.stringify({id,fn:'loadTrack',args:['https://soundcloud.com/a/unavailable']})}));
    });}finally{Date.now=original;}
  });
  assert.match(unsupported.result,/in-place playback is unavailable/);
  assert.equal(unsupported.queued,0,'do not insert startup entries before the native runtime is ready');
  assert.equal(unsupported.url,'https://soundcloud.com/a/one','unsupported players never navigate as a fallback');
  await p.close();console.log('PASS actual media adapter waiting, advancing recovery, stream mismatch and deliberate pause');
}

async function pausedInAdChecks(browser,errors){
  const p=await panel(browser,false,errors);
  await p.evaluate(()=>{
    // An ad is playing (another length) when the host pauses: the guest stops too, and the ad is not skipped.
    local.waiting=true;local.duration=30;local.position=3;commands.length=0;state('one',{playing:false});
  });
  await p.waitForFunction(()=>!local.playing);
  await p.evaluate(()=>{local.waiting=false;}); // a paused player no longer reads as interrupted
  await p.waitForTimeout(1200);
  assert.deepEqual(await p.evaluate(()=>commands.map(([fn])=>fn).filter(fn=>['play','pause','seek','loadTrack'].includes(fn))),['pause']);
  await p.evaluate(()=>{commands.length=0;state('one',{playing:true});});
  await p.waitForFunction(()=>local.playing);
  assert.equal(await p.evaluate(()=>commands.some(([fn])=>fn==='seek')),false,'resuming does not skip the ad either');
  await p.close();console.log('PASS a host pause reaches a guest during an ad without skipping it');
}

async function feedbackChecks(browser,errors){
  const p=await panel(browser,false,errors);
  await p.evaluate(()=>{local.waiting=true;commands.length=0;
    dispatchEvent(new CustomEvent('jam:change',{detail:JSON.stringify({reason:'waiting',state:local})}));});
  await p.waitForFunction(()=>document.querySelector('#jam-extension-root').shadowRoot.querySelector('#info').textContent==='Waiting for SoundCloud');
  assert.match(await p.locator('#msg').textContent(),/still connected.*automatically/);
  assert.equal(await p.locator('#resync').isVisible(),false);
  assert.equal(await p.evaluate(()=>commands.some(([fn])=>['seek','play','pause','loadTrack'].includes(fn))),false,'do not control the interruption');
  if(process.env.JAM_SCREENSHOTS){await p.evaluate(()=>document.body.style.background='#141416');await p.screenshot({path:path.join(process.env.JAM_SCREENSHOTS,'waiting.png')});}
  await p.evaluate(()=>{local.waiting=false;local.position=45;state('one');});
  assert.equal(await p.locator('#info').textContent(),'Getting back in sync…');
  await p.waitForTimeout(100);
  await p.evaluate(()=>{local.position=45.2;state('one');});
  await p.waitForFunction(()=>document.querySelector('#jam-extension-root').shadowRoot.querySelector('#info').textContent==='2 listening');
  await p.evaluate(()=>{local.playing=false;dispatchEvent(new CustomEvent('jam:change',{detail:JSON.stringify({reason:'pause',state:local})}));});
  assert.equal(await p.locator('#info').textContent(),'Out of sync','deliberate pause still detaches');
  await p.close();
  const host=await panel(browser,true,errors);
  await host.evaluate(()=>{local.waiting=true;commands.length=0;sent.length=0;local.duration=30;});
  await host.waitForFunction(()=>document.querySelector('#jam-extension-root').shadowRoot.querySelector('#info').textContent==='Waiting for SoundCloud');
  assert.equal(await host.evaluate(()=>sent.some(m=>['track','play','seek','next'].includes(m.type))),false,'host interruption never replaces the shared track or clock');
  await host.evaluate(()=>{local.waiting=false;local.duration=200;state('one',{people:[{name:'Alex',host:true},{name:'Guest',id:'guest',listenerId:'guest'}]});});
  await host.evaluate(()=>{local.position=45.2;state('one',{people:[{name:'Alex',host:true},{name:'Guest',id:'guest',listenerId:'guest'}]});});
  await host.locator('#peopleToggle').click();
  assert.equal(await host.locator('.listener').count(),2);
  assert.equal(await host.locator('.host-label').textContent(),'Host');
  await host.locator('summary[aria-label="Actions for Guest"]').click();
  await host.setViewportSize({width:320,height:640});
  const box=await host.locator('.person-options').boundingBox();
  assert.ok(box.x>=0&&box.x+box.width<=320);
  const focused=host.locator('summary[aria-label="Actions for Guest"]');
  await focused.focus();await host.keyboard.press('Escape');
  assert.ok(await host.locator('#panel').isVisible());
  assert.ok(await focused.evaluate(el=>el.matches(':focus')));
  await focused.click();
  await host.evaluate(()=>state('one',{people:[{name:'Alex',host:true},{name:'Guest',id:'guest',listenerId:'guest'}]}));
  assert.equal(await host.locator('.person-actions[open]').count(),1,'state updates preserve the open action menu');
  if(process.env.JAM_SCREENSHOTS){await host.evaluate(()=>document.body.style.background='#141416');await host.screenshot({path:path.join(process.env.JAM_SCREENSHOTS,'people-narrow.png')});await host.setViewportSize({width:1280,height:800});await host.screenshot({path:path.join(process.env.JAM_SCREENSHOTS,'people.png')});}
  await host.close();
  console.log('PASS interruption reassurance and automatic recovery, deliberate pauses and listener rows');
}

async function queueSurfaceChecks(browser,errors){
  const p=await panel(browser,true,errors);
  await p.evaluate(()=>document.body.insertAdjacentHTML('beforeend',
    '<div class="sound"><a class="soundTitle__title" href="/feed/song">Feed song</a><div class="soundActions"><div class="sc-button-group"></div></div></div>'+
    '<div class="searchList__item"><a class="soundTitle__title" href="/searchartist/song">Search song</a><div class="soundActions"><div class="sc-button-group"></div></div></div>'+
    '<div class="sound"><a class="soundTitle__title" href="/artist/sets/playlist">Playlist</a><a href="/wrong/track">Nested preview</a><div class="soundActions"><div class="sc-button-group"></div></div></div>'+
    '<main><article data-testid="track-card"><a href="/profileartist">Artist</a><a href="/profileartist/song">Profile song</a><div><button aria-label="Like">Like</button><button aria-label="Share">Share</button></div></article></main>'));
  await p.waitForFunction(()=>document.querySelectorAll('.soundjams-add').length===3);
  assert.deepEqual(await p.locator('.soundjams-add').evaluateAll(bs=>bs.map(b=>b.dataset.track).sort()),['https://soundcloud.com/feed/song','https://soundcloud.com/profileartist/song','https://soundcloud.com/searchartist/song']);
  await p.locator('.soundjams-add[data-track$="/searchartist/song"]').click();
  await p.waitForFunction(()=>sent.some(m=>m.type==='add'&&m.url==='https://soundcloud.com/searchartist/song'));
  await p.evaluate(()=>document.querySelector('a[href="/searchartist/song"]').href='/searchartist/replaced');
  await p.locator('.soundjams-add[data-track$="/searchartist/replaced"]').waitFor();
  const frame=await p.evaluateHandle(()=>{const f=document.createElement('iframe');f.src='/n/embedded/song';document.body.append(f);return f;});
  const embedded=await (await frame.asElement()).contentFrame();
  await embedded.waitForLoadState();
  await embedded.evaluate(()=>document.body.innerHTML='<main><div><button aria-label="Like">Like</button><button aria-label="Share">Share</button></div></main>');
  await embedded.locator('.soundjams-add').waitFor();
  // Between two loads an embedded page has no root element: no error, and the button returns once it fills.
  const before=errors.length;
  await frame.evaluate(async f=>{const doc=f.contentDocument,root=doc.documentElement;root.remove();await new Promise(r=>setTimeout(r,200));root.querySelectorAll('.soundjams-add,#soundjams-track-style').forEach(el=>el.remove());doc.append(root);});
  await embedded.locator('.soundjams-add').waitFor();assert.deepEqual(errors.slice(before),[]);
  assert.equal(await embedded.locator('.soundjams-add').getAttribute('data-track'),'https://soundcloud.com/embedded/song');
  await embedded.locator('.soundjams-add').click();
  await p.waitForFunction(()=>sent.some(m=>m.type==='add'&&m.url==='https://soundcloud.com/embedded/song'));
  await p.locator('#addToggle').click();
  await p.locator('#addCurrent').click();
  await p.waitForFunction(()=>sent.some(m=>m.type==='add'&&m.url==='https://soundcloud.com/a/one'));
  await p.evaluate(()=>state('one',{guestQueueOpen:false}));
  await p.evaluate(()=>{receive({type:'role',host:false,name:'Alex'});state('one',{guestQueueOpen:false});});
  assert.equal(await p.locator('.soundjams-add').count(),0);
  assert.equal(await embedded.locator('.soundjams-add').count(),0);
  await p.close();
  console.log('PASS queue actions on classic lists, redesign cards and embedded track pages, navigation and panel fallback');
}

// The server restarted and forgot the room: the host's tab reopens it, guests wait for that, an ended Jam stays ended.
async function restartChecks(browser,errors){
  const inRoom=page=>page.evaluate(()=>location.hash==='#jam=original');
  const host=await panel(browser,true,errors);
  // Lookups fail in this fixture: adding the same track must ask again instead of remembering the failure.
  const lookups=()=>host.evaluate(()=>requests.filter(url=>url.includes('oembed')&&url.endsWith('one')).length);
  assert.equal(await lookups(),1);
  await host.getByRole('button',{name:'+ Add'}).click();
  await host.locator('#url').fill('https://soundcloud.com/a/one');await host.locator('#url').press('Enter');
  await host.waitForFunction(()=>sent.some(m=>m.type==='add'));
  assert.equal(await lookups(),2);
  await host.evaluate(()=>{sent.length=0;window.gone=true;socket.close();});
  await host.waitForFunction(()=>sent.some(m=>m.restore));
  const saved=await host.evaluate(()=>sent.find(m=>m.restore));
  assert.deepEqual([saved.restore,saved.room,saved.track.id,saved.queue.length,saved.playing],['secret','original','one',2,true]);
  assert.ok(saved.position>=45&&saved.position<60);
  assert.ok(await inRoom(host));
  // A second loss after pressing End must not bring the Jam back.
  await host.waitForTimeout(600);
  await host.getByRole('button',{name:'End Jam'}).click();
  await host.getByRole('button',{name:'End for everyone?'}).click();
  await host.evaluate(()=>{sent.length=0;socket.close();});
  await host.waitForFunction(()=>location.hash==='');
  assert.equal(await host.evaluate(()=>sent.some(m=>m.restore)),false);
  await host.close();
  const guest=await panel(browser,false,errors);
  await guest.evaluate(()=>{sent.length=0;window.gone=true;socket.close();});
  await guest.waitForFunction(()=>sent.filter(m=>m.type==='enter').length>=2,null,{timeout:8000});
  assert.ok(await inRoom(guest));
  await guest.evaluate(()=>{window.gone=false;});
  await guest.waitForFunction(()=>!document.querySelector('#jam-extension-root').shadowRoot.querySelector('#leave').disabled||document.querySelector('#jam-extension-root').shadowRoot.querySelector('#resync').disabled,null,{timeout:8000});
  assert.equal(await guest.evaluate(()=>sent.some(m=>m.restore)),false);
  await guest.close();
  console.log('PASS after a server restart the host reopens the Jam, guests wait, and an ended Jam stays ended');
}

(async()=>{
  const browser=await chromium.launch({executablePath:EDGE});
  // The released panel is closed to the page; these checks need to look inside it.
  const newPage=browser.newPage.bind(browser);
  const openPanels=target=>target.addInitScript(()=>{
    const attach=Element.prototype.attachShadow;Element.prototype.attachShadow=function(){return attach.call(this,{mode:'open'});};});
  browser.newPage=async(...args)=>{const page=await newPage(...args);await openPanels(page);return page;};
  const newContext=browser.newContext.bind(browser);
  browser.newContext=async(...args)=>{const context=await newContext(...args);await openPanels(context);return context;};
  const errors=[];
  try{
    await transitionAudioChecks(browser,errors);
    await mediaAdapterChecks(browser,errors);
    await pausedInAdChecks(browser,errors);
    await feedbackChecks(browser,errors);
    await queueSurfaceChecks(browser,errors);
    await panelChecks(browser,errors);
    await arrivalChecks(browser,errors);
    await chatChecks(browser,errors);await chatTimeChecks(browser,errors);await welcomeChecks(browser,errors);
    await directChecks(browser,errors);
    await panelLookChecks(browser,errors);
    await visibleLeaveChecks(browser,errors);
    await oneJamChecks(browser,errors);
    await roomControlChecks(browser,errors);
    await confirmedJoinChecks(browser,errors);
    await dockingChecks(browser,errors);
    await photoChecks(browser,errors);
    await startTwice(browser,errors);
    await restartChecks(browser,errors);
    const page=await panel(browser,true,errors);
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
