// The pill's reactive edge, measured in Edge: real player.js audio analysis and real jam.js renderer fed with synthesised
// WAV signals. Only the room server and SoundCloud's page are faked; the edge is read from the path's geometry.
// EXT_DIR=other/extension measures another copy, ASSERT=0 only measures, JSON_OUT=file.json saves the numbers.
const {chromium}=require('playwright-core');
const fs=require('node:fs');
const path=require('node:path');
const EXT=path.resolve(process.env.EXT_DIR||path.join(__dirname,'../../extension'));
const content=name=>path.join(EXT,'content',name+'.js');
const EDGE=process.env.EDGE||'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';

// Limits (px and ms).
const STILL=.5;            // reach below this is a plain capsule
const RISE_MS=60;          // median onset-to-movement for kicks and snares
const REST_MS=700;         // last hit to reach < 1 px
const SUSTAIN_SHARE=.15;   // steady tone movement relative to the kicks'
const QUIET_SHARE=.6;      // quiet kicks' peak relative to normal kicks'
const RESTART_MS=150;      // moving again after a pause
const PLAYER_BAR=48;       // SoundCloud's bottom bar: the edge stays above it

// ---------- runs in the page ----------
function buildSignals(){
  const R=44100;let seed=7;
  const rnd=()=>(seed=(seed*16807)%2147483647)/1073741823.5-1;
  const buf=sec=>new Float32Array(Math.round(sec*R));
  const add=(b,at,len,fn,gain=1)=>{const o=Math.round(at*R);for(let i=0;i<len*R&&o+i<b.length;i++)b[o+i]+=gain*fn(i/R);};
  const times=(from,to,step)=>{const a=[];for(let t=from;t<to-1e-6;t+=step)a.push(+t.toFixed(3));return a;};
  // 150 -> 50 Hz sweep: the phase is the integral of the falling frequency.
  const kick=t=>Math.sin(2*Math.PI*(50*t+100*.04*(1-Math.exp(-t/.04))))*Math.exp(-t/.12)*Math.min(1,t/.002);
  const snare=t=>(.4*Math.sin(2*Math.PI*190*t)+.6*rnd())*Math.exp(-t/.09)*Math.min(1,t/.002);
  let prev=0;const hat=t=>{const n=rnd(),v=(n-prev)/2;prev=n;return v*Math.exp(-t/.03);};
  const fade=(t,len)=>Math.max(0,Math.min(1,t/.02,(len-t)/.02));
  const tone=(hz,len)=>t=>Math.sin(2*Math.PI*hz*t)*fade(t,len);
  const chord=len=>t=>{ // slow vibrato and a mild tremolo
    let v=0;for(const hz of [220,277,330,440])v+=Math.sin(2*Math.PI*hz*t+hz*.006/5*Math.sin(2*Math.PI*5*t));
    return v/4*(.9+.1*Math.sin(2*Math.PI*3*t))*fade(t,len);
  };
  const out={};
  const make=(name,sec,onsets,end,fill)=>{
    const b=buf(sec);fill(b);
    const n=b.length,d=new DataView(new ArrayBuffer(44+2*n));
    for(const [o,s] of [[0,'RIFF'],[8,'WAVEfmt '],[36,'data']])for(let i=0;i<s.length;i++)d.setUint8(o+i,s.charCodeAt(i));
    for(const [o,v] of [[4,36+2*n],[16,16],[24,R],[28,R*2],[40,n*2]])d.setUint32(o,v,true);
    for(const [o,v] of [[20,1],[22,1],[32,2],[34,16]])d.setUint16(o,v,true);
    for(let i=0;i<n;i++)d.setInt16(44+i*2,32767*Math.max(-1,Math.min(1,b[i])),true);
    out[name]={url:URL.createObjectURL(new Blob([d.buffer],{type:'audio/wav'})),duration:sec,onsets,end};
  };
  const hits=(b,at,fn,len,gain)=>at.forEach(t=>add(b,t,len,fn,gain));
  const kicks=times(1,6.5,.5);
  make('silence',6,[],null,()=>{});
  make('tone220',7.5,[1],6,b=>add(b,1,5,tone(220,5),.5));
  make('tone55',7.5,[1],6,b=>add(b,1,5,tone(55,5),.5));
  make('kicks',8,kicks,6.5,b=>hits(b,kicks,kick,.45,.8));
  make('snares',8,kicks,6.5,b=>hits(b,kicks,snare,.4,.7));
  const hats=times(1,6.5,.25);
  make('hats',8,hats,6.5,b=>hits(b,hats,hat,.15,.2));
  const fast=times(1,6,.1);
  make('rapid',7.5,fast,6,b=>fast.forEach((t,i)=>add(b,t,.09,i%2?hat:kick,i%2?.25:.8)));
  const steps=times(1,11,.5);
  make('loudness',12.5,steps,11,b=>steps.forEach(t=>add(b,t,.45,kick,10**((t<6?-26:-4)/20))));
  make('quietkicks',8,kicks,6.5,b=>hits(b,kicks,kick,.45,10**(-26/20)));
  make('sustained',8.5,[1],7,b=>add(b,1,6,chord(6),.6));
  const mix=(b,from,len)=>{
    add(b,from,len,t=>Math.sin(2*Math.PI*[55,55,65,49][Math.floor(t*2)%4]*t),.35);
    hits(b,times(from,from+len,.5),kick,.45,.8);
    hits(b,times(from+.5,from+len,1),snare,.4,.5);
    hits(b,times(from+.25,from+len,.25),hat,.1,.2);
    add(b,from,len,chord(len),.25);
    for(let i=0;i<b.length;i++)b[i]=.9*Math.tanh(2.5*b[i]);
  };
  make('mix',9,times(1,7,.5),7,b=>mix(b,1,6));
  make('loop',4,[],null,b=>mix(b,0,4));
  const both=times(1,7,.5);
  make('stop',8.5,both,7,b=>{hits(b,both,kick,.45,.7);add(b,1,6,chord(6),.2);});
  window.signals=out;
  return Object.fromEntries(Object.entries(out).map(([k,{url,...v}])=>[k,v]));
}

