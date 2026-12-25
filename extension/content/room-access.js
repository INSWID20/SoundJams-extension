// Listener display and host actions. The room server enforces permissions.
const JamRoomAccess={
  people(people){
    const totals=new Map(),seen=new Map();
    for(const person of people)totals.set(person.name,(totals.get(person.name)||0)+1);
    return people.map(person=>{
      if(totals.get(person.name)===1)return person;
      const number=(seen.get(person.name)||0)+1;seen.set(person.name,number);
      return {...person,name:person.name+' ('+number+')'};
    });
  },
  // Fills a badge with the person's photo, a silhouette while it loads or if it fails, or their initial (returns false).
  photo(badge,person,personIcon,alt=''){
    if(!/^(?:default|avatars-[\w-]{1,180}\.(?:jpe?g|png|webp|avif))$/i.test(person.avatar||'')){
      badge.textContent=Array.from(person.name)[0]?.toUpperCase()||'?';
      return false;
    }
    badge.innerHTML=personIcon;
    if(person.avatar!=='default'){
      const img=new Image();img.alt=alt;img.referrerPolicy='no-referrer';
      img.onload=()=>badge.replaceChildren(img);img.src='https://i1.sndcdn.com/'+person.avatar;
    }
    return true;
  },
  bind($,send){
    $('lockJam').onchange=()=>send({type:'lock',locked:$('lockJam').checked});
    $('people').addEventListener('click',e=>{
      const button=e.target.closest('button[data-person-action]');
      if(!button||button.disabled)return;
      const {personAction:action,target:id,name}=button.dataset;
      const question=action==='transfer'?'Make '+name+' the host?':'Remove '+name+'? The current invite link will stop working.';
      if(confirm(question))send({type:action,id});
      const menu=button.closest('details');menu.open=false;menu.querySelector('summary').focus();
    });
  },
  render($,people,host,available,locked,personIcon){
    $('lockJam').checked=locked;$('lockJam').disabled=!available;
    $('copy').title=locked?'Copy invite link. Jam is locked.':'Copy invite link';
    const list=$('people'),key=JSON.stringify([people,host,available]);
    if(list.dataset.people===key)return;
    const hadFocus=list.contains(list.getRootNode().activeElement);
    list.dataset.people=key;list.replaceChildren();
    for(const p of people){
      const row=document.createElement('div');row.className='listener';row.setAttribute('role','listitem');
      const avatar=document.createElement('span');avatar.className='listener-avatar';avatar.setAttribute('aria-hidden','true');
      JamRoomAccess.photo(avatar,p,personIcon);
      const name=document.createElement('span');name.className='listener-name';name.textContent=p.name;name.title=p.name;
      row.append(avatar,name);
      if(p.host){const label=document.createElement('span');label.className='host-label';label.textContent='Host';row.append(label);}
      if(host&&!p.host&&(p.id||p.listenerId)&&available){
        const menu=document.createElement('details');menu.className='person-actions';
        const summary=document.createElement('summary');summary.setAttribute('aria-label','Actions for '+p.name);
        summary.innerHTML='<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><circle cx="3" cy="8" r="1" fill="currentColor"/><circle cx="8" cy="8" r="1" fill="currentColor"/><circle cx="13" cy="8" r="1" fill="currentColor"/></svg>';
        const options=document.createElement('div');options.className='person-options';
        for(const [action,id,label] of [['transfer',p.id,'Make host'],['removeListener',p.listenerId,'Remove from Jam']]){
          if(!id)continue;
          const button=document.createElement('button');button.type='button';button.textContent=label;
          button.dataset.personAction=action;button.dataset.target=id;button.dataset.name=p.name;
          if(action==='removeListener')button.className='remove-person';options.append(button);
        }
        menu.append(summary,options);row.append(menu);
        menu.addEventListener('toggle',()=>{
          if(!menu.open)return;
          for(const other of list.querySelectorAll('details[open]'))if(other!==menu)other.open=false;
          options.scrollIntoView({block:'nearest'}); // the last listener's menu can open below the visible list
        });
      }
      list.append(row);
    }
    if(!people.length)list.textContent='No listeners yet.';
    if(hadFocus)$('peopleToggle').focus();
  },
};
