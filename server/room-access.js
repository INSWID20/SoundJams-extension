const {randomUUID}=require('node:crypto');

function welcome(room,peer){
  return {type:'welcome',room:room.id,host:!!peer.host,key:peer.host?room.key:undefined,
    roomAccess:peer.roomAccess||undefined,resume:peer.resumeToken};
}

function rememberGuest(room,peer){
  if(!peer.roomAccess||peer.host||peer.preview)return undefined;
  const token=peer.resumeToken||randomUUID();
  room.guests.delete(token);
  room.guests.set(token,peer.listenerId);
  if(room.guests.size>256)room.guests.delete(room.guests.keys().next().value);
  peer.resumeToken=token;
  return token;
}

function removeListener(rooms,room,id){
  const targets=[...room.peers].filter(peer=>peer.listenerId===id&&!peer.host&&!peer.preview);
  if(!targets.length)return false;
  for(const [token,listener] of room.guests)if(listener===id)room.guests.delete(token);
  rooms.delete(room.id);
  room.id=randomUUID();
  rooms.set(room.id,room);
  for(const peer of room.peers){
    if(peer.preview||targets.includes(peer)){
      room.peers.delete(peer);
      peer.send(JSON.stringify({type:peer.roomAccess?'removed':'ended'}));
      peer.close(peer.roomAccess?4002:1000);
    }else{
      peer.send(JSON.stringify(welcome(room,peer)));
    }
  }
  return true;
}

module.exports={welcome,rememberGuest,removeListener};