function setupPage(){
  // Just enough of SoundCloud's player bar for player.getState() to report the real audio element.
  document.body.style.background='#161616';
  document.body.innerHTML='<a class="playbackSoundBadge__titleLink" href="/a/one" title="one">one</a>'+
    '<a class="playbackSoundBadge__lightLink" title="a">a</a><button class="playControl"></button>'+
    '<div class="playbackTimeline__progressWrapper" aria-valuemax="200" aria-valuenow="0"></div>';
  window.chrome.runtime={id:'fixture',getManifest:()=>({version:'test'}),onMessage:{addListener(){}},sendMessage:async()=>{}};
  window.fetch=()=>Promise.resolve({ok:false});
  const track={id:'one',url:'https://soundcloud.com/a/one',title:'one',artist:'a',duration:200};
  window.receive=m=>socket.onmessage({data:JSON.stringify(m)});
  window.roomState=duration=>receive({type:'state',track:{...track,duration},playing:true,position:0,at:Date.now(),queue:[],
    listeners:2,hostOnline:true,people:[{name:'Alex',host:true},{name:'Bea',host:false}],chat:[]});
  window.WebSocket=class{
    constructor(){window.socket=this;this.readyState=1;queueMicrotask(()=>this.onopen());}
    close(){this.readyState=3;this.onclose?.();}
    send(data){
      const m=JSON.parse(data);
      if(m.type==='ping')receive({type:'pong',sent:m.sent,at:Date.now()});
      if(m.type==='enter'){receive({type:'welcome',room:m.room,host:true,key:'host-key',restore:'secret'});roomState(200);}
    }
  };
}

