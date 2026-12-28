// End-to-end: the unpacked extension in Edge, a host tab and a guest tab on real soundcloud.com,
// through the room server that SERVER in extension/content/jam.js points at, or JAM_SERVER if set.
// Run: node tests/e2e/jam.e2e.js   (opens two Edge windows; EDGE=path to override the browser,
// JAM_SERVER=ws://localhost:3000 to test a local server without editing jam.js)
const {chromium}=require('playwright-core');
const assert=require('node:assert/strict');
const path=require('node:path'),os=require('node:os'),fs=require('node:fs');

const EXT=require('./extension-copy')(process.env.JAM_SERVER);
const EDGE=process.env.EDGE||'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const TRACK_A='https://soundcloud.com/user-460869281/02-e-e-where-have-you-been';
const TRACK_B='https://soundcloud.com/unidosporlacumbia/caminoalprado';
const results=[];
let trace; // set in the queued-track step: records player commands and changes in a page
const step=async(name,fn)=>{const t=Date.now();try{const info=await fn();results.push({step:name,ok:true,ms:Date.now()-t,...(info||{})});}
  catch(e){results.push({step:name,ok:false,ms:Date.now()-t,error:e.message.split('\n')[0]});throw e;}};

// The player.js bridge, called from inside the page, exactly as jam.js uses it.
const player=(page,fn,...args)=>page.evaluate(([fn,args])=>new Promise(res=>{
  const id='test'+Math.random();
  const h=e=>{const m=JSON.parse(e.detail);if(m.id===id){removeEventListener('jam:reply',h);res(m.result);}};
  addEventListener('jam:reply',h);dispatchEvent(new CustomEvent('jam:cmd',{detail:JSON.stringify({id,fn,args})}));
}),[fn,args]);
const panelText=page=>page.locator('#jam-extension-root #msg').textContent();
async function waitFor(fn,ms=10000,what='condition'){
  for(const end=Date.now()+ms;Date.now()<end;await new Promise(r=>setTimeout(r,200)))if(await fn())return;
  throw new Error('timed out: '+what);
}
// Gap between the guest and the host, sampling host-guest-host to cancel the time between samples.
async function gap(host,guest){
  const a=await player(host,'getState'),b=await player(guest,'getState'),c=await player(host,'getState');
  if(!a||!b||!c)return Infinity; // a freshly loaded page has no track in its player bar for a moment
  return Math.abs((a.position+c.position)/2-b.position);
}
async function settle(host,guest,ms=5000){
  let g;await waitFor(async()=>(g=await gap(host,guest))<1.5,ms,'gap under 1.5 s');return +g.toFixed(3);
}
async function clearOverlays(page){
  // Test-only: hide the cookie banner that covers the panel on a fresh profile. Nothing is accepted.
  await page.evaluate(()=>document.querySelector('#onetrust-consent-sdk')?.remove());
}

