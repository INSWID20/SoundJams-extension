const {randomUUID,createHash}=require('node:crypto');

// The invite code is a hash of a secret only the host's tab holds, so after a server restart that tab can prove the
// room was its own and reopen it under the same invite. Guests know the code, never the secret.
// shortcut: a past host still knows the secret after handing over; removing a listener makes a new one.
function roomId(secret){
  return createHash('sha256').update(secret).digest('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/,'$1-$2-$3-$4-$5');
}

function welcome(room,peer){
  return {type:'welcome',room:room.id,host:!!peer.host,key:peer.host?room.key:undefined,restore:peer.host?room.restore:undefined,
    roomAccess:peer.roomAccess||undefined,resume:peer.resumeToken,me:peer.listenerId};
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
  room.restore=randomUUID();room.id=roomId(room.restore);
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

module.exports={roomId,welcome,rememberGuest,removeListener};
