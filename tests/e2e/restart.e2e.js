// End-to-end: after a server restart (every deploy), the host's panel leaves the dead room instead of freezing.
// Starts its own local server on port 3000. Run: node tests/e2e/restart.e2e.js (it points a temp copy of the extension there).
const {chromium}=require('playwright-core');
const {spawn}=require('node:child_process');
const path=require('node:path'),os=require('node:os'),fs=require('node:fs');
const ROOT=path.resolve(__dirname,'../..');
const EXT=require('./extension-copy')('ws://localhost:3000');
const EDGE=process.env.EDGE||'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const TRACK='https://soundcloud.com/user-460869281/02-e-e-where-have-you-been';
const wait=ms=>new Promise(r=>setTimeout(r,ms));
const startServer=()=>new Promise(r=>{const p=spawn(process.execPath,['server.js'],{cwd:path.join(ROOT,'server'),env:{...process.env,PORT:'3000'}});setTimeout(()=>r(p),800);});
async function until(fn,ms,what){for(const end=Date.now()+ms;Date.now()<end;await wait(250))if(await fn())return;throw new Error('timed out: '+what);}

(async()=>{
  let srv=await startServer(),ctx;
  try{
    ctx=await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(),'jam-restart-')),{executablePath:EDGE,headless:false,
      ignoreDefaultArgs:['--disable-extensions'],
      args:['--load-extension='+EXT,'--disable-extensions-except='+EXT,'--autoplay-policy=no-user-gesture-required','--disable-features=LocalNetworkAccessChecks']});
    const page=ctx.pages()[0]||await ctx.newPage();
    await page.goto(TRACK,{waitUntil:'domcontentloaded'});
    await until(()=>page.locator('.fullHero__title .sc-button-play').count(),20000,'track page');
    const panel=()=>page.locator('#jam-extension-root #msg').textContent();
    const toast=()=>page.locator('#jam-extension-root #toast').textContent();
    await until(async()=>{
      await page.evaluate(()=>document.querySelector('#onetrust-consent-sdk')?.remove());
      const close=page.locator('button.modal__closeButton');
      if(await close.isVisible())await close.click({timeout:2000}).catch(()=>{});
      else await page.evaluate(()=>document.querySelector('.fullHero__title .sc-button-play:not(.sc-button-pause)')?.click());
      await wait(1500);
      return page.evaluate(()=>document.querySelector('.playControl')?.classList.contains('playing'));
    },40000,'playing');
    await page.getByRole('button',{name:'Start Jam'}).click();
    await until(async()=>(await panel()).includes('hosting'),10000,'hosting');
    console.log('before restart:',await panel());
    srv.kill();await wait(500);srv=await startServer();
    await until(async()=>(await panel()).includes('with friends'),15000,'panel back to Start Jam');
    console.log('after restart :',await panel(),'| toast:',await toast(),'| Start Jam visible:',await page.getByRole('button',{name:'Start Jam'}).isVisible(),'| #jam in URL:',page.url().includes('#jam='));
    console.log('PASS');
  }catch(e){console.log('FAIL',e.message);process.exitCode=1;}
  finally{await ctx?.close();srv.kill();}
})();