(async()=>{
  // Host and guest each get their own browser profile, like two people on two computers.
  // (One profile with two tabs fails: SoundCloud pauses your other tabs when a tab starts a track.)
  // Visible windows: SoundCloud does not play in headless browsers.
  const profiles=[],contexts=[];
  const launch=async()=>{
    const profile=fs.mkdtempSync(path.join(os.tmpdir(),'jam-e2e-'));profiles.push(profile);
    const ctx=await chromium.launchPersistentContext(profile,{executablePath:EDGE,headless:false,
      ignoreDefaultArgs:['--disable-extensions'],
      args:['--load-extension='+EXT,'--disable-extensions-except='+EXT,'--autoplay-policy=no-user-gesture-required','--disable-features=LocalNetworkAccessChecks']});
    contexts.push(ctx);
    const page=ctx.pages()[0]||await ctx.newPage();
    await page.addLocatorHandler(page.locator('#onetrust-banner-sdk'),()=>clearOverlays(page));
    return page;
  };
  let host,guest;
  try{
    host=await launch();
    await step('host opens a track and plays it',async()=>{
      await host.goto(TRACK_A,{waitUntil:'domcontentloaded'});
      await waitFor(()=>host.locator('.fullHero__title .sc-button-play').count(),20000,'track page');
      // A fresh visitor's first play opens a sign-in popup: close it like a user, wait a beat, press play again.
      let tries=0,lastPlay=0;
      const close=host.locator('button.modal__closeButton');
      try{
        await waitFor(async()=>{
          if((await player(host,'getState'))?.playing)return true;
          await clearOverlays(host);
          if(await close.isVisible()){await close.click({timeout:2000}).catch(()=>{});lastPlay=Date.now()-2000;return false;}
          if(Date.now()-lastPlay>3000){tries++;lastPlay=Date.now();
            await host.evaluate(()=>document.querySelector('.fullHero__title .sc-button-play:not(.sc-button-pause)')?.click());}
          return false;
        },30000,'host playing');
      }catch(e){
        await host.screenshot({path:process.env.SHOT||path.join(os.tmpdir(),'jam-e2e-fail.png')});
        throw new Error(e.message+' after '+tries+' tries; '+JSON.stringify(await host.evaluate(()=>({
          modal:[...document.querySelectorAll('[role=dialog],.modal')].map(m=>m.className.slice(0,60)),
          play:document.querySelector('.playControl')?.className.slice(-30),webdriver:navigator.webdriver}))));
      }
      await clearOverlays(host);
      await player(host,'seek',20);
      // SoundCloud can show Play as active while the seek is still buffering.
      await waitFor(async()=>(await player(host,'getState'))?.position>20.25,10000,'audio advancing after seek');
    });
    let invite;
    await step('host starts a Jam',async()=>{
      await host.getByRole('button',{name:'Start Jam'}).click();
      await waitFor(async()=>(await panelText(host)).includes('hosting'),10000,'hosting message');
      invite=host.url();assert.match(invite,/#jam=[\w-]+$/);
      return{invite:invite.replace(/#jam=.*/,'#jam=…')};
    });
    await step('the playing song sends its bands and hits (jam:level) for the folded Jam pill',async()=>{
      await host.bringToFront();
      await host.locator('#min').click(); // measured only while the edge shows
      const peak=await host.evaluate(()=>new Promise(res=>{let m=0;const h=e=>{m=Math.max(m,...String(e.detail||0).split(',').map(Number));};
        addEventListener('jam:level',h);setTimeout(()=>{removeEventListener('jam:level',h);res(m);},2000);}));
      await host.locator('#open').click();
      assert.ok(peak>0.02,'loudest jam:level in 2 s: '+peak);return{detail:'peak '+peak};
    });
    await step('guest joins from the invite link and hears the same moment',async()=>{
      guest=await launch();const t0=Date.now();
      await guest.goto(invite,{waitUntil:'domcontentloaded'});
      await clearOverlays(guest);
      await guest.getByRole('button',{name:'Join & listen'}).waitFor({timeout:20000});
      assert.equal(await host.locator('#jam-extension-root #info').textContent(),'1 listening','preview does not count');
      await host.evaluate(()=>{
        window.arrivals=[];
        const note=document.querySelector('#jam-extension-root').shadowRoot.getElementById('arrival');
        new MutationObserver(()=>{if(note.textContent)window.arrivals.push(note.textContent);}).observe(note,{childList:true});
      });
      await clearOverlays(guest); // the cookie banner can appear late and cover the panel
      await guest.getByRole('button',{name:'Join & listen'}).click();
      // Like a real signed-out guest: whenever SoundCloud's sign-in popup is up, they close it.
      let signin=false;const log=[];
      try{await waitFor(async()=>{
        if((await player(guest,'getState'))?.playing)return true;
        await clearOverlays(guest);
        const hint=await panelText(guest);
        if(hint.includes('sign-in')&&!log.includes('hint@'))log.push('hint@'+(Date.now()-t0));
        if(await guest.locator('button.modal__closeButton').isVisible()){
          signin=true;log.push('close@'+(Date.now()-t0));
          await guest.locator('button.modal__closeButton').click({timeout:3000}).catch(err=>log.push('closeFail:'+(err.message.match(/(intercepts pointer events|not stable|not visible|outside of the viewport)[^\n]{0,80}/)?.[0]||err.message.split('\n').slice(1,4).join(' ')).slice(0,160)));
        }
        return false;
      },25000,'guest playing');}
      catch(e){
        e.message+=' log='+log.join(',');
        await guest.screenshot({path:process.env.SHOT||path.join(os.tmpdir(),'jam-e2e-fail.png')});
        throw new Error(e.message+'; '+JSON.stringify({panel:await panelText(guest),state:await player(guest,'getState'),
          dom:await guest.evaluate(()=>({modal:[...document.querySelectorAll('[role=dialog],.modal')].map(m=>m.className.slice(0,50)),
            closeBtns:[...document.querySelectorAll('[role=dialog] button,.modal button')].map(b=>(b.className+'|'+(b.title||b.getAttribute('aria-label')||b.innerText)).slice(0,70)).slice(0,6),
            hero:document.querySelector('.fullHero__title .sc-button-play')?.className.slice(-30),path:location.pathname,
            auth:(()=>{const m=document.querySelector('.auth-modal');if(!m)return null;const cs=getComputedStyle(m),r=m.getBoundingClientRect();
              return{rects:m.getClientRects().length,w:r.width,h:r.height,display:cs.display,vis:cs.visibility,pos:cs.position,parent:m.parentElement?.className.slice(0,50)};})(),
            closers:[...document.querySelectorAll('[class*=close i]')].filter(b=>b.getClientRects().length).map(b=>b.tagName+'.'+(b.getAttribute('class')||'').slice(0,50)+'|'+(b.title||b.getAttribute('aria-label')||'')).slice(0,8)}))}));
      }
      const joinToAudioMs=Date.now()-t0;
      // While the sign-in box blocked the music the panel said so; once audio runs it must say Listening again.
      await waitFor(async()=>!(await panelText(guest)).includes('sign-in'),3000,'sign-in hint cleared once audio plays');
      return{joinToAudioMs,signinPopup:signin,hint:log.find(x=>x.startsWith('hint@'))||'none',gap:await settle(host,guest)};
    });
    const durA=(await player(host,'getState')).duration;
    await step('first guest playback announces one synced arrival',async()=>{
      await waitFor(()=>host.evaluate(()=>window.arrivals.length>0),8000,'first in-sync notice');
      assert.deepEqual(await host.evaluate(()=>window.arrivals),['Guest is in sync']);
      assert.equal(await host.locator('#jam-extension-root #info').textContent(),'2 listening');
    });
    for(const [i,pos] of [0.4,0.7,0.2,0.85,0.55].map(f=>Math.round(f*durA)).entries())
      await step('host seeks to '+pos+' s (trial '+(i+1)+'), guest follows',async()=>{
        await player(host,'seek',pos);await new Promise(r=>setTimeout(r,300));
        return{gap:await settle(host,guest)};
      });
    await step('host presses a time in the chat, both jump there',async()=>{
      await host.locator('#jam-extension-root #tabChat').click();
      await host.locator('#jam-extension-root #chatText').fill('1:02 this part');await host.keyboard.press('Enter');
      await host.locator('#jam-extension-root #messages button.at').click();
      for(const p of [host,guest])await waitFor(async()=>{const at=(await player(p,'getState')).position;return at>=61&&at<72;},5000,'jump to 1:02');
      await host.locator('#jam-extension-root #tabMusic').click();
      return{gap:await settle(host,guest)};
    });
    await step('keyboard in the panel: typing a name and Space on a button leave SoundCloud\'s player alone',async()=>{
      const before=await player(host,'getState');
      await host.locator('#jam-extension-root #peopleToggle').click();
      await host.locator('#jam-extension-root #name').click();
      await host.keyboard.type('Alex 05');await host.keyboard.press('Enter');
      await new Promise(r=>setTimeout(r,600));
      const after=await player(host,'getState');
      assert.equal(await host.locator('#jam-extension-root #name').inputValue(),'Alex 05');
      // Once named, the field folds away to "You’re Alex 05 · Change name".
      assert.ok(await host.locator('#jam-extension-root #name').isHidden(),'name field still shown after naming');
      assert.equal(await host.locator('#jam-extension-root #myname').textContent(),'Alex 05');
      assert.ok(after.playing&&after.position>=before.position,'no pause or jump: '+before.position.toFixed(1)+' -> '+after.position.toFixed(1));
      await waitFor(async()=>(await guest.locator('#jam-extension-root #people').textContent()).includes('Alex 05'),3000,'name on guest');
      // Space on a focused panel button presses that button, not SoundCloud's play/pause.
      await host.locator('#jam-extension-root #settingsToggle').focus();await host.keyboard.press('Space');
      await waitFor(async()=>await host.locator('#jam-extension-root #roomSettings').isVisible(),3000,'options opened by keyboard');
      await host.keyboard.press('Space');
      assert.ok((await player(host,'getState')).playing,'Space on a panel button must not pause');
    });
    await step('host pauses, guest pauses; host plays, guest plays',async()=>{
      await player(host,'pause');
      await waitFor(async()=>!(await player(guest,'getState')).playing,4000,'guest paused');
      // A guest can distinguish a host pause from falling out of sync.
      const look=p=>p.evaluate(()=>{const r=document.querySelector('#jam-extension-root').shadowRoot;return{dock:r.getElementById('dock').className,info:r.getElementById('info').textContent,msg:r.getElementById('msg').textContent};});
      await waitFor(async()=>(await look(guest)).info==='Host paused',3000,'guest pill says Host paused');
      for(const [p,info,msg] of [[host,'Paused','Paused for everyone.'],[guest,'Host paused','The host paused.']]){
        const l=await look(p);
        assert.ok(!/\blive\b/.test(l.dock)&&l.info===info&&l.msg===msg,'paused look: '+JSON.stringify(l));
      }
      await player(host,'play');
      await waitFor(async()=>(await player(guest,'getState')).playing,4000,'guest playing again');
      return{gap:await settle(host,guest)};
    });
    await step("SoundCloud pauses the host for another device: the host is told why",async()=>{
      // SoundCloud shows this notice when the same account starts playing elsewhere; recreate it, then pause.
      await host.evaluate(()=>{const d=document.createElement('div');d.className='gritter-item';d.id='fake-notice';d.textContent='Paused because you started playing on another device.';document.body.append(d);});
      await player(host,'pause');
      const toast=()=>host.evaluate(()=>document.querySelector('#jam-extension-root').shadowRoot.getElementById('toast').textContent);
      await waitFor(async()=>(await toast()).includes('another device'),4000,'host told about the other device');
      await host.evaluate(()=>document.getElementById('fake-notice').remove());
      await player(host,'play');
      await waitFor(async()=>(await player(guest,'getState')).playing,4000,'guest playing again');
      return{gap:await settle(host,guest),detail:(await toast()).slice(0,50)};
    });
    await step('playing a second copy of the current track restarts it for both listeners',async()=>{
      if(await guest.locator('#jam-extension-root #url').isHidden())await guest.locator('#jam-extension-root #addToggle').click();
      await guest.locator('#jam-extension-root #url').fill(TRACK_A);
      await clearOverlays(guest);await guest.locator('#jam-extension-root #addForm button').click();
      const play=host.locator('#jam-extension-root #queue li button').first();
      await play.waitFor({timeout:6000});
      assert.ok((await player(host,'getState')).position>5);
      await play.click();
      for(const p of [host,guest])await waitFor(async()=>{
        const s=await player(p,'getState');
        return s?.url===TRACK_A&&s.playing&&s.position<5;
      },4000,'restart near zero');
      return{gap:await settle(host,guest)};
    });
    await step('guest queues a track by link, host sees it',async()=>{
      if(await guest.locator('#jam-extension-root #url').isHidden())await guest.locator('#jam-extension-root #addToggle').click();
      await guest.locator('#jam-extension-root #url').fill(TRACK_B);
      await clearOverlays(guest);await guest.locator('#jam-extension-root #addForm button').click();
      const item=()=>host.locator('#jam-extension-root #queue li').first().textContent();
      await waitFor(async()=>(await item()).toLowerCase().includes('cumbia'),6000,'queued on host');
      // The queue shows SoundCloud's title, not the link's last part.
      assert.ok(!(await item()).includes('caminoalprado'),'queue shows the link, not the title: '+await item());
      return{detail:(await item()).slice(0,60)};
    });
    await step('host plays the queued track, both switch without reload',async()=>{
      trace=p=>p.evaluate(()=>{window.__noReload=1;window.__trace=[];const t0=Date.now();
        addEventListener('jam:cmd',e=>{const m=JSON.parse(e.detail);if(!['getState','setEndPlan'].includes(m.fn))window.__trace.push((Date.now()-t0)+' cmd '+m.fn+' '+(m.args||[]).join(',').slice(-30));});
        addEventListener('jam:change',e=>{const m=JSON.parse(e.detail);window.__trace.push((Date.now()-t0)+' chg '+m.reason+' '+(m.state?.url||'').slice(-12)+' '+m.state?.position?.toFixed(2)+(m.state?.playing?' ▶':' ⏸'));});});
      await trace(host);await trace(guest);
      const browsingBefore=await Promise.all([host,guest].map(p=>p.url()));
      await host.locator('#jam-extension-root #queue li button').first().click();
      try{
        const onB=p=>async()=>{const s=await player(p,'getState');return s.url===TRACK_B&&s.playing&&s.position>1;};
        await waitFor(onB(host),10000,'host playing B');
        await waitFor(onB(guest),10000,'guest playing B');
      }catch(e){
        const dump=async p=>JSON.stringify({panel:await panelText(p),trace:await p.evaluate(()=>window.__trace)});
        throw new Error(e.message+' HOST='+await dump(host)+' GUEST='+await dump(guest));
      }
      assert.deepEqual(await Promise.all([host,guest].map(p=>p.url())),browsingBefore,'track changes must not route either browsing page');
      assert.equal(await host.evaluate(()=>window.__noReload),1);assert.equal(await guest.evaluate(()=>window.__noReload),1);
      return{gap:await settle(host,guest)};
    });
    await step('guest pauses with SoundCloud’s button and is left alone; Resync brings them back',async()=>{
      // Record what jam.js asks the player to do and what the player reports, to explain a failure.
      await guest.evaluate(()=>{window.__trace=[];const t0=Date.now();
        addEventListener('jam:cmd',e=>{const m=JSON.parse(e.detail);if(!['getState','setEndPlan'].includes(m.fn))window.__trace.push((Date.now()-t0)+' cmd '+m.fn+' '+(m.args||[]).join(','));});
        addEventListener('jam:change',e=>{const m=JSON.parse(e.detail);window.__trace.push((Date.now()-t0)+' chg '+m.reason+' '+m.state?.position?.toFixed(2)+'/'+m.state?.duration?.toFixed(1));});});
      await new Promise(r=>setTimeout(r,2000));
      await guest.locator('.playControl').click();
      try{await waitFor(async()=>(await panelText(guest)).includes('Resync'),3000,'detached message');}
      catch(e){
        const dir=process.env.SHOTDIR||os.tmpdir();
        await host.screenshot({path:path.join(dir,'step12-host.png')});await guest.screenshot({path:path.join(dir,'step12-guest.png')});
        throw new Error(e.message+' trace='+JSON.stringify(await guest.evaluate(()=>window.__trace))+' host='+JSON.stringify({panel:await panelText(host),state:await player(host,'getState')}));
      }
      await new Promise(r=>setTimeout(r,2500));
      assert.equal((await player(guest,'getState')).playing,false,'not forced back');
      assert.equal(await guest.locator('#jam-extension-root #info').textContent(),'Out of sync');
      assert.deepEqual(await host.evaluate(()=>window.arrivals),['Guest is in sync'],'track changes must not repeat arrivals');
      await guest.getByRole('button',{name:'Resync'}).click();
      await waitFor(async()=>(await player(guest,'getState')).playing,5000,'guest playing after Resync');
      return{gap:await settle(host,guest)};
    });
    await step('track ends, the queued track plays next for both, even if SoundCloud autoplays',async()=>{
      if(await guest.locator('#jam-extension-root #url').isHidden())await guest.locator('#jam-extension-root #addToggle').click();
      await guest.locator('#jam-extension-root #url').fill(TRACK_A);
      await clearOverlays(guest);await guest.locator('#jam-extension-root #addForm button').click();
      await waitFor(async()=>await host.locator('#jam-extension-root #queue li button').count()>0,6000,'queued on host');
      await trace(host);await trace(guest);
      // Observe media mute state, not just eventual synchronization: wrong-song audio is the regression.
      for(const page of [host,guest])await page.evaluate(target=>{
        window.__handoffAudit=[];window.__handoffRequested=false;addEventListener('jam:cmd',e=>{const m=JSON.parse(e.detail);if(['loadTrack','holdTrack'].includes(m.fn)&&m.args?.[0]===target)window.__handoffRequested=true;});const watched=new WeakSet(),original=HTMLMediaElement.prototype.play;
        HTMLMediaElement.prototype.play=function(){
          const result=original.apply(this,arguments);
          const sample=()=>{const path=document.querySelector('.playbackSoundBadge__titleLink')?.getAttribute('href');
            if(path&&!this.paused&&window.__handoffAudit.length<400)window.__handoffAudit.push({path,duration:this.duration,muted:this.muted,volume:this.volume,position:this.currentTime,requested:window.__handoffRequested});};
          if(!watched.has(this)){watched.add(this);for(const event of ['playing','timeupdate','volumechange'])this.addEventListener(event,sample);}
          sample();return result;
        };
      },TRACK_A);
      const {duration}=await player(host,'getState');
      await player(host,'seek',duration-4);
      const onA=p=>async()=>{const s=await player(p,'getState');return s.url===TRACK_A&&s.playing&&s.position>1;};
      try{
        await waitFor(onA(host),20000,'host playing the queued track after the end');
        // In Chrome, SoundCloud's autoplay can replace the queued track about a second later. Do that to the host:
        // the room must keep the queued track, not switch everyone to SoundCloud's pick.
        const forced=await host.evaluate(()=>{
          const control=document.querySelector('.skipControl__next,button[aria-label="Next"],button[title="Next"]');
          if(!control||control.disabled)return false;control.click();return true;
        });
        assert.ok(forced,'native SoundCloud next control available for late-autoplay simulation');
        await new Promise(r=>setTimeout(r,4000));
        await waitFor(onA(host),15000,'host back on the queued track after SoundCloud autoplay');
        await waitFor(onA(guest),15000,'guest still on the queued track after host autoplay');
        const queued=(await player(host,'getState')).duration;
        for(const page of [host,guest]){
          const audit=await page.evaluate(()=>window.__handoffAudit);
          assert.ok(audit.length,'media playback was observed during handoff');
          // SoundCloud's bar names its own pick a moment before the sound changes: the queued song under that name is not a wrong song.
          const wrong=audit.filter(sample=>sample.path!==new URL(TRACK_A).pathname&&!sample.muted&&!(sample.path!==new URL(TRACK_B).pathname&&Math.abs(sample.duration-queued)<.1)&&(sample.path!==new URL(TRACK_B).pathname||sample.requested));
          assert.deepEqual(wrong,[],'an unrelated track became audible during the queued handoff');
          assert.ok(audit.some(sample=>sample.path===new URL(TRACK_A).pathname&&!sample.muted&&sample.volume>0),'queued audio was restored');
        }
        return{gap:await settle(host,guest)};
      }catch(e){
        const dump=async p=>JSON.stringify({panel:await panelText(p),now:await player(p,'getState'),trace:await p.evaluate(()=>window.__trace)});
        throw new Error(e.message+' HOST='+await dump(host)+' GUEST='+await dump(guest));
      }
    });
    await step('guest browsing search results: the next track plays and the guest stays on the page',async()=>{
      // In-app, like clicking SoundCloud's search: the room stays (it is kept in the tab, not only in the address).
      await guest.evaluate(()=>{const a=document.createElement('a');a.href='/search?q=cumbia';a.hidden=true;document.body.append(a);a.click();a.remove();});
      await waitFor(async()=>await guest.evaluate(()=>location.pathname==='/search'&&document.querySelectorAll('.searchList__item').length>4),15000,'guest on search results');
      await guest.evaluate(()=>scrollTo(0,600));
      if(await guest.locator('#jam-extension-root #url').isHidden())await guest.locator('#jam-extension-root #addToggle').click();
      await guest.locator('#jam-extension-root #url').fill(TRACK_B);
      await clearOverlays(guest);await guest.locator('#jam-extension-root #addForm button').click();
      await waitFor(async()=>await host.locator('#jam-extension-root #queue li button').count()>0,6000,'queued on host');
      await host.locator('#jam-extension-root #queue li button').first().click();
      const onB=p=>async()=>{const s=await player(p,'getState');return s.url===TRACK_B&&s.playing&&s.position>1;};
      await waitFor(onB(guest),20000,'guest playing the next track');
      await waitFor(async()=>await guest.evaluate(()=>location.pathname==='/search'),8000,'guest back on search');
      const where=await guest.evaluate(()=>({path:location.pathname+location.search,y:Math.round(scrollY)}));
      assert.ok(Math.abs(where.y-600)<80,'guest scroll restored: '+JSON.stringify(where));
      return{gap:await settle(host,guest),detail:where.path+' y='+where.y};
    });
    await step('guest queues directly from search without leaving or changing playback',async()=>{
      await guest.bringToFront();
      await guest.locator('#jam-extension-root #min').click();
      const add=guest.locator('.searchList__item .soundjams-add:visible').first();
      await clearOverlays(guest);
      await add.evaluate(b=>b.scrollIntoView({block:'center'}),undefined,{timeout:10000});
      await add.click({timeout:8000}).catch(e=>{console.error(e.message);throw e;});
      await waitFor(async()=>await add.textContent()==='Added',12000,'queue confirmation');
      await host.locator('#jam-extension-root #queue li button[aria-label^="Remove"]').first().waitFor({timeout:5000});
      assert.equal(new URL(guest.url()).pathname,'/search');
      assert.equal((await player(guest,'getState')).url,TRACK_B);
      await guest.locator('#jam-extension-root #open').click();
    });
    await step('listeners hand hosting back and forth while staying in sync',async()=>{
      for(const [from,to] of [[host,guest],[guest,host]]){
        await from.bringToFront();
        const controls=from.locator('#jam-extension-root #peopleSheet');
        if(await controls.isHidden())await from.locator('#jam-extension-root #peopleToggle').click();
        await controls.locator('.person-actions summary').first().click({timeout:8000});
        from.once('dialog',d=>d.accept());
        await controls.getByRole('button',{name:'Make host',exact:true}).click();
        await waitFor(async()=>/hosting/i.test(await to.locator('#jam-extension-root #msg').textContent()),5000,'new host status');
        await controls.locator('.person-actions').waitFor({state:'detached'});
        assert.equal((await player(to,'getState')).url,TRACK_B);
        await settle(host,guest);
      }
    });
    await step('host ends the Jam, guest is told; a new Jam starts and the guest joins it',async()=>{
      await host.locator('#jam-extension-root #settingsToggle').click();
      await host.locator('#jam-extension-root').getByRole('button',{name:'End Jam'}).click();
      await host.locator('#jam-extension-root').getByRole('button',{name:'End for everyone?'}).click();
      const t=Date.now();
      await waitFor(async()=>/host ended the Jam/.test(await guest.locator('#jam-extension-root #toast').textContent()),5000,'ended message on guest');
      const toldMs=Date.now()-t;
      assert.ok(await guest.getByRole('button',{name:'Start Jam'}).isVisible(),'guest is back to Start Jam');
      assert.doesNotMatch(guest.url(),/#jam=/);
      await host.waitForTimeout(600); // clicks right after the buttons swap are ignored
      await host.getByRole('button',{name:'Start Jam'}).click();
      await waitFor(async()=>(await panelText(host)).includes('hosting'),10000,'hosting again');
      await host.bringToFront();
      await host.context().grantPermissions(['clipboard-read','clipboard-write'],{origin:'https://soundcloud.com'});
      await host.locator('#jam-extension-root #copy').click();
      await waitFor(async()=>(await host.locator('#jam-extension-root #copy').textContent()).includes('Copied'),3000,'invite written to clipboard');
      const freshInvite=await host.evaluate(()=>navigator.clipboard.readText());
      assert.match(new URL(freshInvite).pathname,/^\/join\/[\w-]+$/);
      await guest.goto(freshInvite,{waitUntil:'domcontentloaded'});
      await guest.getByRole('link',{name:'Open Jam on SoundCloud'}).click(); // the test copy has another ID, like a ZIP install
      await guest.waitForURL(/soundcloud\.com\/.*#jam=/,{waitUntil:'domcontentloaded'});
      await guest.bringToFront();
      await guest.evaluate(()=>{
        window.__joinReplies=[];const ids=new Set();
        addEventListener('jam:cmd',e=>{const m=JSON.parse(e.detail);if(m.fn==='loadTrack')ids.add(m.id);});
        addEventListener('jam:reply',e=>{const m=JSON.parse(e.detail);if(ids.has(m.id))window.__joinReplies.push(m.result);});
      });
      await guest.getByRole('button',{name:'Join & listen'}).click({timeout:20000});
      await waitFor(async()=>{
        const close=guest.locator('button.modal__closeButton');
        if(await close.isVisible())await close.click({timeout:1000}).catch(()=>{});
        const p=await player(guest,'getState');return p?.url===TRACK_B&&p.playing;
      },30000,'guest playing the new Jam track after SoundCloud prompts').catch(async e=>{throw new Error(e.message+' panel='+await panelText(guest)+' toast='+await guest.locator('#jam-extension-root #toast').textContent()+' replies='+JSON.stringify(await guest.evaluate(()=>window.__joinReplies))+' state='+JSON.stringify(await player(guest,'getState')));});
      let gap2;try{gap2=await settle(host,guest);}
      catch(e){throw new Error(e.message+' HOST='+host.url()+' '+JSON.stringify(await player(host,'getState'))+' GUEST='+guest.url()+' '+JSON.stringify(await player(guest,'getState')));}
      return{gap:gap2,detail:'told after '+toldMs+' ms'};
    });
    await step('host leaves, guest is told and paused',async()=>{
      await host.close();
      // Through a hosted proxy a closed tab can take ~10 s to register, so allow 20 s and report the time.
      const t=Date.now();
      await waitFor(async()=>(await panelText(guest)).includes('host disconnected'),20000,'host-left message');
      return{noticedMs:Date.now()-t};
    });
  }catch(e){if(!results.some(r=>!r.ok))results.push({step:'browser setup',ok:false,error:e.message});}
  finally{
    if(process.env.JAM_RESULTS)fs.writeFileSync(process.env.JAM_RESULTS,JSON.stringify(results,null,2));
    console.table(results.map(r=>({step:r.step,ok:r.ok?'pass':'FAIL',ms:r.ms,gap:r.gap??'',detail:r.error||r.joinToAudioMs&&('audio after '+r.joinToAudioMs+' ms'+(r.signinPopup?', incl. sign-in popup':''))||r.detail||r.noticedMs&&('noticed after '+r.noticedMs+' ms')||''})));
    for(const c of contexts)await c.close().catch(()=>{});
    for(const p of profiles)fs.rmSync(p,{recursive:true,force:true});
    process.exitCode=results.every(r=>r.ok)?0:1;
  }
})();
