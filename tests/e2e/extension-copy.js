// A temp copy of the extension for the end-to-end tests, so a test server address is never written into the real jam.js.
const path=require('node:path'),os=require('node:os'),fs=require('node:fs');
module.exports=function copyExtension(server){
  const ext=fs.mkdtempSync(path.join(os.tmpdir(),'jam-ext-'));
  fs.cpSync(path.resolve(__dirname,'../../extension'),ext,{recursive:true});
  // Tests look inside the panel; the released extension keeps it closed to the page.
  const panel=path.join(ext,'content/jam.js');
  fs.writeFileSync(panel,fs.readFileSync(panel,'utf8').replace("mode:'closed'","mode:'open'"));
  if(server){
    const jam=panel,src=fs.readFileSync(jam,'utf8');
    const out=src.replace(/^const SERVER='[^']*';/m,'const SERVER='+JSON.stringify(server)+';');
    if(out===src)throw new Error('SERVER line not found in jam.js');
    fs.writeFileSync(jam,out);
  }
  process.on('exit',()=>{try{fs.rmSync(ext,{recursive:true,force:true});}catch{}}); // Edge may still hold a file on Windows
  return ext;
};
