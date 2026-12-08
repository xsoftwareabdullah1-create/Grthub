const FRONTEND_ORIGINS = new Set(["https://xsoftwareabdullah1-create.github.io","https://grthub-api.xsoftwarew1zox.workers.dev"]);
const SESSION_SECONDS = 60 * 60 * 24 * 7;
const enc = new TextEncoder();
const json = (data, status=200, headers={}) => new Response(JSON.stringify(data), {status,headers:{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store",...headers}});
const fail = (message,status=400) => json({error:message},status);
const hex = bytes => [...new Uint8Array(bytes)].map(b=>b.toString(16).padStart(2,"0")).join("");
const sha = async value => hex(await crypto.subtle.digest("SHA-256", typeof value==="string" ? enc.encode(value) : value));
const randomToken = () => { const b=crypto.getRandomValues(new Uint8Array(32)); return btoa(String.fromCharCode(...b)).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,""); };
const cookieName = "grthub_session";
function cookieValue(request) {
  const raw=request.headers.get("Cookie")||"";
  const item=raw.split(";").map(x=>x.trim()).find(x=>x.startsWith(cookieName+"="));
  return item ? item.slice(cookieName.length+1) : "";
}
function cookie(token,maxAge=SESSION_SECONDS) { return cookieName+"="+token+"; Path=/; HttpOnly; Secure; SameSite=None; Max-Age="+maxAge; }
function cors(request,headers={}) {
  const origin=request.headers.get("Origin");
  const h=new Headers(headers);
  if(FRONTEND_ORIGINS.has(origin)){h.set("Access-Control-Allow-Origin",origin);h.set("Access-Control-Allow-Credentials","true");h.set("Vary","Origin");}
  h.set("Access-Control-Allow-Methods","GET,POST,PUT,PATCH,DELETE,OPTIONS");
  h.set("Access-Control-Allow-Headers","Content-Type");
  return h;
}
async function body(request) { try { return await request.json(); } catch { return {}; } }
async function passwordHash(password,saltHex,iterations=100000) {
  const salt=saltHex ? Uint8Array.from(saltHex.match(/.{2}/g).map(x=>parseInt(x,16))) : crypto.getRandomValues(new Uint8Array(16));
  const key=await crypto.subtle.importKey("raw",enc.encode(password),"PBKDF2",false,["deriveBits"]);
  const bits=await crypto.subtle.deriveBits({name:"PBKDF2",salt,iterations,hash:"SHA-256"},key,256);
  return "pbkdf2$"+iterations+"$"+hex(salt)+"$"+hex(bits);
}
async function verifyPassword(password,stored) {
  const p=String(stored||"").split("$"), iterations=Number(p[1]);
  if(p.length!==4||p[0]!=="pbkdf2"||![100000,210000].includes(iterations)) return false;
  return (await passwordHash(password,p[2],iterations))===stored;
}
async function sessionUser(request,env) {
  const token=cookieValue(request); if(!token) return null;
  const hash=await sha(token);
  const row=await env.DB.prepare("SELECT u.id,u.username,u.email,u.display_name,u.bio,u.created_at FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>?").bind(hash,Math.floor(Date.now()/1000)).first();
  return row||null;
}
async function makeSession(userId,env) {
  const token=randomToken(), now=Math.floor(Date.now()/1000);
  await env.DB.prepare("INSERT INTO sessions(token_hash,user_id,expires_at,created_at) VALUES(?,?,?,?)").bind(await sha(token),userId,now+SESSION_SECONDS,now).run();
  return token;
}
const usernameOk=s=>/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/.test(s||"");
const repoNameOk=s=>/^[a-zA-Z0-9._-]{1,100}$/.test(s||"");
const safeBranch=s=>typeof s==="string"&&/^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/.test(s)&&!s.includes("..")&&!s.endsWith("/")&&!s.includes("//");
function normalizeFiles(files) {
  if(!Array.isArray(files)||files.length>5000) throw Error("Files must be an array with at most 5000 entries");
  const seen=new Set();
  return files.map(f=>{
    const path=String(f?.path||""),content=String(f?.content??"");
    if(!path||path.length>500||path.startsWith("/")||path.includes("\\")||path.split("/").some(x=>!x||x==="."||x==="..")||enc.encode(content).length>1024*1024) throw Error("Invalid file path or file exceeds the 1 MB per-file limit");
    if(seen.has(path)) throw Error("Duplicate file path: "+path);
    seen.add(path);return {path,content};
  }).sort((a,b)=>a.path.localeCompare(b.path));
}
async function objectId(type,content) { return await sha(type+"\0"+content); }
async function putObject(env,repoId,type,content) {
  const id=await objectId(type,content);
  await env.DB.prepare("INSERT OR IGNORE INTO vcs_objects(repository_id,object_id,object_type,content) VALUES(?,?,?,?)").bind(repoId,id,type,content).run();
  return id;
}
async function getObject(env,repoId,id,type) {
  if(!/^[a-f0-9]{64}$/.test(String(id))) throw Error("Invalid object id");
  const row=await env.DB.prepare("SELECT content FROM vcs_objects WHERE repository_id=? AND object_id=? AND object_type=?").bind(repoId,id,type).first();
  if(!row) throw Error("VCS object not found");
  return row.content;
}
async function createCommit(env,repoId,files,parent,message,author) {
  const normalized=normalizeFiles(files),entries=[];
  for(const file of normalized){const blob=await putObject(env,repoId,"blob",file.content);entries.push({path:file.path,blob,size:enc.encode(file.content).length});}
  const tree=await putObject(env,repoId,"tree",JSON.stringify(entries));
  const createdAt=new Date().toISOString();
  const data={version:1,tree,parent:parent||null,message:String(message||"Update files").slice(0,200),author:String(author||"Grthub user").slice(0,80),createdAt};
  const commit=await putObject(env,repoId,"commit",JSON.stringify(data));
  await env.DB.prepare("INSERT OR IGNORE INTO vcs_commits(repository_id,commit_id,parent_id,message,author,created_at) VALUES(?,?,?,?,?,?)").bind(repoId,commit,parent||null,data.message,data.author,createdAt).run();
  return commit;
}
async function accessibleRepo(env,owner,name,user) {
  const r=await env.DB.prepare("SELECT r.id,r.owner_id,r.name,r.description,r.visibility,r.default_branch,r.created_at,u.username AS owner,c.permission AS collaborator_permission FROM repositories r JOIN users u ON u.id=r.owner_id LEFT JOIN collaborators c ON c.repository_id=r.id AND c.user_id=? WHERE LOWER(u.username)=LOWER(?) AND LOWER(r.name)=LOWER(?) AND (r.visibility='public' OR r.owner_id=? OR c.user_id IS NOT NULL)").bind(user?.id||0,owner,name,user?.id||0).first();
  return r||null;
}
async function canWriteRepo(env,repo,user) {
  if(!user)return false;
  if(Number(repo.owner_id)===Number(user.id))return true;
  const c=await env.DB.prepare("SELECT permission FROM collaborators WHERE repository_id=? AND user_id=?").bind(repo.id,user.id).first();
  return !!c&&["write","admin"].includes(c.permission);
}
async function snapshot(env,repoId,branch) {
  if(!safeBranch(branch)) throw Error("Invalid branch name");
  const ref=await env.DB.prepare("SELECT head FROM vcs_branches WHERE repository_id=? AND name=?").bind(repoId,branch).first();
  if(!ref) return null;
  const commit=JSON.parse(await getObject(env,repoId,ref.head,"commit"));
  const entries=JSON.parse(await getObject(env,repoId,commit.tree,"tree"));
  const files=[];
  for(const e of entries) files.push({path:e.path,content:await getObject(env,repoId,e.blob,"blob")});
  return {branch,head:ref.head,commit,files};
}
async function listBranches(env,id) {
  const {results=[]}=await env.DB.prepare("SELECT name,head FROM vcs_branches WHERE repository_id=? ORDER BY name").bind(id).all();
  return results.map(x=>({name:x.name,commit:x.head,current:x.name==="main"}));
}
async function listCommits(env,id,branch,limit) {
  const ref=await env.DB.prepare("SELECT head FROM vcs_branches WHERE repository_id=? AND name=?").bind(id,branch).first();
  const out=[];let cursor=ref?.head||null;const max=Math.max(1,Math.min(Number(limit)||50,100));
  while(cursor&&out.length<max){
    const c=await env.DB.prepare("SELECT commit_id,parent_id,message,author,created_at FROM vcs_commits WHERE repository_id=? AND commit_id=?").bind(id,cursor).first();
    if(!c) break;
    out.push({hash:c.commit_id,shortHash:c.commit_id.slice(0,12),author:c.author,date:c.created_at,message:c.message});cursor=c.parent_id;
  }
  return out;
}
async function createRepoVcs(env,id,name,description) {
  const commit=await createCommit(env,id,[{path:"README.md",content:"# "+name+"\n\n"+(description||"")+"\n"}],null,"Initial commit","Grthub");
  await env.DB.prepare("INSERT INTO vcs_branches(repository_id,name,head) VALUES(?,?,?)").bind(id,"main",commit).run();
}
async function handle(request,env) {
  const url=new URL(request.url),path=url.pathname,method=request.method;
  if(method==="OPTIONS") return new Response(null,{status:204,headers:cors(request)});
  if(request.headers.get("Origin")&&request.headers.get("Origin")!==FRONTEND_ORIGIN) return fail("Origin not allowed.",403);
  if(path==="/api/health"&&method==="GET") return json({ok:true,name:"Grthub API",version:"0.3.0",storage:"D1"});
  const user=await sessionUser(request,env);
  if(path==="/api/me"&&method==="GET") return json({user});
  if(path==="/api/register"&&method==="POST") {
    const b=await body(request),username=String(b.username||"").trim(),email=String(b.email||"").trim().toLowerCase(),password=String(b.password||"");
    if(!usernameOk(username)) return fail("Username must be 1–39 letters, numbers or hyphens.");
    if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail("Enter a valid email address.");
    if(password.length<10||password.length>200) return fail("Password must be at least 10 characters.");
    let stage="password-hash";
    try {
      const hash=await passwordHash(password);
      stage="database-insert";
      const r=await env.DB.prepare("INSERT INTO users(username,email,password_hash,display_name) VALUES(?,?,?,?)").bind(username,email,hash,username).run();
      stage="database-read";
      const u=await env.DB.prepare("SELECT id,username,email,display_name,bio,created_at FROM users WHERE id=?").bind(r.meta.last_row_id).first();
      if(!u) throw new Error("User row was not returned after insert");
      stage="session-create";
      const token=await makeSession(u.id,env);
      return json({user:u},201,{"Set-Cookie":cookie(token)});
    } catch(e){
      if(String(e).includes("UNIQUE")) return fail("Username or email is already registered.",409);
      console.error("Grthub registration failed at "+stage,e);
      return fail("Registration failed at "+stage+" ("+(e?.name||"Error")+"): "+String(e?.message||e).slice(0,180),500);
    }
  }
  if(path==="/api/login"&&method==="POST") {
    const b=await body(request),login=String(b.login||"").trim();
    const u=await env.DB.prepare("SELECT * FROM users WHERE LOWER(username)=LOWER(?) OR email=LOWER(?)").bind(login,login).first();
    if(!u||!(await verifyPassword(String(b.password||""),u.password_hash))) return fail("Incorrect username/email or password.",401);
    const token=await makeSession(u.id,env);
    return json({user:{id:u.id,username:u.username,email:u.email,display_name:u.display_name,bio:u.bio}},200,{"Set-Cookie":cookie(token)});
  }
  if(path==="/api/logout"&&method==="POST") {
    const token=cookieValue(request);if(token) await env.DB.prepare("DELETE FROM sessions WHERE token_hash=?").bind(await sha(token)).run();
    return json({ok:true},200,{"Set-Cookie":cookie("",0)});
  }
  if(path==="/api/repositories"&&method==="GET") {
    const rows=await env.DB.prepare("SELECT r.id,r.name,r.description,r.visibility,r.default_branch,r.created_at,u.username AS owner FROM repositories r JOIN users u ON u.id=r.owner_id WHERE r.visibility='public' OR r.owner_id=? ORDER BY r.created_at DESC LIMIT 100").bind(user?.id||0).all();
    return json({repositories:rows.results||[]});
  }
  if(path==="/api/repositories"&&method==="POST") {
    if(!user) return fail("Sign in required",401);
    const b=await body(request),name=String(b.name||"").trim(),description=String(b.description||"").trim().slice(0,350),visibility=b.visibility==="private"?"private":"public";
    if(!repoNameOk(name)) return fail("Repository name can contain letters, numbers, dots, underscores and hyphens.");
    try {
      const r=await env.DB.prepare("INSERT INTO repositories(owner_id,name,description,visibility) VALUES(?,?,?,?)").bind(user.id,name,description,visibility).run();
      await createRepoVcs(env,r.meta.last_row_id,name,description);
      await env.DB.prepare("INSERT INTO repo_files(repository_id,file_path,content) VALUES(?,?,?)").bind(r.meta.last_row_id,"README.md","# "+name+"\n\n"+description+"\n").run();
      const repo=await env.DB.prepare("SELECT * FROM repositories WHERE id=?").bind(r.meta.last_row_id).first();
      return json({repository:repo,clone_url:"/api/vcs/"+user.username+"/"+name+"/snapshot?branch=main"},201);
    } catch(e){if(String(e).includes("UNIQUE")) return fail("You already have a repository with that name.",409);throw e;}
  }
  let m=path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)$/);
  if(m&&method==="GET") {
    const repo=await accessibleRepo(env,decodeURIComponent(m[1]),decodeURIComponent(m[2]),user);
    if(!repo) return fail("Repository not found.",404);
    const files=await env.DB.prepare("SELECT file_path,updated_at FROM repo_files WHERE repository_id=? ORDER BY file_path").bind(repo.id).all();
    return json({repository:repo,files:files.results||[]});
  }
  m=path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/file$/);
  if(m&&method==="GET") {
    const repo=await accessibleRepo(env,decodeURIComponent(m[1]),decodeURIComponent(m[2]),user);if(!repo)return fail("Repository not found.",404);
    const f=await env.DB.prepare("SELECT file_path,content,updated_at FROM repo_files WHERE repository_id=? AND file_path=?").bind(repo.id,url.searchParams.get("path")||"").first();
    return f?json({file:f}):fail("File not found.",404);
  }
  m=path.match(/^\/api\/repositories\/(\d+)\/files$/);
  if(m&&method==="PUT") {
    if(!user)return fail("Sign in required",401);
    const id=Number(m[1]),b=await body(request),fp=String(b.path||"").trim(),content=String(b.content||"");
    if(!Number.isSafeInteger(id)||!fp||fp.length>500||fp.startsWith("/")||fp.split("/").some(x=>!x||x==="."||x==="..")||content.length>500000)return fail("Invalid path or file is too large (500 KB max).");
    const repo=await env.DB.prepare("SELECT id FROM repositories WHERE id=? AND owner_id=?").bind(id,user.id).first();if(!repo)return fail("Repository not found.",404);
    await env.DB.prepare("INSERT INTO repo_files(repository_id,file_path,content) VALUES(?,?,?) ON CONFLICT(repository_id,file_path) DO UPDATE SET content=excluded.content,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')").bind(id,fp,content).run();
    return json({ok:true,path:fp});
  }
  m=path.match(/^\/api\/vcs\/([^/]+)\/([^/]+)\/(snapshot|push|branches)$/);
  if(m) {
    const repo=await accessibleRepo(env,decodeURIComponent(m[1]),decodeURIComponent(m[2]),user);if(!repo)return fail("Repository not found.",404);
    if(m[3]==="snapshot"&&method==="GET") {const s=await snapshot(env,repo.id,url.searchParams.get("branch")||"main");return s?json(s):fail("Branch not found.",404);}
    if(m[3]==="push"&&method==="POST") {
      if(!user)return fail("Sign in required",401);if(!(await canWriteRepo(env,repo,user)))return fail("Write permission required.",403);
      const b=await body(request),branch=String(b.branch||"main"),parent=b.parent||null;if(!safeBranch(branch))return fail("Invalid branch name.");
      const ref=await env.DB.prepare("SELECT head FROM vcs_branches WHERE repository_id=? AND name=?").bind(repo.id,branch).first();
      if(!ref)return fail("Branch not found.",404);
      if((ref.head||null)!==parent)return json({error:"Branch has changed; pull the latest snapshot before pushing",current:ref.head},409);
      try {
        const commit=await createCommit(env,repo.id,b.files,parent,b.message,user.username);
        const update=await env.DB.prepare("UPDATE vcs_branches SET head=? WHERE repository_id=? AND name=? AND head IS ?").bind(commit,repo.id,branch,parent).run();
        if(!update.meta.changes)return json({error:"Branch changed during push; pull and retry",current:(await env.DB.prepare("SELECT head FROM vcs_branches WHERE repository_id=? AND name=?").bind(repo.id,branch).first())?.head},409);
        const snap=await snapshot(env,repo.id,branch);
        await env.DB.prepare("DELETE FROM repo_files WHERE repository_id=?").bind(repo.id).run();
        for(const file of snap.files) await env.DB.prepare("INSERT INTO repo_files(repository_id,file_path,content) VALUES(?,?,?)").bind(repo.id,file.path,file.content).run();
        return json({ok:true,branch,head:commit,parent,files:snap.files.length},201);
      } catch(e){if(/Invalid|must be an array|Duplicate|exceeds/.test(e.message))return fail(e.message);throw e;}
    }
    if(m[3]==="branches"&&method==="GET")return json({branches:await listBranches(env,repo.id)});
    if(m[3]==="branches"&&method==="POST") {
      if(!user)return fail("Sign in required",401);if(!(await canWriteRepo(env,repo,user)))return fail("Write permission required.",403);
      const b=await body(request),name=String(b.name||""),from=String(b.from||"main");
      if(!safeBranch(name))return fail("Invalid branch name");
      const src=await env.DB.prepare("SELECT head FROM vcs_branches WHERE repository_id=? AND name=?").bind(repo.id,from).first();if(!src)return fail("Source branch not found");
      try{await env.DB.prepare("INSERT INTO vcs_branches(repository_id,name,head) VALUES(?,?,?)").bind(repo.id,name,src.head).run();return json({ok:true,branch:{name,commit:src.head}},201);}catch(e){return fail("Branch already exists",409);}
    }
  }
  m=path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/branches$/);
  if(m&&method==="GET"){const repo=await accessibleRepo(env,decodeURIComponent(m[1]),decodeURIComponent(m[2]),user);if(!repo)return fail("Repository not found.",404);return json({branches:await listBranches(env,repo.id)});}
  m=path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/commits$/);
  if(m&&method==="GET"){const repo=await accessibleRepo(env,decodeURIComponent(m[1]),decodeURIComponent(m[2]),user);if(!repo)return fail("Repository not found.",404);return json({commits:await listCommits(env,repo.id,url.searchParams.get("branch")||"main",url.searchParams.get("limit"))});}
  if(path==="/api/search"&&method==="GET"){
    const q=(url.searchParams.get("q")||"").trim().slice(0,100);
    if(q.length<2)return fail("Search query must contain at least 2 characters.");
    const rows=await env.DB.prepare("SELECT r.name,r.description,r.visibility,u.username AS owner FROM repositories r JOIN users u ON u.id=r.owner_id WHERE (r.visibility='public' OR r.owner_id=?) AND (r.name LIKE ? OR r.description LIKE ?) ORDER BY r.created_at DESC LIMIT 30").bind(user?.id||0,"%"+q+"%","%"+q+"%").all();
    return json({repositories:rows.results||[]});
  }
  m=path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)$/);
  if(m&&method==="PATCH"){
    if(!user)return fail("Sign in required",401);
    const repo=await accessibleRepo(env,decodeURIComponent(m[1]),decodeURIComponent(m[2]),user);
    if(!repo||Number(repo.owner_id)!==Number(user.id))return fail("Repository owner permission required.",403);
    const b=await body(request),description=String(b.description??repo.description).slice(0,350),visibility=b.visibility==="private"?"private":b.visibility==="public"?"public":repo.visibility;
    await env.DB.prepare("UPDATE repositories SET description=?,visibility=? WHERE id=?").bind(description,visibility,repo.id).run();
    return json({ok:true});
  }
  if(m&&method==="DELETE"){
    if(!user)return fail("Sign in required",401);
    const repo=await accessibleRepo(env,decodeURIComponent(m[1]),decodeURIComponent(m[2]),user);
    if(!repo||Number(repo.owner_id)!==Number(user.id))return fail("Repository owner permission required.",403);
    await env.DB.prepare("DELETE FROM repositories WHERE id=?").bind(repo.id).run();
    return json({ok:true});
  }
  // Collaboration APIs: issues, pull requests, releases and collaborators.
  m=path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/(issues|pulls|releases|collaborators)$/);
  if(m){
    const repo=await accessibleRepo(env,decodeURIComponent(m[1]),decodeURIComponent(m[2]),user);
    if(!repo)return fail("Repository not found.",404);
    const kind=m[3];
    const owner=Number(repo.owner_id)===Number(user?.id);
    if(kind==="issues"&&method==="GET"){
      const rows=await env.DB.prepare("SELECT i.number,i.title,i.body,i.state,i.created_at,i.updated_at,u.username AS author FROM issues i JOIN users u ON u.id=i.author_id WHERE i.repository_id=? ORDER BY i.number DESC LIMIT 100").bind(repo.id).all();
      return json({issues:rows.results||[]});
    }
    if(kind==="issues"&&method==="POST"){
      if(!user)return fail("Sign in required",401);
      const b=await body(request),title=String(b.title||"").trim(),bodyText=String(b.body||"").slice(0,20000);
      if(!title||title.length>200)return fail("Issue title is required (max 200 characters).");
      const row=await env.DB.prepare("SELECT COALESCE(MAX(number),0)+1 AS n FROM issues WHERE repository_id=?").bind(repo.id).first();
      await env.DB.prepare("INSERT INTO issues(repository_id,number,title,body,author_id) VALUES(?,?,?,?,?)").bind(repo.id,row.n,title,bodyText,user.id).run();
      return json({ok:true,number:row.n},201);
    }
    if(kind==="issues"&&method==="PATCH"){
      if(!user)return fail("Sign in required",401);
      const b=await body(request),n=Number(b.number),state=b.state==="closed"?"closed":"open";
      const issue=await env.DB.prepare("SELECT author_id FROM issues WHERE repository_id=? AND number=?").bind(repo.id,n).first();
      if(!issue)return fail("Issue not found",404);
      if(!owner&&Number(issue.author_id)!==Number(user.id))return fail("Not allowed",403);
      await env.DB.prepare("UPDATE issues SET state=?,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE repository_id=? AND number=?").bind(state,repo.id,n).run();
      return json({ok:true});
    }
    if(kind==="issues"&&method==="GET"&&url.searchParams.has("number")){
      const n=Number(url.searchParams.get("number"));
      const rows=await env.DB.prepare("SELECT c.id,c.body,c.created_at,u.username AS author FROM issue_comments c JOIN users u ON u.id=c.author_id WHERE c.repository_id=? AND c.issue_number=? ORDER BY c.id").bind(repo.id,n).all();
      return json({comments:rows.results||[]});
    }
    if(kind==="issues"&&method==="PUT"){
      if(!user)return fail("Sign in required",401);
      const b=await body(request),n=Number(b.number),bodyText=String(b.body||"").trim().slice(0,10000);
      if(!bodyText)return fail("Comment cannot be empty.");
      const issue=await env.DB.prepare("SELECT id FROM issues WHERE repository_id=? AND number=?").bind(repo.id,n).first();if(!issue)return fail("Issue not found.",404);
      await env.DB.prepare("INSERT INTO issue_comments(repository_id,issue_number,author_id,body) VALUES(?,?,?,?)").bind(repo.id,n,user.id,bodyText).run();
      return json({ok:true},201);
    }
    if(kind==="pulls"&&method==="PUT"){
      if(!user)return fail("Sign in required",401);
      const b=await body(request),n=Number(b.number),state=["approve","request_changes","comment"].includes(b.state)?b.state:"comment",bodyText=String(b.body||"").slice(0,10000);
      const pr=await env.DB.prepare("SELECT id FROM pull_requests WHERE repository_id=? AND number=?").bind(repo.id,n).first();if(!pr)return fail("Pull request not found.",404);
      await env.DB.prepare("INSERT INTO pull_reviews(repository_id,pr_number,author_id,state,body) VALUES(?,?,?,?,?)").bind(repo.id,n,user.id,state,bodyText).run();
      return json({ok:true},201);
    }
    if(kind==="pulls"&&method==="GET"&&url.searchParams.has("number")){
      const n=Number(url.searchParams.get("number"));
      const rows=await env.DB.prepare("SELECT r.id,r.state,r.body,r.created_at,u.username AS author FROM pull_reviews r JOIN users u ON u.id=r.author_id WHERE r.repository_id=? AND r.pr_number=? ORDER BY r.id").bind(repo.id,n).all();
      return json({reviews:rows.results||[]});
    }
    if(kind==="pulls"&&method==="GET"){
      const rows=await env.DB.prepare("SELECT p.number,p.title,p.body,p.head_branch,p.base_branch,p.state,p.created_at,p.merged_at,u.username AS author FROM pull_requests p JOIN users u ON u.id=p.author_id WHERE p.repository_id=? ORDER BY p.number DESC LIMIT 100").bind(repo.id).all();
      return json({pulls:rows.results||[]});
    }
    if(kind==="pulls"&&method==="POST"){
      if(!user)return fail("Sign in required",401);
      const b=await body(request),title=String(b.title||"").trim(),head=String(b.head_branch||""),base=String(b.base_branch||"main"),bodyText=String(b.body||"").slice(0,20000);
      if(!title||title.length>200||!safeBranch(head)||!safeBranch(base)||head===base)return fail("Valid title and different head/base branches are required.");
      const [h,bt]=await Promise.all([env.DB.prepare("SELECT head FROM vcs_branches WHERE repository_id=? AND name=?").bind(repo.id,head).first(),env.DB.prepare("SELECT head FROM vcs_branches WHERE repository_id=? AND name=?").bind(repo.id,base).first()]);
      if(!h||!bt)return fail("Both branches must exist.",404);
      const row=await env.DB.prepare("SELECT COALESCE(MAX(number),0)+1 AS n FROM pull_requests WHERE repository_id=?").bind(repo.id).first();
      await env.DB.prepare("INSERT INTO pull_requests(repository_id,number,title,body,head_branch,base_branch,author_id) VALUES(?,?,?,?,?,?,?)").bind(repo.id,row.n,title,bodyText,head,base,user.id).run();
      return json({ok:true,number:row.n},201);
    }
    if(kind==="pulls"&&method==="PATCH"){
      if(!user)return fail("Sign in required",401);
      const b=await body(request),n=Number(b.number),pr=await env.DB.prepare("SELECT * FROM pull_requests WHERE repository_id=? AND number=?").bind(repo.id,n).first();
      if(!pr)return fail("Pull request not found",404);
      if(!owner)return fail("Only the repository owner can merge pull requests.",403);
      if(b.action==="close"){await env.DB.prepare("UPDATE pull_requests SET state='closed' WHERE repository_id=? AND number=? AND state='open'").bind(repo.id,n).run();return json({ok:true,state:"closed"});}
      if(b.action!=="merge")return fail("Action must be merge or close.");
      if(pr.state!=="open")return fail("Pull request is not open.",409);
      const src=await snapshot(env,repo.id,pr.head_branch),dst=await snapshot(env,repo.id,pr.base_branch);
      if(!src||!dst)return fail("Branch snapshot missing.",404);
      const commit=await createCommit(env,repo.id,src.files,dst.head,"Merge pull request #"+n+": "+pr.title,user.username);
      const up=await env.DB.prepare("UPDATE vcs_branches SET head=? WHERE repository_id=? AND name=? AND head=?").bind(commit,repo.id,pr.base_branch,dst.head).run();
      if(!up.meta.changes)return fail("Base branch changed. Refresh and retry.",409);
      await env.DB.prepare("UPDATE pull_requests SET state='merged',merged_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE repository_id=? AND number=?").bind(repo.id,n).run();
      const merged=await snapshot(env,repo.id,pr.base_branch);
      await env.DB.prepare("DELETE FROM repo_files WHERE repository_id=?").bind(repo.id).run();
      for(const file of merged.files)await env.DB.prepare("INSERT INTO repo_files(repository_id,file_path,content) VALUES(?,?,?)").bind(repo.id,file.path,file.content).run();
      return json({ok:true,state:"merged",commit});
    }
    if(kind==="releases"&&method==="GET"){
      const rows=await env.DB.prepare("SELECT tag,title,notes,target_branch,created_at FROM releases WHERE repository_id=? ORDER BY id DESC LIMIT 100").bind(repo.id).all();
      return json({releases:rows.results||[]});
    }
    if(kind==="releases"&&method==="POST"){
      if(!owner)return fail("Repository owner sign-in required",403);
      const b=await body(request),tag=String(b.tag||"").trim(),title=String(b.title||tag).trim(),notes=String(b.notes||"").slice(0,20000),branch=String(b.target_branch||"main");
      if(!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(tag)||!title||!safeBranch(branch))return fail("Valid tag, title and target branch are required.");
      const exists=await env.DB.prepare("SELECT head FROM vcs_branches WHERE repository_id=? AND name=?").bind(repo.id,branch).first();if(!exists)return fail("Target branch not found.",404);
      try{await env.DB.prepare("INSERT INTO releases(repository_id,tag,title,notes,target_branch) VALUES(?,?,?,?,?)").bind(repo.id,tag,title,notes,branch).run();return json({ok:true,tag},201);}catch{return fail("Release tag already exists.",409);}
    }
    if(kind==="collaborators"&&method==="GET"){
      const rows=await env.DB.prepare("SELECT u.username,c.permission,c.created_at FROM collaborators c JOIN users u ON u.id=c.user_id WHERE c.repository_id=? ORDER BY u.username").bind(repo.id).all();
      return json({collaborators:rows.results||[]});
    }
    if(kind==="collaborators"&&method==="POST"){
      if(!owner)return fail("Repository owner sign-in required",403);
      const b=await body(request),username=String(b.username||"").trim(),permission=["read","write","admin"].includes(b.permission)?b.permission:"read";
      const target=await env.DB.prepare("SELECT id FROM users WHERE username=? COLLATE NOCASE").bind(username).first();if(!target)return fail("User not found.",404);
      if(Number(target.id)===Number(user.id))return fail("Owner is already a collaborator.");
      await env.DB.prepare("INSERT INTO collaborators(repository_id,user_id,permission) VALUES(?,?,?) ON CONFLICT(repository_id,user_id) DO UPDATE SET permission=excluded.permission").bind(repo.id,target.id,permission).run();
      return json({ok:true},201);
    }
    if(kind==="collaborators"&&method==="DELETE"){
      if(!owner)return fail("Repository owner sign-in required",403);
      const username=url.searchParams.get("username")||"",target=await env.DB.prepare("SELECT id FROM users WHERE username=? COLLATE NOCASE").bind(username).first();
      if(target)await env.DB.prepare("DELETE FROM collaborators WHERE repository_id=? AND user_id=?").bind(repo.id,target.id).run();
      return json({ok:true});
    }
  }
  return fail("Not found",404);
}
export default { async fetch(request,env) { try { const response=await handle(request,env);const headers=cors(request,response.headers);return new Response(response.body,{status:response.status,statusText:response.statusText,headers}); } catch(error) { console.error("Grthub Worker error",error);return json({error:"Internal server error"},500,{...Object.fromEntries(cors(request))}); } } };
