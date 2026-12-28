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

// One Jam at a time: a tab that joined a friend's Jam tells the person's other SoundCloud tabs. It goes through here, not
// through the page, so SoundCloud's own scripts can't end a Jam by sending it.
chrome.runtime.onMessage.addListener((m,sender)=>{
  if(m?.type!=='joined'||typeof m.room!=='string')return;
  chrome.tabs.query({}).then(tabs=>{for(const tab of tabs)if(tab.id!==sender.tab?.id)chrome.tabs.sendMessage(tab.id,m).catch(()=>{});});
});

// The invite page asks whether SoundJams is installed, to open the song straight away instead of offering the store.
chrome.runtime.onMessageExternal.addListener((m,sender,reply)=>{if(m?.type==='installed')reply(true);});
