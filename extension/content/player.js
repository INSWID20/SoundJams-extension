// SoundCloud player adapter. The ONLY file that knows SoundCloud's page: fix selectors here when they redesign.
// Runs in the page itself ("world": "MAIN", document_start) because SoundCloud's <audio> element is
// never added to the DOM; the only way to reach it is to catch it when SoundCloud calls play().
//
// Talks to jam.js (isolated world) with JSON strings on window CustomEvents:
//   jam:cmd    {id, fn, args}  -> fn is one of getState, getAvatar, play, pause, seek, loadTrack, cancelLoad
//   jam:reply  {id, result}
//   jam:change {reason, state} -> reason: play | pause | seeked | ended | durationchange | track | signin | signin-closed | otherdevice
(()=>{
  if(window.__jamPlayer)return;window.__jamPlayer=true;
  const SEL={
    badge:'.playbackSoundBadge__titleLink',
    artist:'.playbackSoundBadge__lightLink',
    bar:'.playbackTimeline__progressWrapper',
    playControl:'.playControl',
    heroPlay:'.fullHero__title .sc-button-play, .l-listen-hero .sc-button-play, .soundTitle__playButtonHero a[role=button], .sound__header .sc-button-play',
    authModal:'.auth-modal',
    notice:'.gritter-item', // SoundCloud's top-right notices
    // SoundCloud's redesign (signed-in users get it at /n/<artist>/<track>): no class names to rely on, only labels.
    newBar:'article[aria-label="Audio player"]',
    newToggle:'button[aria-label="Play"], button[aria-label="Pause"]',
  };
  const q=s=>document.querySelector(s);
  const shown=el=>!!el&&el.getClientRects().length>0;
  const visible=(sel,root=document)=>[...root.querySelectorAll(sel)].find(shown)||null;
  // Only the account control in the site banner. Track, search and profile pages also
  // contain other people's avatars. Never infer identity from the page being viewed.
  function getAvatar(){
    const header=q('.header__userNav')||q('body > header, #app > header, [role="banner"], header.header')||q('header:not(main header,article header)');
    if(!header)return null;
    const account=visible('.userNav__username,.userNav__avatar,[aria-label*="account menu" i],[aria-label*="profile menu" i]',header);
    const controls=account?[account.closest('button,[role="button"],a')||account]:[...header.querySelectorAll('button,[role="button"]')].filter(shown);
    let signedIn=!!account;
    for(const control of controls){
      if(control.closest('form,[role="search"],[role="listbox"]'))continue;
      for(const el of [control,...control.querySelectorAll('*')]){
        if(!shown(el))continue;
        if(/avatar/i.test(el.getAttribute('aria-label')||''))signedIn=true;
        const src=el.currentSrc||el.src||getComputedStyle(el).backgroundImage;
        const match=/^(?:url\(["']?)?https:\/\/i1\.sndcdn\.com\/(avatars-[\w-]{1,180}\.(?:jpe?g|png|webp|avif))(?=[?#"')]|$)/i.exec(src);
        if(match)return match[1];
      }
    }
    return signedIn?'default':null;
  }
  const pathOf=href=>{try{return new URL(href,location.href).pathname.replace(/\/$/,'');}catch{return'';}};
  const here=()=>location.pathname.replace(/^\/n(?=\/)/,''); // the redesign's /n/a/b is the same track as /a/b
  // One account plays on one device: playing it elsewhere pauses this tab with a notice.
  // shortcut: matches SoundCloud's English text only; other site languages just pause without our explanation.
  const otherDevice=()=>[...document.querySelectorAll(SEL.notice)].some(n=>shown(n)&&/another device/i.test(n.textContent));

  let audio=null;
  const originalPlay=HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play=function(){
    if(this!==audio&&this instanceof HTMLAudioElement){
      audio=this;
      for(const ev of ['play','pause','seeked','ended','durationchange'])this.addEventListener(ev,()=>emit(ev));
      this.addEventListener('pause',()=>setTimeout(()=>{if(otherDevice())emit('otherdevice');},1000));
      this.addEventListener('playing',startLevel);this.addEventListener('pause',stopLevel);
    }
    return originalPlay.apply(this,arguments);
  };

  // Loudness for the Jam pill: jam:level events, 0..1, ~30 a second while the sound plays, a single 0 when it stops.
  // Reads a captureStream() copy into an analyser wired to nothing: SoundCloud's own sound is never rerouted
  // (createMediaElementSource would, and any failure there silences the music).
  let ctx=null,an=null,buf=null,tapEl=null,tapStream=null,tapTrack=null,tap=null,levelTimer=0,lvl=0,sent=0;
  const sendLevel=v=>{if(v||sent)dispatchEvent(new CustomEvent('jam:level',{detail:v}));sent=v;}; // zeros only once
  function startLevel(){
    if(levelTimer||!audio||audio.paused||document.hidden)return;
    if(tapEl!==audio){tapStream?.getTracks().forEach(t=>t.stop());tapStream=tapTrack=null;tapEl=audio;}
    try{
      if(!ctx){ctx=new AudioContext();an=ctx.createAnalyser();an.fftSize=1024;buf=new Float32Array(an.fftSize);}
      tapStream??=audio.captureStream(); // throws on a DRM track: the waveform below covers it
      ctx.resume().catch(()=>{}); // without a click on the page yet it stays suspended and we send nothing
    }catch{}
    levelTimer=setInterval(tickLevel,33);
  }
  function stopLevel(){
    clearInterval(levelTimer);levelTimer=0;lvl=0;sendLevel(0);
    if(ctx?.state==='running')ctx.suspend().catch(()=>{});
  }
  // DRM-protected tracks (EME) can't be captured, the copy is silent: use the track's waveform (SoundCloud's loudness
  // bars, 0..1 every ~0.1 s) at the playing position instead.
  // shortcut: waveform_url is read from the track page's HTML (one fetch per DRM track); if SoundCloud stops embedding
  // it there, DRM tracks just leave the pill still.
  let wave={path:null,samples:null};
  function waveLevel(){
    const path=trackPath();
    if(path&&wave.path!==path){
      const w=wave={path,samples:null};
      fetch(path).then(r=>r.text()).then(h=>fetch(h.match(/"waveform_url":"([^"]+?)\.(?:json|png)"/)[1]+'.json'))
        .then(r=>r.json()).then(j=>{w.samples=j.samples.map(v=>v/j.height);}).catch(()=>{});
    }
    const s=wave.samples;if(!s||!audio.duration)return 0;
    return s[Math.min(s.length-1,Math.floor(audio.currentTime/audio.duration*s.length))]||0;
  }
  function captureLevel(){
    // A new track can bring a new audio track on the same element: follow it.
    const t=tapStream.getAudioTracks().findLast(x=>x.readyState==='live')||null;
    if(t!==tapTrack){tap?.disconnect();tap=null;tapTrack?.stop();tapTrack=t; // stopping a copy never touches the sound
     if(t){tap=ctx.createMediaStreamSource(new MediaStream([t]));tap.connect(an);}}
    if(!t)return 0;
    an.getFloatTimeDomainData(buf);let s=0;for(const v of buf)s+=v*v;
    const db=10*Math.log10(s/buf.length+1e-12); // RMS in dBFS: about -45 (quiet) to -7 (loud master) maps to 0..1
    return Math.max(0,Math.min(1,(db+45)/38));
  }
  function tickLevel(){
    if(!audio||audio.paused||document.hidden||audio!==tapEl)return stopLevel();
    const drm=audio.mediaKeys||!tapStream;
    if(!drm&&ctx?.state!=='running')return;
    lvl=lvl*.5+.5*(drm?waveLevel():captureLevel());
    sendLevel(lvl<.005?0:Math.round(lvl*1000)/1000);
  }
  addEventListener('visibilitychange',()=>document.hidden?stopLevel():startLevel());
  // A click anywhere lets a suspended AudioContext start (browser autoplay rule).
  addEventListener('pointerdown',()=>{if(levelTimer&&ctx?.state==='suspended')ctx.resume().catch(()=>{});},true);

  // The redesign's player bar: the first link to /<artist>/<track> with text is the track, a link to /<artist> the artist.
  function newTrack(){
    const bar=q(SEL.newBar);if(!bar)return null;
    const links=[...bar.querySelectorAll('a[href]')].filter(a=>a.textContent.trim());
    const t=links.find(a=>/^\/[\w-]+\/[\w-]+$/.test(pathOf(a.href)));if(!t)return null;
    const progress=visible('input[aria-label="Progress"]',bar);
    return{path:pathOf(t.href),title:t.textContent.trim(),artist:links.find(a=>/^\/[\w-]+$/.test(pathOf(a.href)))?.textContent.trim()||'',
      duration:Number(progress?.getAttribute('aria-valuemax'))/1000||0,position:Number(progress?.getAttribute('aria-valuenow'))/1000||0};
  }
  const trackPath=()=>q(SEL.badge)?.getAttribute('href')?.split(/[?#]/)[0]||newTrack()?.path||null;
  function getState(){
    const path=trackPath();if(!path)return null;
    const old=!!q(SEL.badge),bar=q(SEL.bar),n=old?null:newTrack(),live=audio&&Number.isFinite(audio.duration);
    return{
      url:'https://soundcloud.com'+path,
      title:old?q(SEL.badge)?.title||'':n.title,
      artist:old?q(SEL.artist)?.title||'':n.artist,
      duration:live?audio.duration:old?Number(bar?.getAttribute('aria-valuemax'))||0:n.duration,
      position:live?audio.currentTime:old?Number(bar?.getAttribute('aria-valuenow'))||0:n.position,
      playing:uiPlaying(),
    };
  }
  const toggle=()=>q(SEL.playControl)||(q(SEL.newBar)&&visible(SEL.newToggle,q(SEL.newBar)));
  const uiPlaying=()=>{const t=toggle();return!!t&&(t.classList.contains('playing')||t.getAttribute('aria-label')==='Pause');};
  // The play button is a toggle and its class lags, so decide from the audio element when we have it:
  // two clicks in quick succession would cancel each other out.
  const reallyPlaying=()=>audio?!audio.paused:uiPlaying();
  function play(){if(!reallyPlaying())toggle()?.click();return true;}
  function pause(){if(reallyPlaying())toggle()?.click();return true;}
  function seek(s){
    // The redesign keeps its own position and puts it back on play: seek through its slider so both agree.
    const slider=q(SEL.newBar)&&visible('input[aria-label="Progress"]',q(SEL.newBar));
    if(slider&&Number(slider.max)){
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(slider,String(Math.round(Math.max(0,Math.min(s*1000,Number(slider.max))))));
      for(const type of ['input','change'])slider.dispatchEvent(new Event(type,{bubbles:true}));
      return true;
    }
    if(audio&&Number.isFinite(audio.duration)){audio.currentTime=Math.max(0,Math.min(s,audio.duration));return true;}
    // Fallback before the audio element is caught: click SoundCloud's progress bar (lands within ~0.5 s).
    const bar=q(SEL.bar),max=Number(bar?.getAttribute('aria-valuemax'));if(!bar||!max)return false;
    const r=bar.getBoundingClientRect(),x=r.left+r.width*Math.max(0,Math.min(1,s/max)),y=r.top+r.height/2;
    for(const type of ['mousedown','mouseup','click'])bar.dispatchEvent(new MouseEvent(type,{bubbles:true,clientX:x,clientY:y,button:0}));
    return true;
  }
  // Opens a track through SoundCloud's own in-app navigation (no page reload) and starts it.
  // The track's own big play button: the old page's, or the redesign's (64 px, in the page's first section).
  // Signed in, SoundCloud shows the old site's frame with the redesigned track page inside a same-origin iframe
  // (/n/<artist>/<track>): look there too. With a path, only a page showing that track counts.
  const newHero=d=>[...(d?.querySelector('main section')?.querySelectorAll(SEL.newToggle)||[])].find(b=>b.getBoundingClientRect().width>=48)||null;
  function hero(path){
    if(!path||here()===path){const h=q(SEL.heroPlay)||newHero(document);if(h)return h;}
    for(const f of document.querySelectorAll('iframe')){
      let d=null;try{d=f.contentDocument;}catch{}
      if(d&&(!path||d.location.pathname.replace(/^\/n(?=\/)/,'').replace(/\/$/,'')===path)){const h=newHero(d);if(h)return h;}
    }
    return null;
  }
  const heroOn=h=>!!h&&(h.classList.contains('sc-button-pause')||h.getAttribute('aria-label')==='Pause');
  // After the new track starts, return to the page the visitor was browsing (search, a profile…), scrolled where they were.
  // Not when they were on the playing track's own page (they follow to the new one), and not from the redesign's /n/
  // pages, where every page change reloads. A hidden frame can't do this: SoundCloud only lets its own frame drive the
  // player bar, and signed out a frame plays in a second, invisible SoundCloud (tried 2026-12-17).
  async function goBack(from,y,load,until){
    const a=document.createElement('a');a.href=from;a.hidden=true;document.body.append(a);a.click();a.remove();
    if(!await until(()=>location.pathname+location.search===from.split('#')[0],5000)||load!==activeLoad)return;
    // Lists draw in after the address changes, and SoundCloud scrolls a new page to the top once it has drawn: keep
    // putting the scroll back for 2 s, unless the visitor scrolls first.
    let theirs=false;const mine=()=>{theirs=true;},evs=['wheel','touchstart','keydown'];
    for(const ev of evs)addEventListener(ev,mine,{once:true,passive:true});
    await until(()=>{if(theirs)return true;if(Math.abs(scrollY-y)>40)scrollTo(0,y);return false;},2000);
    for(const ev of evs)removeEventListener(ev,mine);
  }
  // One pending operation, including the optional scroll restoration after playback starts.
  let activeLoad=null;
  function cancelLoad(){
    const load=activeLoad;activeLoad=null;
    load?.wake?.();
    if(load?.signin)emit('signin-closed');
    return true;
  }
  async function loadTrack(url){
    cancelLoad();
    const load=activeLoad={};
    async function until(fn,ms){
      const end=Date.now()+ms;
      while(load===activeLoad&&Date.now()<end){
        if(fn())return true;
        await new Promise(resolve=>{
          const timer=setTimeout(resolve,100);
          load.wake=()=>{clearTimeout(timer);resolve();};
        });
        load.wake=null;
      }
      return false;
    }
    const path=new URL(url).pathname.replace(/\/$/,'');
    if(trackPath()===path)return true;
    const from=location.pathname+location.search+location.hash,y=scrollY;
    const browsing=here()!==path&&here()!==trackPath()&&!location.pathname.startsWith('/n/');
    const started=()=>trackPath()===path&&uiPlaying()&&(!audio||!audio.paused);
    const done=()=>{if(load!==activeLoad)return false;if(browsing&&here()===path)goBack(from,y,load,until);return true;}; // don't hold up sync for the trip back
    if(here()!==path){
      const old=hero();
      // Stay in whichever design this page uses: a redesign page links to /n/<artist>/<track>.
      const a=document.createElement('a');a.href=(location.pathname.startsWith('/n/')?'/n':'')+path+location.hash;a.hidden=true;
      document.body.append(a);a.click();a.remove();
      // A slow connection or laptop can take well over 6 s to render a track page: wait up to 20 s.
      if(!await until(()=>here()===path,20000))return load===activeLoad&&'the page did not open';
      // SoundCloud changes the URL ~0.4 s before the new page renders: wait for the old track's button to be replaced.
      if(old&&!await until(()=>!old.isConnected||(hero(path)&&hero(path)!==old),20000))return load===activeLoad&&'the page did not open';
    }
    if(!await until(()=>hero(path),20000))return load===activeLoad&&'no play button on the page';
    // Resolve only once the new track is really playing; a pause sent mid-switch gets undone by SoundCloud.
    for(let attempt=0;attempt<3;attempt++){
      if(load!==activeLoad)return false;
      const h=hero(path);
      if(h&&!heroOn(h))h.click();
      if(await until(started,3000))return done();
      // SoundCloud took the click (its button shows pause) but the track isn't on yet: an audio ad or a slow load. Wait.
      if(heroOn(hero(path))&&await until(started,45000))return done();
      // Signed-out visitors get a sign-in popup on their first play. Leave it to them; press play again once it's closed.
      if(load!==activeLoad)return false;
      if(shown(q(SEL.authModal))){
        load.signin=true;emit('signin');
        await until(()=>!shown(q(SEL.authModal)),60000);
        if(load!==activeLoad)return false;
        load.signin=false;emit('signin-closed');
      }
    }
    return'it did not start playing';
  }

  function emit(reason){dispatchEvent(new CustomEvent('jam:change',{detail:JSON.stringify({reason,state:getState()})}));}
  // shortcut: polls the badge every 500 ms instead of a MutationObserver; switch if 500 ms latency matters.
  let lastPath=null;
  setInterval(()=>{const p=trackPath();if(p&&p!==lastPath){lastPath=p;emit('track');}},500);

  const api={getState,getAvatar,play,pause,seek,loadTrack,cancelLoad};
  addEventListener('jam:cmd',async e=>{
    let m;try{m=JSON.parse(e.detail);}catch{return;}
    const fn=api[m?.fn];if(!fn)return;
    let result;try{result=await fn(...(Array.isArray(m.args)?m.args:[]));}catch{result=false;}
    dispatchEvent(new CustomEvent('jam:reply',{detail:JSON.stringify({id:m.id,result})}));
  });
})();