function helpers(){
  const root=()=>document.querySelector('#jam-extension-root').shadowRoot,$=id=>root().getElementById(id);
  window.jam$=$;
  window.startAudio=async(name,loop=false)=>{
    const s=signals[name],a=new Audio(s.url),button=document.querySelector('.playControl');
    a.loop=loop;window.cur=a;
    a.addEventListener('playing',()=>button.classList.add('playing'));
    a.addEventListener('pause',()=>button.classList.remove('playing'));
    document.querySelector('.playbackTimeline__progressWrapper').setAttribute('aria-valuemax',s.duration);
    roomState(s.duration);
    await a.play();return a;
  };
  window.stopAudio=()=>cur.pause();
  // Outward distance of the edge from the resting capsule, resampled along the outline into 72 perimeter bins.
  window.readEdge=()=>{
    const pill=$('pill'),w=pill.offsetWidth,h=pill.offsetHeight,R=h/2,L=Math.max(0,w-h),P=2*L+2*Math.PI*R;
    const n=($('edge').getAttribute('d')||'').match(/-?\d*\.?\d+(e-?\d+)?/g)?.map(Number)||[];
    const bins=new Array(72).fill(0);let max=0,sum=0,count=0;
    for(let i=0;i+1<n.length;i+=2){
      const x1=n[i],y1=n[i+1],x2=n[(i+2)%n.length],y2=n[(i+3)%n.length],steps=Math.max(1,Math.ceil(Math.hypot(x2-x1,y2-y1)));
      for(let k=0;k<steps;k++){
        const x=x1+(x2-x1)*k/steps,y=y1+(y2-y1)*k/steps,cx=Math.max(R,Math.min(R+L,x));
        const reach=Math.max(0,Math.hypot(x-cx,y-R)-R);
        let s;
        if(L&&x>R&&x<R+L)s=y<R?cx-R:L+Math.PI*R+(R+L-cx);
        else if(x>=R+L)s=L+(Math.atan2(y-R,x-R-L)+Math.PI/2)*R;
        else s=2*L+Math.PI*R+((Math.atan2(y-R,x-R)+Math.PI*1.5)%(Math.PI*2))*R;
        const bin=Math.min(71,Math.max(0,Math.floor(s/P*72)));
        bins[bin]=Math.max(bins[bin],reach);max=Math.max(max,reach);sum+=reach;count++;
      }
    }
    return{max,mean:count?sum/count:0,bins};
  };
  // One record per frame, read just after the frame so the renderer's own callback has run.
  window.sample=async(name,pauseAt)=>{
    const frames=[];let prev=null,on=true,paused=null,resumed=null,a=null;
    const read=()=>{
      const e=readEdge(),t=a?a.currentTime:0,now=performance.now();
      const move=prev?e.bins.reduce((s,v,i)=>s+Math.abs(v-prev[i]),0)/72:0;prev=e.bins;
      frames.push({t,now,max:e.max,mean:e.mean,move,live:$('dock').classList.contains('live')});
      if(pauseAt&&!paused&&t>=pauseAt){paused={t,now};a.pause();setTimeout(()=>{resumed={now:performance.now()};a.play();},1500);}
    };
    const loop=()=>{if(on){setTimeout(read,0);requestAnimationFrame(loop);}};
    requestAnimationFrame(loop);
    a=await startAudio(name);
    await new Promise(done=>a.addEventListener('ended',done,{once:true}));
    await new Promise(done=>setTimeout(done,1000));
    on=false;
    return{frames,paused,resumed};
  };
  // Largest box the drawn edge (plus its stroke) takes over `ms` of the looping mix.
  window.bounds=async ms=>{
    await startAudio('loop',true);
    const box={left:1e9,top:1e9,right:-1e9,bottom:-1e9,reach:0},end=performance.now()+ms;
    await new Promise(done=>{const step=()=>setTimeout(()=>{
      const r=$('edge').getBoundingClientRect();
      box.left=Math.min(box.left,r.left-1);box.top=Math.min(box.top,r.top-1);
      box.right=Math.max(box.right,r.right+1);box.bottom=Math.max(box.bottom,r.bottom+1);
      box.reach=Math.max(box.reach,readEdge().max);
      performance.now()<end?requestAnimationFrame(step):done();
    },0);requestAnimationFrame(step);});
    stopAudio();
    return{...box,width:innerWidth,height:innerHeight};
  };
}

// ---------- metrics ----------
const pct=(a,p)=>{if(!a.length)return null;const s=[...a].sort((x,y)=>x-y);return s[Math.min(s.length-1,Math.floor(p*s.length))];};
const median=a=>pct(a,.5);
const average=a=>a.length?a.reduce((s,v)=>s+v,0)/a.length:0;
const round=v=>v===null||v===undefined?null:Number.isFinite(v)?Math.round(v*1000)/1000:v;

