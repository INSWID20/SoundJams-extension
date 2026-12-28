// SoundCloud playback adapter. Playback selectors live here; queue entry points live in track-actions.js.
// Runs in the page itself ("world": "MAIN", document_start) because SoundCloud's <audio> element is
// never added to the DOM; the only way to reach it is to catch it when SoundCloud calls play().
//
// Talks to jam.js (isolated world) with JSON strings on window CustomEvents:
//   jam:cmd    {id, fn, args}  -> fn is one of getState, getAvatar, play, pause, seek, loadTrack, cancelLoad, setEndPlan, holdTrack
//   jam:reply  {id, result}
//   jam:change {reason, state} -> play | pause | playing | waiting | seeked | ended | durationchange | track | signin | signin-closed | otherdevice
(()=>{
  if(window.__jamPlayer)return;window.__jamPlayer=true;
  const SEL={
    badge:'.playbackSoundBadge__titleLink',
    artist:'.playbackSoundBadge__lightLink',
    bar:'.playbackTimeline__progressWrapper',
    playControl:'.playControl',
    heroPlay:'.fullHero__title .sc-button-play, .l-listen-hero .sc-button-play, .soundTitle__playButtonHero a[role=button]',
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

  let audio=null,mediaWaiting=false,mediaPosition=0;
  // Silence only the handoff between tracks, retaining each element's original mute setting.
  // The end plan is armed before the boundary: the isolated-world round trip is too late.
  let endPlan=null,transition=null,settledTrack=null,transitionTimer=null;
  const mutedElements=new Map();
  const mediaSource=el=>el?(el.currentSrc||el.src||''):'';
  const transitionPath=url=>url?new URL(url,location.href).pathname.replace(/^\/n(?=\/)/,'').replace(/\/$/,''):null;
  function silence(el){
    if(!el)return;
    if(!mutedElements.has(el))mutedElements.set(el,el.muted);
    el.muted=true;
  }
  function releaseTransition(remember=false){
    clearTimeout(transitionTimer);
    if(remember&&transition?.path)settledTrack={path:transition.path,source:mediaSource(audio),until:Date.now()+6000};
    else if(!remember)settledTrack=null; // the same song opened twice keeps its guard
    transition=null;
    for(const [el,muted] of mutedElements){
      if(remember&&el!==audio&&!el.paused)el.pause();
      el.muted=muted;
    }
    mutedElements.clear();
  }
  function holdTrack(url,respectInterruption=true,timeout=90000){
    if(respectInterruption&&getState()?.waiting)return false;
    const path=transitionPath(url);
    if(!transition)transition={path};else transition.path=path;
    settledTrack=null;silence(audio);
    clearTimeout(transitionTimer);
    // A failed/cancelled navigation must never leave SoundCloud muted indefinitely.
    transitionTimer=setTimeout(()=>releaseTransition(),Math.max(500,Math.min(timeout,90000)));
    return true;
  }
  function setEndPlan(plan){
    if(!plan){endPlan=null;releaseTransition();dropTap();return true;}
    const current=transitionPath(plan.current);
    endPlan={current,token:plan.token,next:transitionPath(plan.next),duration:plan.duration,enabled:plan.enabled===true,
      edge:endPlan?.current===current&&endPlan.token===plan.token&&endPlan.edge};
    startLevel();
    return true;
  }
  function atPlannedEnd(el){
    return endPlan?.enabled&&trackPath()===endPlan.current&&Number.isFinite(el.duration)&&
      Math.abs(el.duration-endPlan.duration)<3&&el.currentTime>=el.duration-.2;
  }
  function recoverMatchedStream(){
    if(!transition?.recoverMatched||!audio)return;
    const p=getState();
    if(trackPath()!==transition.path||p?.waiting||audio.paused){transition.matched=null;return;}
    const sample=transition.matched;
    if(sample&&Date.now()-sample.at>=1500&&audio.currentTime>sample.position)releaseTransition(true);
    else if(!sample)transition.matched={at:Date.now(),position:audio.currentTime};
  }
  const originalPlay=HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play=function(){
    if(this instanceof HTMLAudioElement){
      if(endPlan?.enabled&&(endPlan.edge||atPlannedEnd(this))&&!transition)holdTrack(endPlan.next,false);
      if(settledTrack&&Date.now()<settledTrack.until&&
         (trackPath()!==settledTrack.path||mediaSource(this)!==settledTrack.source)){
        holdTrack(settledTrack.path,false);transition.recoverMatched=true;
      }
      if(transition)silence(this); // applies before native play, including replacement audio elements
    }
    if(this!==audio&&this instanceof HTMLAudioElement){
      audio=this;
      mediaWaiting=false;mediaPosition=this.currentTime;
      for(const ev of ['waiting','stalled'])this.addEventListener(ev,()=>{if(this===audio){mediaWaiting=true;emit('waiting');}});
      this.addEventListener('playing',()=>{if(this===audio){mediaWaiting=false;emit('playing');}});
      this.addEventListener('timeupdate',()=>{
        if(this!==audio)return;
        if(atPlannedEnd(this))endPlan.edge=true;
        else if(endPlan?.current===trackPath()&&this.currentTime<this.duration-.5)endPlan.edge=false;
        if(this.currentTime>mediaPosition&&this.readyState>=3)mediaWaiting=false;
        mediaPosition=this.currentTime;
        recoverMatchedStream(); // a same-track quality/source refresh must not remain silent
      });
      this.addEventListener('ended',()=>{if(this===audio&&atPlannedEnd(this))holdTrack(endPlan.next,false);});
      this.addEventListener('volumechange',()=>{if(transition&&mutedElements.has(this)&&!this.muted)this.muted=true;});
      this.addEventListener('pause',()=>{if(this===audio&&!uiPlaying())mediaWaiting=false;});
      for(const ev of ['play','pause','seeked','ended','durationchange'])this.addEventListener(ev,()=>{if(this===audio)emit(ev);});
      this.addEventListener('pause',()=>setTimeout(()=>{if(this===audio&&otherDevice())emit('otherdevice');},1000));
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
    if(!endPlan||levelTimer||!audio||audio.paused||document.hidden)return; // only in a Jam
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
  function dropTap(){
    stopLevel();tapStream?.getTracks().forEach(t=>t.stop());tapTrack?.stop();tap?.disconnect();
    tapEl=tapStream=tapTrack=tap=null;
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
      fetch(path).then(r=>r.text()).then(h=>fetch(h.match(/"waveform_url":"(https:\/\/[\w-]+\.sndcdn\.com\/[^"]+?)\.(?:json|png)"/)[1]+'.json'))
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
      // A stopped media stream or a replacement stream can be an ad or buffering.
      // Neither proves an ad: report a neutral interruption, never inspect ad URLs.
      waiting:!!(uiPlaying()&&audio&&(mediaWaiting||audio.readyState<3||
        (live&&(old?Number(bar?.getAttribute('aria-valuemax')):n?.duration)>0&&
         Math.abs(audio.duration-(old?Number(bar?.getAttribute('aria-valuemax')):n.duration))>3))),
    };
  }
  const toggle=()=>q(SEL.playControl)||(q(SEL.newBar)&&visible(SEL.newToggle,q(SEL.newBar)));
  const uiPlaying=()=>{const t=toggle();return!!t&&(t.classList.contains('playing')||t.getAttribute('aria-label')==='Pause');};
  // The play button is a toggle and its class lags, so decide from the audio element when we have it:
  // two clicks in quick succession would cancel each other out.
  const reallyPlaying=()=>audio?!audio.paused:uiPlaying();
  function play(){
    if(reallyPlaying())return true;
    const t=toggle();t?.click();return!!t;
  }
  function pause(){if(reallyPlaying())toggle()?.click();return true;}
  function seek(s){
    // The redesign keeps its own position and puts it back on play: seek through its slider so both agree.
    const slider=q(SEL.newBar)&&visible('input[aria-label="Progress"]',q(SEL.newBar));
    if(slider&&Number(slider.max)){
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(slider,String(Math.round(Math.max(0,Math.min(s*1000,Number(slider.max))))));
      for(const type of ['input','change'])slider.dispatchEvent(new Event(type,{bubbles:true}));
      return true;
    }
    if(audio&&Number.isFinite(audio.duration)){
      audio.currentTime=Math.max(0,Math.min(s,audio.duration));
      // Repeated queue entries use the same source but deliberately restart at zero.
      if(s<1&&transition?.path===trackPath())releaseTransition(true);
      return true;
    }
    // Fallback before the audio element is caught: click SoundCloud's progress bar (lands within ~0.5 s).
    const bar=q(SEL.bar),max=Number(bar?.getAttribute('aria-valuemax'));if(!bar||!max)return false;
    const r=bar.getBoundingClientRect(),x=r.left+r.width*Math.max(0,Math.min(1,s/max)),y=r.top+r.height/2;
    for(const type of ['mousedown','mouseup','click'])bar.dispatchEvent(new MouseEvent(type,{bubbles:true,clientX:x,clientY:y,button:0}));
    return true;
  }
  // Locate native play controls without changing the browsing page.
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
  // Tracks use the already-loaded native
  // controller and its normal resolver/sign-in/ad gates; never route as a fallback.
  function inlinePlay(path){
    const docs=[document];
    for(let i=0;i<docs.length;i++)for(const frame of docs[i].querySelectorAll('iframe')){
      try{const d=frame.contentDocument;if(d&&d.location.origin===location.origin&&!docs.includes(d))docs.push(d);}catch{}
    }
    for(const d of docs){
      if(d.location.pathname.replace(/^\/n(?=\/)/,'')===path){const h=d===document?hero(path):newHero(d);if(h&&shown(h))return h;}
      for(const link of d.querySelectorAll('a.soundTitle__title,a[href]')){
        if(pathOf(link.href)!==path)continue;
        const card=link.closest('.sound,.soundList__item,.searchList__item,[data-testid="track-card"],[role="listitem"]');
        const button=card&&visible('.sc-button-play,button[aria-label="Play"],button[aria-label="Pause"]',card);
        if(button)return button;
      }
    }
    return null;
  }
  let nativePlayer=null,nativeRuntime=null,runtimeProbes=0;
  function nativePlayback(){
    if(nativePlayer)return nativePlayer;
    if(!Array.isArray(window.webpackJsonp))return null;
    // Do not queue an extra entry while the site's own runtime is still booting.
    if(window.webpackJsonp.push===Array.prototype.push)return null;
    // This is an undocumented site integration. Resolve loaded exports by capability,
    // never fixed module numbers; fail closed if a redesign removes these interfaces.
    let runtime=nativeRuntime;const key='soundjams-playback-'+Date.now();
    // Each probe leaves an entry in the site's chunk list: give up if the loader never hands over its require.
    if(!runtime&&runtimeProbes<20){runtimeProbes++;window.webpackJsonp.push([[key],{[key]:(module,exports,require)=>{runtime=require;}},[[key]]]);}
    if(!runtime?.c)return null;
    nativeRuntime=runtime;
    delete runtime.c[key];if(runtime.m)delete runtime.m[key];
    const exports=Object.values(runtime.c).map(m=>m.exports);
    const manager=exports.find(e=>e&&typeof e.playSource==='function'&&typeof e.getCurrentSound==='function');
    // The exported controller exists before initialize() wires up its ad manager.
    // Its restore store is created at the end of that initialization.
    if(!manager?.restoreSoundStore)return null;
    const Sound=exports.find(e=>typeof e==='function'&&e.prototype?.resource_type==='sound'&&typeof e.resolve==='function');
    let gate=exports.find(e=>e&&typeof e.playWithSignupWall==='function');
    // Restored sessions may not have initialized the signup wrapper yet. Initialize
    // only its identifiable factory from the site's loaded bundle, preserving the gate.
    if(!gate&&runtime.m){
      const candidates=Object.entries(runtime.m).filter(([,factory])=>{
        const source=String(factory);
        return source.includes('playbackSignUpWallStore')&&source.includes('playWithSignupWall');
      });
      if(candidates.length===1){try{const value=runtime(candidates[0][0]);if(typeof value?.playWithSignupWall==='function')gate=value;}catch{}}
    }
    const ads=exports.find(e=>e&&typeof e.isAdBreakActive==='function'&&typeof e.getCurrentAdSound==='function');
    const layout=exports.find(e=>e&&typeof e.getCurrentLayoutInfo==='function');
    if(!manager||!Sound||!gate||!ads)return null;
    return nativePlayer={manager,Sound,gate,ads,layout};
  }
  // One pending operation; cancelled resolves cannot start a track in a later room.
  let activeLoad=null;
  function cancelLoad(keepTransition=false){
    const load=activeLoad;activeLoad=null;
    load?.wake?.();
    if(load?.signin)emit('signin-closed');
    if(!keepTransition)releaseTransition();
    return true;
  }
  async function loadTrack(url){
    cancelLoad(true);
    const load=activeLoad={};
    const path=transitionPath(url),beforePath=trackPath();
    if(beforePath!==path||transition)holdTrack(url,false);
    try{const result=await openTrack();return load===activeLoad?result:false;}
    finally{if(load===activeLoad){if(load.started)releaseTransition(true);else releaseTransition();}}
    async function openTrack(){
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

      let readySince=0;
      const started=()=>{
        if(trackPath()!==path||!uiPlaying()||audio?.paused||getState()?.waiting){readySince=0;return false;}
        // Cached tracks can resume the same source without another metadata event.
        // Require the selected track to remain ready across polling samples instead.
        if(!readySince)readySince=Date.now();
        return Date.now()-readySince>=200;
      };
      const done=()=>{if(load!==activeLoad)return false;load.started=true;return true;};
      if(trackPath()===path&&await until(started,500))return done();
      let native=nativePlayback();
      if(!native){const button=inlinePlay(path);if(button){if(!heroOn(button))button.click();if(await until(started,3000))return done();}}
      if(load!==activeLoad)return false;
      await until(()=>{native=nativePlayback();return !!native;},15000);
      if(load!==activeLoad)return false;
      if(!native)return 'in-place playback is unavailable; open this track on SoundCloud and press play';
      const parts=path.slice(1).split('/');
      let sound;
      try{
        sound=await native.Sound.resolve(parts[0],parts[1]);
        sound.hold();
        if(load!==activeLoad)return false;
        // Never request a skip of an ad already in progress.
        if(!await until(()=>!native.ads.isAdBreakActive(),75000))return false;
        // Never await the gate: if SoundCloud drops the callback it may never settle. The wait below bounds it.
        let refused;
        Promise.resolve(native.gate.playWithSignupWall(()=>{
          if(load!==activeLoad||load.expired||native.ads.isAdBreakActive())return;
          // The restored bottom player can be ready before a page layout mounts.
          // Layout information is optional playback context, not a readiness gate.
          let layoutInfo;try{layoutInfo=native.layout?.getCurrentLayoutInfo();}catch{}
          native.manager.playSource(sound,sound,{restoreUrl:location.pathname+location.search,sourceInfo:{},...(layoutInfo?{layoutInfo}:{})},{userInitiated:true});
        })).catch(error=>{refused=error;});
        if(await until(()=>{
          if(refused)throw refused;
          const signin=shown(q(SEL.authModal));
          if(signin!==!!load.signin){load.signin=signin;emit(signin?'signin':'signin-closed');}
          return started();
        },75000))return done();
        load.expired=true;
        return 'SoundCloud did not start the selected track';
      }catch(error){
        const status=Number(error?.status||error?.statusCode);
        return 'SoundCloud could not load this track in place'+(Number.isInteger(status)&&status>0?' (status '+status+')':'');
      }finally{sound?.release();}

    }
  }

  function emit(reason){dispatchEvent(new CustomEvent('jam:change',{detail:JSON.stringify({reason,state:getState()})}));}
  // shortcut: polls the badge every 500 ms instead of a MutationObserver; switch if 500 ms latency matters.
  let lastPath=null;
  setInterval(()=>{const p=trackPath();if(p&&p!==lastPath){lastPath=p;emit('track');}},500);

  const api={getState,getAvatar,play,pause,seek,loadTrack,cancelLoad,setEndPlan,holdTrack};
  addEventListener('jam:cmd',async e=>{
    let m;try{m=JSON.parse(e.detail);}catch{return;}
    const fn=Object.hasOwn(api,m?.fn)&&api[m.fn];if(!fn)return;
    let result;try{result=await fn(...(Array.isArray(m.args)?m.args:[]));}catch{result=false;}
    dispatchEvent(new CustomEvent('jam:reply',{detail:JSON.stringify({id:m.id,result})}));
  });
})();
