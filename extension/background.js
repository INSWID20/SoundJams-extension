async function openJam(tab){
  const candidates=await chrome.tabs.query({});
  if(tab?.id!==undefined){
    candidates.sort((a,b)=>Number(b.id===tab.id)-Number(a.id===tab.id)||
      Number(b.windowId===tab.windowId)-Number(a.windowId===tab.windowId));
  }
  for(const candidate of candidates){
    if(candidate.id===undefined)continue;
    const opened=await chrome.tabs.sendMessage(candidate.id,{type:'open-jam-panel'}).catch(()=>false);
    if(!opened)continue;
    await chrome.tabs.update(candidate.id,{active:true});
    if(candidate.windowId!==tab?.windowId)await chrome.windows.update(candidate.windowId,{focused:true});
    return;
  }
  await chrome.tabs.create({url:'https://soundcloud.com/'});
}

chrome.action.onClicked.addListener(tab=>{openJam(tab).catch(error=>console.warn('SoundJams toolbar:',error));});
chrome.runtime.onInstalled.addListener(({reason})=>{
  if(reason==='install')chrome.tabs.create({url:chrome.runtime.getURL('welcome.html')});
});
