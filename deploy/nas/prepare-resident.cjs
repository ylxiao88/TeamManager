// Generate private UGOS manifests from the previous verified 048 deployment.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),z=require('node:zlib'),assert=require('node:assert/strict');
const work=path.resolve(process.argv[2]),prev=path.resolve(process.argv[3]),direct=path.resolve(process.argv[4]);
const read=f=>fs.readFileSync(f),hash=x=>crypto.createHash('sha256').update(x).digest('hex');
const old=read(prev),before=read(direct).toString(),root=path.join(work,'payload');
const pub=read(process.argv[5]).toString().trim();assert.match(pub,/^[A-Z2-7]{52}$/);
const mkdir=d=>fs.mkdirSync(d,{recursive:true});
const save=(name,b)=>{let f=path.join(root,name);mkdir(path.dirname(f));fs.writeFileSync(f,b,{mode:0o600})};
let y=old.toString();assert.match(y,/TM_UPGRADE_ID: release-048-/);
const members=JSON.parse(before.match(/echo '(\[.*\])' > peers.json/)[1]);
const accounts=JSON.parse(y.match(/TM_SYNC_ACCOUNTS: '(.+)'/)[1]);
assert.deepEqual(members.map(m=>m.device_id).sort(),Object.values(accounts).flat().sort());
assert(members.every(m=>m.addresses.length===0));
save('config/peers.json',JSON.stringify(members));
const base='/volume1/docker/tm-resident/payload';
let bin=read(path.join(work,'nas-service'));
assert.equal(bin.subarray(1,4).toString(),'ELF');
save('service/nas-service',bin);
const candidate=JSON.parse(read(path.join(work,'updates/stable.json')));
assert.equal(candidate.version,'0.2.48');
for(const [name,sha] of [['release.tmupdate',candidate.windows],['linux-x86_64/release.tmupdate',candidate.linux]]){
 const rel='history/stable/'+candidate.version+'/'+name;
 const data=read(path.join(work,'updates',rel));
 assert.equal(hash(data),sha);assert(y.includes(sha+'  /updates/'+name));
 save('updates/'+rel,data);
}
save('updates/stable.json',JSON.stringify(candidate));
const replace=(a,b)=>{assert.equal(y.split(a).length,2,a.slice(0,30));y=y.replace(a,()=>b)};
const id='resident-'+hash(bin).slice(0,16);
replace(y.match(/      TM_UPGRADE_ID: .+/)[0],[
'      TM_UPGRADE_ID: '+id,'      TM_NAS_PEERS: "/membership/peers.json"','      TM_UPDATE_PUBLISHER: "'+pub+'"'].join('\n'));
replace('/volume1/docker/tm-047:/previous:ro','/volume1/docker/tm-048:/previous:ro');
replace('/volume1/docker/tm-048:/updates:ro',base+'/updates:/updates:ro\n      - '+base+'/config:/membership:ro\n      - '+base+'/service:/runtime:ro');
y=y.split('\n').filter(row=>!row.includes('  /previous/')).join('\n').replaceAll('  /updates/','  /previous/');
replace('tar -xOzf /updates/service.tgz nas-service > /run/teammanager/nas-service.new',
"echo '"+hash(bin)+"  /runtime/nas-service' | sha256sum -c -\n        cp /runtime/nas-service /run/teammanager/nas-service.new");
function inject(name,transform){
 const row=y.split('\n').find(l=>l.endsWith('> /run/teammanager/'+name));
 const enc=row.split("'")[1],raw=z.gunzipSync(Buffer.from(enc,'base64')),bytes=transform(raw);
 replace(enc,z.gzipSync(bytes).toString('base64'));replace(hash(raw),hash(bytes));
}
inject('restore.yaml',()=>old);
inject('snapshot-upgrade.sh',b=>{assert(b.toString().includes('set -- backups original previous'));return b});
inject('upgrade-probe.sh',b=>{
 const probe=b.toString().replace('unset TM_SYNC_ADMIN','unset TM_NAS_PEERS TM_SYNC_ADMIN')
 .replace('--update-file /updates/release.tmupdate','--update-file /previous/release.tmupdate\n./nas-service smoke --url "$url" --ca-file /original/config/ca.crt --account verification --password-file /run/teammanager/probe.password --platform linux-x86_64 --update-file /previous/linux-x86_64/release.tmupdate');
 assert(probe.includes('unset TM_NAS_PEERS') && probe.includes('--platform linux-x86_64'));
 return Buffer.from(probe)
});
assert(!y.includes('/updates/service.tgz')&&y.includes('exec /bin/sh /run/teammanager/activate.sh'));
fs.writeFileSync(path.join(work,'resident.yaml'),y,{mode:0o600});
const tunnel=read(path.join(work,'nas-direct.tgz'));
save('service/nas-direct.tgz',tunnel);
const r=before.replace(/      - .*:\/opt\/nas-direct.tgz:ro/,'      - '+base+'/service/nas-direct.tgz:/opt/nas-direct.tgz:ro\n      - '+base+'/config:/membership:ro')
 .replace('TM_NAS_PEERS: "/run/teammanager/peers.json"','TM_NAS_PEERS: "/membership/peers.json"\n      TM_NAS_IPV4_STUN: "0"')
 .replace(/[a-f0-9]{64}  \/opt\/nas-direct.tgz/,hash(tunnel)+'  /opt/nas-direct.tgz')
 .split('\n').filter(l=>!l.includes('> peers.json')&&!l.includes('/proc/net/if_inet6')).join('\n');
assert(r.includes(hash(tunnel))&&r.includes('TM_NAS_IPV4_STUN: "0"')&&r.includes('nas-direct-state:/state')&&r.includes('/membership/peers.json'));
fs.writeFileSync(path.join(work,'direct.yaml'),r,{mode:0o600});
console.log({id,members:members.length,service:hash(bin),direct:hash(tunnel),composeBytes:y.length});
