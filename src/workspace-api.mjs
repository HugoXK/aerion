let session;
let info;
async function connect(){
  if(!session){
    const r=await fetch('/api/session');
    if(!r.ok || !(r.headers.get('content-type')||'').includes('application/json'))throw Error('研究服务未启动：请运行 npm run workspace');
    info=await r.json();
    session=info.token;
    if(!session)throw Error('研究服务不可用');
  }
  return info;
}
export async function serviceInfo(){
  return connect();
}
export async function api(path,body) {
  await connect();
  const r=await fetch('/api/'+path,{method:body===undefined?'GET':'POST',headers:{Authorization:'Bearer '+session,'Content-Type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});
  const data=await r.json();
  if(!r.ok)throw Error(data.error||'服务请求失败');
  return data;
}
export class ServerStore {
  constructor(validate){this.validate=validate;this.revision=0;this.previous=null}
  async load(){const data=await api('state');this.revision=data.revision;return this.validate(data.state)}
  async saveLocked(state){const data=await api('state',{revision:this.revision,state:this.validate(state)});this.previous=this.snapshot;this.snapshot=state;this.revision=data.revision;return this.validate(data.state)}
  async recoverLocked(){const prior=await api('previous');return this.saveLocked(prior.state)}
}
