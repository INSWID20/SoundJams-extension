// End-to-end: a sleeping server (Render's free plan takes up to a minute to wake) gets a clear message instead of
// a bare "Connecting…". A fake server on port 3001 accepts the connection and never answers, like a server waking up.
// Run: node tests/e2e/waking.e2e.js
const {chromium}=require('playwright-core');
const net=require('node:net');
const path=require('node:path'),os=require('node:os'),fs=require('node:fs');
const EXT=require('./extension-copy')('ws://localhost:3001');
const EDGE=process.env.EDGE||'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const TRACK='https://soundcloud.com/user-460869281/02-e-e-where-have-you-been';
const wait=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn,ms,what){for(const end=Date.now()+ms;Date.now()<end;await wait(250))if(await fn())return;throw new Error('timed out: '+what);}

(async()=>{
  const held=[],sleepy=net.createServer(s=>held.push(s)).listen(3001);
  let ctx;
  try{
    ctx=await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(),'jam-waking-')),{executablePath:EDGE,headless:false,
      ignoreDefaultArgs:['--disable-extensions'],
      args:['--load-extension='+EXT,'--disable-extensions-except='+EXT,'--autoplay-policy=no-user-gesture-required','--disable-features=LocalNetworkAccessChecks']});
    const page=ctx.pages()[0]||await ctx.newPage();
    await page.goto(TRACK,{waitUntil:'domcontentloaded'});
    await until(()=>page.locator('.fullHero__title .sc-button-play').count(),20000,'track page');
    await page.evaluate(()=>document.querySelector('#onetrust-consent-sdk')?.remove());
    const text=id=>page.locator('#jam-extension-root #'+id).textContent();
    await page.getByRole('button',{name:'Start Jam'}).click();
    await until(async()=>(await text('info'))==='Connecting…',2000,'Connecting… first');
    await until(async()=>(await text('info'))==='Waking server…',6000,'waking message after 4 s');
    console.log('pill:',await text('info'),'| panel:',await text('msg'));
    console.log('PASS');
  }catch(e){console.log('FAIL',e.message);process.exitCode=1;}
  finally{await ctx?.close();for(const s of held)s.destroy();sleepy.close();}
})();
