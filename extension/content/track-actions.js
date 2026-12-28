// Queue entry points on classic pages and same-origin embedded redesign pages.
const JamTrackActions=(()=>{
  let enabled=false,onAdd=null,frame=0;
  const documents=new Map(),frames=new Map();
  const statuses=new Map();
  function trackUrl(href,base=location.href){
    try{const u=new URL(href,base);if(u.origin!=='https://soundcloud.com')return null;
      const path=u.pathname.replace(/^\/n(?=\/)/,'').replace(/\/$/,'');
      if(!/^\/[\w-]+\/[\w-]+$/.test(path)||/^\/(discover|search|you|sets)\/|\/(tracks|likes|reposts|albums|sets|popular-tracks|followers|following|comments|spotlight)$/.test(path))return null;
      return u.origin+path;
    }catch{return null;}
  }
  function pageTrack(doc){try{return trackUrl(doc.location.href);}catch{return null;}}
  function roots(){
    const found=[document];
    for(let i=0;i<found.length;i++)for(const f of found[i].querySelectorAll('iframe')){
      if(enabled&&!frames.has(f)){const load=()=>schedule();f.addEventListener('load',load);frames.set(f,load);}
      try{const doc=f.contentDocument;if(doc&&doc.location.origin===location.origin&&!found.includes(doc))found.push(doc);}catch{}
    }
    return found;
  }
  function currentUrl(){
    if(pageTrack(document))return pageTrack(document);
    return roots().slice(1).filter(doc=>doc.defaultView?.frameElement?.getClientRects().length).map(pageTrack).find(Boolean)||null;
  }
  function urlAt(group){
    const doc=group.ownerDocument;
    const card=group.closest('.sound,.soundList__item,.searchList__item,.trackItem,[data-testid="track-card"],[role="listitem"],article:not([aria-label="Audio player"])');
    if(card){
      const title=card.querySelector('a.soundTitle__title');
      if(title)return trackUrl(title.href,doc.location.href);
      for(const a of card.querySelectorAll('a[href]')){const url=trackUrl(a.href,doc.location.href);if(url)return url;}
      return null;
    }
    if(group.closest('.listenEngagement__actions')||group.closest('main'))return pageTrack(doc);
    return null;
  }
  function style(doc){
    if(doc.getElementById('soundjams-track-style'))return;
    const el=doc.createElement('style');el.id='soundjams-track-style';
    el.textContent='.soundjams-add{display:inline-flex!important;align-items:center;justify-content:center;flex:none;float:none!important;min-height:30px;padding:0 10px!important;margin:0 6px 0 0!important;border:1px solid #716576!important;border-radius:8px!important;background:#302534!important;color:#ffdeeb!important;font:600 12px/1.3 system-ui!important;cursor:pointer;white-space:nowrap;vertical-align:middle;box-sizing:border-box}.sc-button-group-medium>.soundjams-add{margin-left:6px!important}.soundjams-add:hover:not(:disabled){background:#493444!important;border-color:#b7a7bd!important}.soundjams-add:focus-visible{outline:2px solid #f2304b!important;outline-offset:2px}.soundjams-add:disabled{cursor:default;opacity:.7}';
    (doc.head||doc.documentElement).append(el);
  }
  function refresh(){
    frame=0;if(!enabled)return;
    const all=roots();
    for(const [doc,observer] of documents)if(!all.includes(doc)){observer.disconnect();documents.delete(doc);}
    for(const [f,load] of frames)if(!f.isConnected){f.removeEventListener('load',load);frames.delete(f);}
    for(const doc of all){
      if(!documents.has(doc)){const observer=new MutationObserver(schedule);observer.observe(doc,{subtree:true,childList:true,attributes:true,attributeFilter:['href','aria-label']});documents.set(doc,observer);}
      if(!doc.documentElement)continue; // an embedded page between two loads: the observer runs this again once it fills
      style(doc);
      const groups=new Set(doc.querySelectorAll('.soundActions .sc-button-group,.soundActions:not(:has(.sc-button-group))'));
      for(const action of doc.querySelectorAll('main button[aria-label="Like"],main button[aria-label="Share"],main button[aria-label="Repost"]')){
        if(action.closest('.soundActions,[aria-label="Audio player"]'))continue;
        let group=action.parentElement;
        for(let i=0;i<3&&group&&group.tagName!=='MAIN';i++,group=group.parentElement){
          if(group.querySelectorAll('button[aria-label="Like"],button[aria-label="Share"],button[aria-label="Repost"]').length>=2){groups.add(group);break;}
        }
      }
      const retained=new Set();
      for(const group of groups){
        const url=urlAt(group);let button=[...group.children].find(el=>el.classList.contains('soundjams-add'));
        if(!url){button?.remove();continue;}
        if(button&&button.dataset.track!==url){button.remove();button=null;}
        if(!button){
          button=doc.createElement('button');button.type='button';button.className='soundjams-add';button.dataset.track=url;button.textContent='+ Jam';
          button.title='Add this track to the Jam queue';button.setAttribute('aria-label','Add '+url.split('/').pop().replaceAll('-',' ')+' to Jam');
          button.onclick=e=>{e.preventDefault();e.stopPropagation();if(enabled&&urlAt(group)===url)onAdd(url);};group.prepend(button);
          for(const type of ['keydown','keypress','keyup'])button.addEventListener(type,e=>e.stopPropagation());
          const status=statuses.get(url);if(status){button.textContent=status.label;button.disabled=status.disabled;}
        }
        retained.add(button);
      }
      for(const button of doc.querySelectorAll('.soundjams-add'))if(!retained.has(button))button.remove();
    }
  }
  function schedule(){if(enabled&&!frame)frame=requestAnimationFrame(refresh);}
  function stop(){
    enabled=false;cancelAnimationFrame(frame);frame=0;
    for(const [doc,observer] of documents){observer.disconnect();doc.querySelectorAll('.soundjams-add,#soundjams-track-style').forEach(el=>el.remove());}
    for(const [f,load] of frames)f.removeEventListener('load',load);
    documents.clear();frames.clear();statuses.clear();
  }
  return{
    watch(value,add){if(value===enabled)return;stop();if(value){enabled=true;onAdd=add;refresh();}},
    currentUrl,trackUrl,
    status(url,label,disabled){statuses.set(url,{label,disabled});for(const doc of documents.keys())for(const b of doc.querySelectorAll('.soundjams-add'))if(b.dataset.track===url){b.textContent=label;b.disabled=disabled;}},
  };
})();