function metrics(name,sig,{frames,paused,resumed}){
  const m={peak:Math.max(...frames.map(f=>f.max)),meanReach:average(frames.map(f=>f.mean)),
    liveFrames:frames.filter(f=>f.live).length/frames.length};
  const gaps=frames.slice(1).map((f,i)=>f.now-frames[i].now);
  m.frameMedian=median(gaps);m.frameP95=pct(gaps,.95);
  // Headless rAF can follow a fast display, so movement is per 1/60 s of time, not per sampled frame,
  // and updateMedian/P95 are the gaps between frames in which the renderer actually changed the edge.
  frames.forEach((f,i)=>f.gap=i?f.now-frames[i-1].now:0);
  const movement=list=>{const ms=list.reduce((t,f)=>t+f.gap,0);return ms?list.reduce((t,f)=>t+f.move,0)/ms*1000/60:0;};
  const changes=frames.filter(f=>f.move>0),updates=changes.slice(1).map((f,i)=>f.now-changes[i].now).filter(g=>g<100);
  m.updateMedian=median(updates);m.updateP95=pct(updates,.95);
  const {onsets,end}=sig;
  if(!onsets.length)return m;
  const rise=[],top=[],heights=[];
  onsets.forEach((on,i)=>{
    const win=Math.min(.25,(onsets[i+1]??1e9)-on),start=frames.findIndex(f=>f.t>=on);
    if(start<0)return;
    // The copy of the sound can run a little ahead of currentTime, so the edge may move just before it: count that as early.
    const early=.045,calm=frames.filter(f=>f.t>=on-.09&&f.t<on-early),base=calm.length?Math.min(...calm.map(f=>f.max)):0;
    const after=frames.filter(f=>f.t>=on-early&&f.t<on+win);
    const up=after.find(f=>f.max-base>=1.5);
    rise.push(up?(up.t-on)*1000:Infinity);
    const near=after.filter(f=>f.t<on+Math.min(.2,win));
    if(near.length){
      const best=near.reduce((a,b)=>b.max>a.max?b:a);
      top.push((best.t-on)*1000);heights.push({on,h:best.max});
    }
  });
  m.onsets=rise.length;m.risen=rise.filter(Number.isFinite).length;
  m.riseMedian=median(rise);m.riseP90=pct(rise,.9);
  m.topMedian=median(top);m.topP90=pct(top,.9);
  m.hitPeak=median(heights.map(h=>h.h));
  if(name==='loudness'){
    m.quietPeak=median(heights.filter(h=>h.on<6).map(h=>h.h));
    m.loudPeak=median(heights.filter(h=>h.on>=6).map(h=>h.h));
  }
  // Return to rest: from the last onset (for held tones, from the end of the sound) to the last frame still spiking.
  const from=/^(tone|sustained)/.test(name)?end:onsets.at(-1),first=frames.find(f=>f.t>=from);
  if(first){
    const at=first.now-(first.t-from)*1000,busy=frames.filter(f=>f.now>=at&&f.max>=1);
    m.restMs=busy.length?busy.at(-1).now+m.frameMedian-at:0;
  }
  const active=frames.filter(f=>f.t>=onsets[0]&&f.t<end);
  m.movement=movement(active);
  if(/^(tone|sustained)/.test(name))m.steadyMovement=movement(active.filter(f=>f.t>=onsets[0]+.8));
  else{
    const hit=f=>onsets.some(on=>f.t>=on&&f.t<on+.15);
    const other=movement(active.filter(f=>!hit(f)));
    m.onsetRatio=other?movement(active.filter(hit))/other:null;
  }
  if(paused&&resumed){
    const held=frames.filter(f=>f.now>=paused.now+700&&f.now<resumed.now);
    m.pausedPeak=held.length?Math.max(...held.map(f=>f.max)):null;
    const next=onsets.find(on=>on>=paused.t),moving=frames.find(f=>f.now>resumed.now&&f.t>=next&&f.max>=1);
    m.restartMs=moving?(moving.t-next)*1000:Infinity;
  }
  return m;
}

