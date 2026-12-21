// Host controls and labels for room access. The room server enforces permissions.
const JamRoomAccess={
  people(people){
    const totals=new Map(),seen=new Map();
    for(const person of people)totals.set(person.name,(totals.get(person.name)||0)+1);
    return people.map(person=>{
      if(totals.get(person.name)===1)return person;
      const number=(seen.get(person.name)||0)+1;
      seen.set(person.name,number);
      return {...person,name:person.name+' ('+number+')'};
    });
  },
  bind($,send){
    $('lockJam').onchange=()=>send({type:'lock',locked:$('lockJam').checked});
    const target=$('removeTarget'),button=$('removeListener');
    target.onchange=()=>{button.disabled=!target.value;};
    button.onclick=()=>{
      const option=target.selectedOptions[0];
      if(option?.value&&confirm('Remove '+option.textContent+'? The current invite link will stop working.')){
        send({type:'removeListener',id:option.value});
      }
    };
  },
  render($,people,host,available,locked){
    const select=$('removeTarget');
    const candidates=host?people.filter(person=>person.listenerId&&!person.host):[];
    const signature=JSON.stringify(candidates.map(person=>[person.listenerId,person.name]));
    if(select.dataset.candidates!==signature){
      const selected=select.value;
      select.replaceChildren(new Option('Choose a listener',''),...candidates.map(person=>new Option(person.name,person.listenerId)));
      select.value=candidates.some(person=>person.listenerId===selected)?selected:'';
      select.dataset.candidates=signature;
    }
    select.disabled=!available;
    $('removeListener').disabled=!select.value||!available;
    $('lockJam').checked=locked;
    $('lockJam').disabled=!available;
    $('copy').title=locked?'Copy invite link. Jam is locked.':'Copy invite link';
  },
};
