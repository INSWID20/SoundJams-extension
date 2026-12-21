// End-to-end on SoundCloud's redesign (signed-in users get it at /n/<artist>/<track>).
// Signed out, the redesign shows "track not found" on track pages but its player bar works, so this covers:
// reading the redesign's player bar, play/pause/seek through it, and a host on the redesign with a guest on the old design.
// Not covered: pressing the redesign's track-page play button (needs a signed-in account), and opening another track
// from a redesign page: today that reloads the whole page and stops the music (unsolved).
// Starts its own local server on port 3000. Run: node tests/e2e/redesign.e2e.js
const {chromium}=require('playwright-core');
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const path=require('node:path'),os=require('node:os'),fs=require('node:fs');
const EXT=require('./extension-copy')('ws://localhost:3000');
const EDGE=process.env.EDGE||'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const PAGE='https://soundcloud.com/n/user-460869281/02-e-e-where-have-you-been';
const wait=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn,ms,what){for(const end=Date.now()+ms;Date.now()<end;await wait(250))if(await fn().catch(()=>false))return;throw new Error('timed out: '+what);}
const player=(page,fn,...args)=>page.evaluate(([fn,args])=>new Promise(res=>{const id='t'+Math.random();
  const h=e=>{const m=JSON.parse(e.detail);if(m.id===id){removeEventListener('jam:reply',h);res(m.result);}};
  addEventListener('jam:reply',h);dispatchEvent(new CustomEvent('jam:cmd',{detail:JSON.stringify({id,fn,args})}));}),[fn,args]);
const clear=p=>p.evaluate(()=>document.querySelector('#onetrust-consent-sdk')?.remove());

(async()=>{
  const srv=spawn(process.execPath,['server.js'],{cwd:path.join(__dirname,'../../server'),env:{...process.env,PORT:'3000'}});await wait(800);
  const ctxs=[],results=[];
  const launch=async()=>{const c=await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(),'jam-redesign-')),{executablePath:EDGE,headless:false,
    viewport:{width:1400,height:900},ignoreDefaultArgs:['--disable-extensions'],
    args:['--load-extension='+EXT,'--disable-extensions-except='+EXT,'--autoplay-policy=no-user-gesture-required','--disable-features=LocalNetworkAccessChecks']});
    ctxs.push(c);
    const page=c.pages()[0]||await c.newPage();
    // On fresh profiles the site banner can arrive between a visibility check and the click.
    await page.addLocatorHandler(page.locator('#onetrust-banner-sdk'),()=>clear(page));
    return page;};
  const step=async(name,fn)=>{try{results.push({step:name,ok:'pass',...(await fn()||{})});}catch(e){results.push({step:name,ok:'FAIL',error:e.message.split('\n')[0].slice(0,160)});throw e;}};
  try{
    const host=await launch();
    await step('the redesign\'s player bar is read: track, artist, time, playing',async()=>{
      await host.goto(PAGE,{waitUntil:'domcontentloaded'});
      await until(()=>host.evaluate(()=>[...document.querySelectorAll('main button[aria-label="Play"]')].some(b=>b.getBoundingClientRect().width>=48)),20000,'redesign page');
      await clear(host);
      // Signed out the track itself is "not found": start any other track from the page.
      await host.evaluate(()=>[...document.querySelectorAll('main button[aria-label="Play"]')].find(b=>b.getBoundingClientRect().width>=48).click());
      await until(async()=>(await player(host,'getState'))?.playing,15000,'playing');
      const s=await player(host,'getState');
      assert.match(s.url,/^https:\/\/soundcloud\.com\/[\w-]+\/[\w-]+$/);assert.ok(s.title&&s.artist&&s.duration>30,JSON.stringify(s));
      return{detail:s.title.slice(0,30)+' · '+s.artist.slice(0,20)};
    });
    await step('pause, play and seek through the redesign\'s player bar',async()=>{
      await player(host,'pause');await until(async()=>!(await player(host,'getState')).playing,3000,'paused');
      // A guest catching up seeks, then plays: the same order here.
      await player(host,'seek',30);await player(host,'play');
      await until(async()=>{const s=await player(host,'getState');return s.playing&&Math.abs(s.position-30)<2;},3000,'playing at 0:30');
    });
    let invite,track;
    await step('host on the redesign starts a Jam; a guest on the old design hears the same track',async()=>{
      track=(await player(host,'getState')).url;
      await host.getByRole('button',{name:'Start Jam'}).click();
      await until(async()=>/#jam=[\w-]+$/.test(host.url()),10000,'invite');invite=host.url();
      const guest=await launch();
      // The invite opens the old design for a signed-out guest.
      await guest.goto(track+'#jam='+invite.split('#jam=')[1],{waitUntil:'domcontentloaded'});await clear(guest);
      await guest.getByRole('button',{name:'Join & listen'}).waitFor({timeout:20000});await clear(guest);
      await guest.getByRole('button',{name:'Join & listen'}).click();
      await until(async()=>{const g=await player(guest,'getState');if(g?.playing&&g.url===track)return true;await clear(guest);
        const c=guest.locator('button.modal__closeButton');if(await c.isVisible())await c.click({timeout:2000}).catch(()=>{});return false;},30000,'guest playing the host\'s track');
      let gap;await until(async()=>{const a=(await player(host,'getState')).position,b=(await player(guest,'getState')).position;gap=Math.abs(a-b);return gap<1.5;},8000,'gap under 1.5 s');
      return{detail:'gap '+gap.toFixed(2)+' s'};
    });
  }catch(e){console.error(e.message);}finally{
    console.table(results);for(const c of ctxs)await c.close().catch(()=>{});srv.kill();
    process.exit(results.length===3&&results.every(r=>r.ok==='pass')?0:1);
  }
})();