// ---------- run ----------
// At most `size` jobs at once; results in job order.
async function pool(size,jobs){
  const out=[];let next=0;
  await Promise.all(Array.from({length:size},async()=>{while(next<jobs.length){const i=next++;out[i]=await jobs[i]();}}));
  return out;
}
(async()=>{
  const browser=await chromium.launch({executablePath:EDGE,args:['--autoplay-policy=no-user-gesture-required','--mute-audio']});
  const errors=[],results={extension:EXT,signals:{},cpu:{},clipping:[],guards:{}};
  let sigs;
  async function open(options={},folded=true){
    const context=await browser.newContext({viewport:{width:1920,height:900},reducedMotion:'no-preference',...options});
    await context.addInitScript(()=>{const attach=Element.prototype.attachShadow;Element.prototype.attachShadow=function(){return attach.call(this,{mode:'open'});};});
    const page=await context.newPage();
    page.setDefaultTimeout(30000);
    page.on('pageerror',e=>errors.push(e.message));
    await page.route('**/*',route=>route.fulfill({contentType:'text/html',body:'<body></body>'}));
    await page.goto('https://soundcloud.com/a/one#jam=original');
    await page.evaluate(setupPage);
    for(const name of ['player','sync','room-access','track-actions','jam'])await page.addScriptTag({path:content(name)});
    await page.evaluate(helpers);
    sigs=await page.evaluate(buildSignals);
    if(folded&&await page.locator('#min').isVisible())await page.locator('#min').click();
    await page.waitForFunction(folded=>jam$('dock').classList.contains('live')&&jam$('dock').classList.contains('expanded')!==folded,folded);
    return page;
  }
  try{
    // Each signal gets its own fresh page, a few at a time.
    const jobs=[];
    for(const [label,viewport,names] of [
      ['pill',{width:1920,height:900},['silence','tone220','tone55','kicks','snares','hats','rapid','loudness','quietkicks','sustained','mix','stop']],
      ['circle',{width:1366,height:700},['silence','kicks','mix']]])
      for(const name of names)jobs.push(async()=>{
        const page=await open({viewport});
        const run=await page.evaluate(([name,pauseAt])=>sample(name,pauseAt),[name,name==='stop'?4.25:0]);
        await page.context().close();
        return[label+'/'+name,metrics(name,sigs[name],run)];
      });
    // A protected track can't be captured: SoundCloud's waveform bars (ten a second here) move the edge instead.
    jobs.push(async()=>{
      const page=await open();
      await page.evaluate(()=>{
        HTMLMediaElement.prototype.captureStream=()=>{throw new Error('protected');};
        const bars=Array.from({length:80},(_,i)=>i<10||i>64?0:[130,100,80,70,65][i%5]);
        window.fetch=async url=>String(url).includes('sndcdn')?{ok:true,json:async()=>({height:140,samples:bars})}:
          {ok:true,text:async()=>'"waveform_url":"https://wave.sndcdn.com/x.json"',json:async()=>null};
      });
      const run=await page.evaluate(()=>sample('kicks'));
      await page.context().close();
      return['pill/waveform',metrics('waveform',sigs.kicks,run)];
    });
    jobs.push(async()=>{
      const page=await open({reducedMotion:'reduce'});
      results.guards.reducedMotionReach=(await page.evaluate(ms=>bounds(ms),3000)).reach;
      await page.context().close();
    });
    results.signals=Object.fromEntries((await pool(5,jobs)).filter(Boolean));
    // Clipping: both docks at common widths, and at 125% / 150% zoom equivalents.
    const sizes=[375,768,1280,1366,1440,1536,1920,2560].map(width=>[width,800,1]).concat([[1366,600,1],[1920,680,1]]);
    for(const scale of [1.25,1.5])for(const width of [1366,1920])sizes.push([Math.round(width/scale),Math.round(800/scale),scale]);
    results.clipping=(await pool(4,sizes.map(([width,height,scale])=>async()=>{
      const page=await open({viewport:{width,height},deviceScaleFactor:scale}),boxes=[];
      for(const dock of ['right','left']){
        await page.evaluate(left=>{if(jam$('dock').classList.contains('left')!==left)jam$('moveDock').click();},dock==='left');
        await page.waitForTimeout(250);
        const box=await page.evaluate(ms=>bounds(ms),1200);
        boxes.push({width,height,scale,dock,...box,
          ok:box.left>=0&&box.right<=box.width&&box.top>=0&&box.bottom<=box.height-PLAYER_BAR});
      }
      await page.context().close();
      return boxes;
    }))).flat();
    // Main-thread cost of the looping mix, alone: folded (animating) and with the panel open (should be idle).
    for(const [label,folded] of [['folded',true],['panel',false]]){
      const page=await open({},folded);
      const cdp=await page.context().newCDPSession(page);
      await cdp.send('Performance.enable');
      const read=async()=>{
        await cdp.send('HeapProfiler.collectGarbage');
        return Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map(m=>[m.name,m.value]));
      };
      await page.evaluate(()=>startAudio('loop',true).then(()=>{}));
      await page.waitForTimeout(1500);
      const a=await read();await page.waitForTimeout(6000);const b=await read();
      const cost={heapBeforeKB:a.JSHeapUsedSize/1024,heapAfterKB:b.JSHeapUsedSize/1024};
      for(const k of ['TaskDuration','ScriptDuration','LayoutDuration','RecalcStyleDuration'])
        cost[k.replace('Duration','MsPerSec')]=(b[k]-a[k])*1000/(b.Timestamp-a.Timestamp);
      cost.peakReach=await page.evaluate(()=>readEdge().max);
      if(!folded){
        cost.peakReach=(await page.evaluate(()=>bounds(3000))).reach;
        results.guards.panelOpenReach=cost.peakReach;
      }
      results.cpu[label]=cost;
      await page.context().close();
    }
  }finally{await browser.close();}
  results.errors=errors;

  // ---------- report ----------
  const columns=['peak','hitPeak','riseMedian','riseP90','topMedian','topP90','restMs','movement','steadyMovement','onsetRatio','frameMedian','frameP95','updateMedian','updateP95'];
  const cell=v=>v===undefined||v===null?'-':v===Infinity?'never':(+v).toFixed(v<10?2:0);
  console.log('signal'.padEnd(18)+columns.map(c=>c.replace('Median','Med').replace('Movement','Move').padStart(11)).join('')+'  risen');
  for(const [name,m] of Object.entries(results.signals))
    console.log(name.padEnd(18)+columns.map(c=>cell(m[c]).padStart(11)).join('')+(m.onsets?'  '+m.risen+'/'+m.onsets:''));
  const s=results.signals;
  console.log(`loudness: quiet section ${cell(s['pill/loudness'].quietPeak)} px, loud section ${cell(s['pill/loudness'].loudPeak)} px`);
  console.log(`stop: paused peak ${cell(s['pill/stop'].pausedPeak)} px, moving ${cell(s['pill/stop'].restartMs)} ms after the first hit on restart`);
  for(const [name,c] of Object.entries(results.cpu))
    console.log(`cpu ${name}: `+Object.entries(c).map(([k,v])=>k+' '+v.toFixed(1)).join(', '));
  console.log(`reach with reduced motion ${cell(results.guards.reducedMotionReach)} px, with panel open ${cell(results.guards.panelOpenReach)} px`);
  for(const c of results.clipping)
    console.log(`bounds ${c.width}x${c.height}@${c.scale} ${c.dock.padEnd(5)} left ${c.left.toFixed(1)} right ${(c.width-c.right).toFixed(1)} bottom ${(c.height-c.bottom).toFixed(1)} reach ${c.reach.toFixed(1)} ${c.ok?'ok':'CLIPPED'}`);
  if(errors.length)console.log('page errors: '+errors.join(' | '));
  if(process.env.JSON_OUT)fs.writeFileSync(process.env.JSON_OUT,JSON.stringify(results,(k,v)=>v===Infinity?'never':typeof v==='number'?round(v):v,1));
  if(process.env.ASSERT==='0')return;

  const kicks=s['pill/kicks'];
  const checks=[
    ['silence stays still',[s['pill/silence'],s['circle/silence']].every(m=>m.peak<STILL)],
    ['kicks and snares move within '+RISE_MS+' ms',[kicks,s['pill/snares'],s['circle/kicks']].every(m=>m.riseMedian<=RISE_MS)],
    ['every kick and snare shows, also in a loud mix',[kicks,s['pill/snares'],s['circle/kicks']].every(m=>m.risen===m.onsets)&&s['pill/mix'].risen>=.8*s['pill/mix'].onsets&&s['circle/mix'].risen>=.8*s['circle/mix'].onsets],
    ['a protected track still shows its hits',s['pill/waveform'].risen>=.8*s['pill/waveform'].onsets],
    ['edge rests within '+REST_MS+' ms of the last hit',Object.values(s).every(m=>m.restMs===undefined||m.restMs<=REST_MS)],
    ['held tones move far less than kicks',['tone220','tone55','sustained'].every(n=>s['pill/'+n].steadyMovement<=kicks.movement*SUSTAIN_SHARE)],
    ['kicks taller than snares taller than hats',kicks.hitPeak>s['pill/snares'].hitPeak&&s['pill/snares'].hitPeak>s['pill/hats'].hitPeak],
    ['quiet masters still move',s['pill/quietkicks'].hitPeak>=kicks.hitPeak*QUIET_SHARE],
    ['pause stills the edge and play restarts it',s['pill/stop'].pausedPeak<STILL&&s['pill/stop'].restartMs<=RESTART_MS],
    ['nothing clips',results.clipping.every(c=>c.ok)],
    ['reduced motion and open panel stay still',results.guards.reducedMotionReach===0&&results.guards.panelOpenReach===0],
    ['no page errors',!errors.length],
  ];
  for(const [name,ok] of checks){console.log((ok?'PASS ':'FAIL ')+name);if(!ok)process.exitCode=1;}
})().catch(e=>{console.error(e);process.exitCode=1;});
